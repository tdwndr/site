// The Notion side: one database, "Butler", inside a page you share with the integration.
// It's created on first use, and any property you delete is put back.
import { Client } from "@notionhq/client";
import { config, KIND_LABELS } from "./config.mjs";

export const DATABASE_TITLE = "Butler";
export const STATUS = { filing: "Filing", inbox: "Inbox", done: "Done", failed: "Couldn’t file" };

const KIND_COLOURS = { read: "blue", watch: "purple", listen: "pink", buy: "orange", receipt: "green", place: "brown", recipe: "yellow", event: "red", todo: "red", idea: "yellow", reference: "gray", note: "default" };

export const PROPERTIES = {
  Name: { title: {} },
  Status: { select: { options: [
    { name: STATUS.filing, color: "gray" }, { name: STATUS.inbox, color: "blue" },
    { name: STATUS.done, color: "green" }, { name: STATUS.failed, color: "red" },
  ] } },
  Category: { select: { options: Object.entries(KIND_LABELS).map(([k, name]) => ({ name, color: KIND_COLOURS[k] })) } },
  Summary: { rich_text: {} },
  Why: { rich_text: {} },
  Tags: { multi_select: { options: [] } },
  Link: { url: {} },
  Due: { date: {} },
  Amount: { number: { format: "number_with_commas" } },
  Currency: { select: { options: [] } },
  Saved: { created_time: {} },
};

let client = null;
let dataSourceId = null;
export function notion() {
  if (!config.notionToken) throw new Error("NOTION_TOKEN is not set.");
  client ??= new Client({ auth: config.notionToken, timeoutMs: 15000 });
  return client;
}
export function resetNotionForTests() { client = null; dataSourceId = null; }

const text = (s, max = 2000) => [{ type: "text", text: { content: String(s ?? "").slice(0, max) } }];
const para = (s) => ({ type: "paragraph", paragraph: { rich_text: text(s) } });

// Finds the Butler database in the shared page, creating it the first time.
export async function ensureDatabase() {
  if (dataSourceId) return dataSourceId;
  const pageId = config.notionPageId;
  if (!pageId) throw new Error("NOTION_PAGE_ID is not set.");
  const n = notion();
  let databaseId = null;
  let cursor;
  do {
    const res = await n.blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 });
    databaseId = res.results.find((b) => b.type === "child_database" && b.child_database.title === DATABASE_TITLE)?.id ?? null;
    cursor = res.has_more && !databaseId ? res.next_cursor : undefined;
  } while (cursor);

  if (!databaseId) {
    const db = await n.databases.create({
      parent: { type: "page_id", page_id: pageId },
      title: text(DATABASE_TITLE),
      initial_data_source: { properties: PROPERTIES },
    });
    dataSourceId = db.data_sources[0].id;
    return dataSourceId;
  }
  const db = await n.databases.retrieve({ database_id: databaseId });
  dataSourceId = db.data_sources[0].id;
  const ds = await n.dataSources.retrieve({ data_source_id: dataSourceId });
  const missing = Object.fromEntries(Object.entries(PROPERTIES).filter(([name]) => !ds.properties[name]));
  if (Object.keys(missing).length) await n.dataSources.update({ data_source_id: dataSourceId, properties: missing });
  return dataSourceId;
}

export async function databaseUrl() {
  const id = await ensureDatabase();
  const ds = await notion().dataSources.retrieve({ data_source_id: id });
  return ds.url ?? null;
}

// Puts a file into Notion and returns the block that shows it.
export async function uploadBlock({ bytes, mime, name }) {
  const n = notion();
  const filename = name || `file.${mime.split("/")[1] || "bin"}`;
  const up = await n.fileUploads.create({ mode: "single_part", filename, content_type: mime });
  await n.fileUploads.send({ file_upload_id: up.id, file: { filename, data: new Blob([bytes], { type: mime }) } });
  const type = mime.startsWith("image/") ? "image" : mime === "application/pdf" ? "pdf" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "file";
  return { type, [type]: { type: "file_upload", file_upload: { id: up.id } } };
}

// Saves what was shared straight away, before it's filed, so nothing can be lost.
export async function createEntry({ title, text: sent, url, fileBlock, forwardedFrom }) {
  const children = [];
  if (fileBlock) children.push(fileBlock);
  if (sent) children.push({ type: "quote", quote: { rich_text: text(sent) } });
  if (forwardedFrom) children.push(para(`Forwarded from ${forwardedFrom}`));
  const page = await notion().pages.create({
    parent: { data_source_id: await ensureDatabase() },
    properties: {
      Name: { title: text(title || "Untitled", 200) },
      Status: { select: { name: STATUS.filing } },
      ...(url ? { Link: { url } } : {}),
    },
    children,
  });
  return { id: page.id, url: page.url };
}

// Reads back what was shared, so an unfinished entry can be filed later.
export async function readEntry(pageId) {
  const n = notion();
  const page = await n.pages.retrieve({ page_id: pageId });
  const { results } = await n.blocks.children.list({ block_id: pageId, page_size: 20 });
  const quote = results.find((b) => b.type === "quote");
  const media = results.find((b) => ["image", "pdf", "file", "audio", "video"].includes(b.type));
  let file = null;
  if (media) {
    const f = media[media.type];
    const src = f.type === "file" ? f.file.url : f.external?.url;
    const ext = (new URL(src).pathname.split(".").pop() || "").toLowerCase();
    const mime = media.type === "pdf" ? "application/pdf" : media.type === "image" ? ({ png: "image/png", gif: "image/gif", webp: "image/webp" }[ext] ?? "image/jpeg") : "application/octet-stream";
    file = { src, mime, name: f.name ?? null };
  }
  return {
    text: quote ? quote.quote.rich_text.map((t) => t.plain_text).join("") : null,
    url: page.properties.Link?.url ?? null,
    file,
    createdTime: page.created_time,
  };
}

const facts = (f) => {
  const out = [];
  const add = (label, v) => v && out.push(`${label}: ${v}`);
  if (f.receipt) { add("Merchant", f.receipt.merchant); add("Date", f.receipt.date); add("Category", f.receipt.category); }
  if (f.product) { add("Product", f.product.name); add("Price", f.product.price != null ? `${f.product.price} ${f.product.currency ?? ""}`.trim() : null); add("From", f.product.store); }
  if (f.place) { add("Place", f.place.name); add("Area", f.place.area); add("Address", f.place.address); }
  if (f.event) { add("Event", f.event.name); add("When", [f.event.date, f.event.time].filter(Boolean).join(", ")); add("Where", f.event.venue); }
  return out;
};

// Writes Claude's filing onto the entry.
export async function fileEntry(pageId, f, { link = null } = {}) {
  const n = notion();
  const amount = f.receipt?.total ?? f.product?.price ?? null;
  const currency = f.receipt?.currency ?? f.product?.currency ?? null;
  await n.pages.update({
    page_id: pageId,
    properties: {
      Name: { title: text(f.title, 200) },
      Status: { select: { name: STATUS.inbox } },
      Category: { select: { name: KIND_LABELS[f.kind] ?? KIND_LABELS.note } },
      Summary: { rich_text: text(f.summary) },
      Why: { rich_text: f.why ? text(f.why) : [] },
      Tags: { multi_select: [...new Set((f.tags ?? []).map((t) => t.toLowerCase().replace(/,/g, " ").trim()).filter(Boolean))].slice(0, 6).map((name) => ({ name })) },
      Due: { date: /^\d{4}-\d{2}-\d{2}$/.test(f.due ?? "") ? { start: f.due } : null },
      Amount: { number: typeof amount === "number" ? amount : null },
      Currency: { select: currency ? { name: currency.toUpperCase().slice(0, 10) } : null },
      ...(link ? { Link: { url: link } } : {}),
    },
  });
  const children = [];
  const lines = facts(f);
  if (lines.length) children.push(...lines.map((l) => ({ type: "bulleted_list_item", bulleted_list_item: { rich_text: text(l) } })));
  if (f.keyText) children.push({ type: "code", code: { language: "plain text", rich_text: text(f.keyText) } });
  if (children.length) await n.blocks.children.append({ block_id: pageId, children });
}

export async function markFailed(pageId, reason) {
  await notion().pages.update({
    page_id: pageId,
    properties: { Status: { select: { name: STATUS.failed } }, Summary: { rich_text: text(`Couldn’t file this: ${reason}`) } },
  });
}

export const setStatus = (pageId, status) => notion().pages.update({ page_id: pageId, properties: { Status: { select: { name: status } } } });
export const trash = (pageId) => notion().pages.update({ page_id: pageId, in_trash: true });

export async function addNote(pageId, note) {
  const n = notion();
  await n.blocks.children.append({ block_id: pageId, children: [para(`Note: ${note}`)] });
  const page = await n.pages.retrieve({ page_id: pageId });
  if (!page.properties.Why?.rich_text?.length) {
    await n.pages.update({ page_id: pageId, properties: { Why: { rich_text: text(note) } } });
  }
  return page;
}

// Entries saved more than `olderThanMs` ago that were never filed.
export async function unfinished(olderThanMs = 120_000) {
  const before = new Date(Date.now() - olderThanMs).toISOString();
  const res = await notion().dataSources.query({
    data_source_id: await ensureDatabase(),
    filter: { and: [
      { property: "Status", select: { equals: STATUS.filing } },
      { timestamp: "created_time", created_time: { before } },
    ] },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    page_size: 25,
  });
  return res.results.map((p) => ({ id: p.id, createdTime: p.created_time }));
}
