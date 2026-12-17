// The Notion side: two databases, "Items" and "Collections", inside a page shared with
// the integration. They're created on first use, and any property that goes missing is
// put back.
import { Client } from "@notionhq/client";
import { AREAS, config, KIND_LABELS, localDate, localIso, sessionLabel } from "./config.mjs";

export const ITEMS = "Items";
export const COLLECTIONS = "Collections";
export const PROFILE = "Profile";
export const PROFILE_KINDS = ["Interest", "Preference", "Habit", "Project", "Person", "Work theme"];
export const CONFIDENCE = ["Low", "Medium", "High"];
// "Confirmed by you" and "Wrong" are set by the person, and nothing ever overrides them.
export const INFERENCE = { current: "Current", fading: "Fading", retired: "Retired", confirmed: "Confirmed by you", wrong: "Wrong" };
export const STATUS = { filing: "Filing", toFile: "To file", inbox: "Inbox", done: "Done", archived: "Archived", failed: "Couldn’t file" };
// Finished with: a to-do marked done, or anything archived (an event that's passed,
// something bought). Neither is brought up again.
export const isClosed = (status) => status === STATUS.done || status === STATUS.archived;
const OPEN = [{ property: "Status", select: { does_not_equal: STATUS.done } }, { property: "Status", select: { does_not_equal: STATUS.archived } }];
export const DETAILS_HEADING = "Page details";
export const COLLECTION_STATUS = { active: "Active", retired: "Retired" };
// Messages sent within this long of the last one belong to the same session.
export const SESSION_GAP_MS = 10 * 60_000;

const KIND_COLOURS = { read: "blue", watch: "purple", listen: "pink", wishlist: "orange", receipt: "green", place: "brown", recipe: "yellow", event: "red", todo: "red", idea: "yellow", reference: "gray", note: "default" };
const AREA_OPTIONS = { select: { options: [{ name: AREAS.personal, color: "blue" }, { name: AREAS.work, color: "orange" }] } };

export const COLLECTION_PROPERTIES = {
  Name: { title: {} },
  Area: AREA_OPTIONS,
  Summary: { rich_text: {} },
  Status: { select: { options: [{ name: COLLECTION_STATUS.active, color: "green" }, { name: COLLECTION_STATUS.retired, color: "gray" }] } },
};

export const ITEM_PROPERTIES = {
  Name: { title: {} },
  Status: { select: { options: [
    { name: STATUS.filing, color: "gray" }, { name: STATUS.toFile, color: "yellow" }, { name: STATUS.inbox, color: "blue" },
    { name: STATUS.done, color: "green" }, { name: STATUS.archived, color: "default" }, { name: STATUS.failed, color: "red" },
  ] } },
  Category: { select: { options: Object.entries(KIND_LABELS).map(([k, name]) => ({ name, color: KIND_COLOURS[k] })) } },
  Area: AREA_OPTIONS,
  Summary: { rich_text: {} },
  Why: { rich_text: {} },
  // A guess at why it was kept, when their own words don't say. Always labelled a guess.
  "Why (guess)": { rich_text: {} },
  Tags: { multi_select: { options: [] } },
  Link: { url: {} },
  Due: { date: {} },
  Offer: { rich_text: {} },
  // When the offer filed with it ends, if the page says. The morning run clears the
  // offer after that.
  "Offer ends": { date: {} },
  "Next step": { rich_text: {} },
  // When an item was last mentioned in a Telegram nudge, so each is mentioned sparingly.
  Reminded: { date: {} },
  Amount: { number: { format: "number_with_commas" } },
  Currency: { select: { options: [] } },
  Sent: { date: {} },
  Message: { rich_text: {} },
  Comment: { rich_text: {} },
  From: { rich_text: {} },
  // Where it came from: the website, who forwarded it, or a photo, file or note.
  Source: { rich_text: {} },
  Session: { rich_text: {} },
  // Which Telegram message it came from, and when to the second (Notion keeps dates to
  // the minute): "1234@1765657080". Ties a comment to its share and a reply to its item.
  "Telegram message": { rich_text: {} },
  // What filing chose ("Wish list · Personal · Gifts for Sam"), so a change made by hand
  // in Notion shows up as a correction to learn from.
  "Filed as": { rich_text: {} },
  // One line on why it was filed where it was.
  "Filed because": { rich_text: {} },
  // When it was last brought back up in the weekly message.
  Resurfaced: { date: {} },
  // Why it was archived: "The event has passed", or their own words ("Bought it").
  "Archived because": { rich_text: {} },
  // Wish list prices: when the page was last read, and whether it was in stock.
  "Price checked": { date: {} },
  Stock: { select: { options: [
    { name: "In stock", color: "green" }, { name: "Pre-order", color: "blue" },
    { name: "Back order", color: "yellow" }, { name: "Out of stock", color: "red" },
  ] } },
};

// The profile: inferences about the person, each with its evidence.
export const PROFILE_PROPERTIES = {
  Inference: { title: {} },
  Kind: { select: { options: PROFILE_KINDS.map((name, i) => ({ name, color: ["blue", "purple", "yellow", "green", "pink", "orange"][i] })) } },
  Confidence: { select: { options: CONFIDENCE.map((name, i) => ({ name, color: ["gray", "yellow", "green"][i] })) } },
  Status: { select: { options: [
    { name: INFERENCE.current, color: "green" }, { name: INFERENCE.fading, color: "yellow" }, { name: INFERENCE.retired, color: "gray" },
    { name: INFERENCE.confirmed, color: "blue" }, { name: INFERENCE.wrong, color: "red" },
  ] } },
  Basis: { rich_text: {} },
  "Your correction": { rich_text: {} },
  "First seen": { date: {} },
  "Last seen": { date: {} },
};

// Changes to the structure (merging, renaming or retiring collections, moving items),
// suggested by the batch and only made once approved.
export const SUGGESTIONS = "Suggestions";
export const SUGGESTION_STATUS = { waiting: "Waiting", approved: "Approved", declined: "Declined", done: "Done", failed: "Couldn’t apply" };
export const SUGGESTION_PROPERTIES = {
  Suggestion: { title: {} },
  Status: { select: { options: [
    { name: SUGGESTION_STATUS.waiting, color: "yellow" }, { name: SUGGESTION_STATUS.approved, color: "blue" },
    { name: SUGGESTION_STATUS.declined, color: "gray" }, { name: SUGGESTION_STATUS.done, color: "green" },
    { name: SUGGESTION_STATUS.failed, color: "red" },
  ] } },
  Reason: { rich_text: {} },
  // The change itself, as the code applies it. Not for editing.
  Action: { rich_text: {} },
  Asked: { date: {} },
};

// Added separately, so a workspace that refuses one of them still gets everything else.
const relationTo = (collectionsDs) => ({ Collection: { relation: { data_source_id: collectionsDs, dual_property: { synced_property_name: "Items" } } } });
const ITEM_EXTRAS = { Place: { place: {} } };
const COLLECTION_ROLLUPS = {
  "Item count": { rollup: { function: "count", relation_property_name: "Items", rollup_property_name: "Name" } },
  "Last added": { rollup: { function: "latest_date", relation_property_name: "Items", rollup_property_name: "Sent" } },
};

let client = null;
let dbs = null;
let lastSession = null;
export function notion() {
  if (!config.notionToken) throw new Error("NOTION_TOKEN is not set.");
  client ??= new Client({ auth: config.notionToken, timeoutMs: 15000 });
  return client;
}
export function resetNotionForTests() { client = null; dbs = null; lastSession = null; }

// Every page of a query, up to `limit`, leaving out anything in the trash.
export async function queryAll(ds, { filter, sorts, limit = 500 } = {}) {
  const out = [];
  let cursor;
  do {
    const res = await notion().dataSources.query({ data_source_id: ds, filter, sorts, start_cursor: cursor, page_size: 100 });
    out.push(...res.results.filter((p) => !p.in_trash));
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor && out.length < limit);
  return out.slice(0, limit);
}

export const text = (s, max = 2000) => [{ type: "text", text: { content: String(s ?? "").slice(0, max) } }];
const para = (s) => ({ type: "paragraph", paragraph: { rich_text: text(s) } });
const plain = (prop) => (prop?.title ?? prop?.rich_text ?? []).map((t) => t.plain_text ?? t.text?.content ?? "").join("");
const mention = (id) => ({ type: "mention", mention: { type: "page", page: { id } } });

async function childDatabases(pageId) {
  const found = {};
  let cursor;
  do {
    const res = await notion().blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 });
    for (const b of res.results) if (b.type === "child_database") found[b.child_database.title] ??= b.id;
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return found;
}

// Finds a database by title in the shared page, or creates it, then adds any missing
// properties. Returns its data source ID and current properties.
async function ensureOne(existingId, title, properties, notes) {
  const n = notion();
  if (!existingId) {
    const db = await n.databases.create({
      parent: { type: "page_id", page_id: config.notionPageId },
      title: text(title),
      initial_data_source: { properties },
    });
    const ds = db.data_sources[0].id;
    return { database: db.id, ds, properties: (await n.dataSources.retrieve({ data_source_id: ds })).properties };
  }
  const db = await n.databases.retrieve({ database_id: existingId });
  const ds = db.data_sources[0].id;
  let current = (await n.dataSources.retrieve({ data_source_id: ds })).properties;
  const missing = Object.fromEntries(Object.entries(properties).filter(([name]) => !current[name]));
  if (Object.keys(missing).length) {
    current = (await n.dataSources.update({ data_source_id: ds, properties: missing })).properties;
    notes.push(`Put back ${Object.keys(missing).join(", ")} in ${title}.`);
  }
  // A status added later (Archived) has to exist before anything can filter on it.
  const have = current.Status?.select?.options ?? [];
  const add = (properties.Status?.select?.options ?? []).filter((o) => !have.some((h) => h.name === o.name));
  if (current.Status?.select && add.length) {
    current = (await n.dataSources.update({ data_source_id: ds, properties: { Status: { select: { options: [...have.map(({ id, name, color }) => ({ id, name, color })), ...add] } } } })).properties;
    notes.push(`Added ${add.map((o) => o.name).join(", ")} to Status in ${title}.`);
  }
  return { database: existingId, ds, properties: current };
}

// Properties that make things nicer but aren't essential. A failure is noted, not thrown.
async function addOptional(target, title, wanted, notes) {
  const missing = Object.entries(wanted).filter(([name]) => !target.properties[name]);
  for (const [name, def] of missing) {
    try {
      target.properties = (await notion().dataSources.update({ data_source_id: target.ds, properties: { [name]: def } })).properties;
    } catch (e) {
      notes.push(`Couldn’t add ${name} to ${title}: ${e.message}`);
    }
  }
}

// Finds or creates both databases. Collections comes first so Items can relate to it.
export async function ensureDatabases() {
  if (dbs) return dbs;
  if (!config.notionPageId) throw new Error("NOTION_PAGE_ID is not set.");
  const notes = [];
  const found = await childDatabases(config.notionPageId);
  const collections = await ensureOne(found[COLLECTIONS], COLLECTIONS, COLLECTION_PROPERTIES, notes);
  const items = await ensureOne(found[ITEMS], ITEMS, { ...ITEM_PROPERTIES, ...relationTo(collections.ds) }, notes);
  await addOptional(items, ITEMS, ITEM_EXTRAS, notes);
  // The relation adds "Items" to Collections; the rollups need it.
  collections.properties = (await notion().dataSources.retrieve({ data_source_id: collections.ds })).properties;
  if (collections.properties.Items) await addOptional(collections, COLLECTIONS, COLLECTION_ROLLUPS, notes);
  else notes.push("Collections has no Items relation, so item counts are off. Re-add the Collection relation in Items.");
  const profile = await ensureOne(found[PROFILE], PROFILE, PROFILE_PROPERTIES, notes);
  // One-way, so items don't grow a "Profile" property.
  await addOptional(profile, PROFILE, { Evidence: { relation: { data_source_id: items.ds, single_property: {} } } }, notes);
  const suggestions = await ensureOne(found[SUGGESTIONS], SUGGESTIONS, SUGGESTION_PROPERTIES, notes);
  dbs = { items, collections, profile, suggestions, notes };
  return dbs;
}

export async function databaseUrl() {
  const { items } = await ensureDatabases();
  const ds = await notion().dataSources.retrieve({ data_source_id: items.ds });
  return ds.url ?? null;
}

// Puts a file into Notion and returns the upload ID.
export async function upload({ bytes, mime, name }) {
  const n = notion();
  const filename = name || `file.${mime.split("/")[1] || "bin"}`;
  const up = await n.fileUploads.create({ mode: "single_part", filename, content_type: mime });
  await n.fileUploads.send({ file_upload_id: up.id, file: { filename, data: new Blob([bytes], { type: mime }) } });
  return up.id;
}

// Puts a file into Notion and returns the block that shows it.
export async function uploadBlock(file) {
  const id = await upload(file);
  const { mime } = file;
  const type = mime.startsWith("image/") ? "image" : mime === "application/pdf" ? "pdf" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "file";
  return { type, [type]: { type: "file_upload", file_upload: { id } } };
}

// ---------- sessions ----------

// The session a message sent at `sentAt` belongs to: the latest item's, if that was
// sent within the gap, otherwise a new one labelled with the time.
export async function sessionFor(sentAt) {
  const at = +sentAt;
  if (lastSession && Math.abs(at - lastSession.at) <= SESSION_GAP_MS) {
    lastSession.at = Math.max(at, lastSession.at);
    return lastSession.label;
  }
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { property: "Session", rich_text: { is_not_empty: true } },
    sorts: [{ timestamp: "created_time", direction: "descending" }],
    page_size: 1,
  });
  const latest = res.results[0];
  const label = latest && Math.abs(at - new Date(latest.created_time)) <= SESSION_GAP_MS
    ? plain(latest.properties.Session)
    : sessionLabel(new Date(at));
  lastSession = { at, label };
  return label;
}

const brief = (p) => ({ id: p.id.replace(/-/g, ""), title: plain(p.properties.Name), summary: plain(p.properties.Summary), category: p.properties.Category?.select?.name ?? null });

// Other items sent in the same session, oldest first.
export async function sessionItems(label, { exclude = [] } = {}) {
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { property: "Session", rich_text: { equals: label } },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    page_size: 30,
  });
  const skip = new Set(exclude.map((id) => id.replace(/-/g, "")));
  return res.results.filter((p) => !p.in_trash && !skip.has(p.id.replace(/-/g, ""))).map(brief);
}

export const SENT_WITH = "Sent with ";

// Links items that came in one share (a message with several links), so each page
// shows the others. Items merely sent in the same session aren't linked.
export async function linkSiblings(ids) {
  const n = notion();
  const line = (others) => ({ type: "paragraph", paragraph: { rich_text: [...text(SENT_WITH), ...others.slice(0, 20).flatMap((id, i) => (i ? [...text(", "), mention(id)] : [mention(id)]))] } });
  for (const id of ids) {
    const others = ids.filter((x) => x !== id);
    if (others.length) await n.blocks.children.append({ block_id: id, children: [line(others)] });
  }
}

// ---------- Telegram messages ----------

export const telegramRef = (messageId, sentAt) => `${messageId}@${Math.floor(+sentAt / 1000)}`;
// The first reference is the message it came in. A link sent again adds the later
// message after it, so a comment or reply to either finds the item.
const parseRefs = (s) => [...(s ?? "").matchAll(/(\d+)@(\d+)/g)].map((m) => ({ messageId: Number(m[1]), sentAt: new Date(Number(m[2]) * 1000) }));
const parseRef = (s) => parseRefs(s)[0] ?? null;

// Items saved from the given Telegram messages.
export async function itemsFromMessages(messageIds) {
  if (!messageIds.length) return [];
  const { items } = await ensureDatabases();
  if (!items.properties["Telegram message"]) return [];
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { or: messageIds.map((id) => ({ property: "Telegram message", rich_text: { contains: `${id}@` } })) },
    page_size: 50,
  });
  const wanted = new Set(messageIds.map(Number));
  return res.results.filter((p) => !p.in_trash).flatMap((p) => parseRefs(plain(p.properties["Telegram message"]))
    .filter((r) => wanted.has(r.messageId)).slice(0, 1).map((r) => ({ p, r }))).map(({ p, r }) => ({
    id: p.id.replace(/-/g, ""),
    ...r,
    link: p.properties.Link?.url ?? null,
    from: plain(p.properties.From) || null,
    message: plain(p.properties.Message) || null,
    comment: plain(p.properties.Comment) || null,
    status: p.properties.Status?.select?.name ?? null,
  }));
}

// Adds the person's own words, sent alongside a share, to the item.
export async function addComment(pageId, comment) {
  const n = notion();
  const page = await n.pages.retrieve({ page_id: pageId });
  const current = plain(page.properties.Comment);
  if (current.includes(comment)) return;
  await n.pages.update({ page_id: pageId, properties: { Comment: { rich_text: text(current ? `${current}\n${comment}` : comment) } } });
}

// True if the item holds a photo or file.
export async function hasMedia(pageId) {
  const { results } = await notion().blocks.children.list({ block_id: pageId, page_size: 10 });
  return results.some((b) => ["image", "pdf", "file", "audio", "video"].includes(b.type) || b.type === "callout");
}

// ---------- items ----------

// Saves what was shared straight away, before it's filed, so nothing can be lost.
export async function createEntry({ title, text: sent, url, fileBlock, from, sentAt, session, telegram = null, source = null }) {
  const { items } = await ensureDatabases();
  const children = [];
  if (fileBlock) children.push(fileBlock);
  if (sent) children.push({ type: "quote", quote: { rich_text: text(sent) } });
  if (from) children.push(para(`Forwarded from ${from}`));
  const page = await notion().pages.create({
    parent: { data_source_id: items.ds },
    properties: {
      Name: { title: text(title || "Untitled", 200) },
      Status: { select: { name: STATUS.filing } },
      Sent: { date: { start: localIso(sentAt), time_zone: config.timezone } },
      Session: { rich_text: text(session) },
      ...(sent ? { Message: { rich_text: text(sent) } } : {}),
      ...(from ? { From: { rich_text: text(from) } } : {}),
      ...(url ? { Link: { url } } : {}),
      ...(source && items.properties.Source ? { Source: { rich_text: text(source) } } : {}),
      ...(telegram && items.properties["Telegram message"] ? { "Telegram message": { rich_text: text(telegram) } } : {}),
    },
    children,
  });
  return { id: page.id.replace(/-/g, ""), url: page.url };
}

// Reads back what was shared, so an unfinished entry can be filed later.
export async function readEntry(pageId) {
  const n = notion();
  const page = await n.pages.retrieve({ page_id: pageId });
  const { results } = await n.blocks.children.list({ block_id: pageId, page_size: 50 });
  const quote = results.find((b) => b.type === "quote");
  const media = results.find((b) => ["image", "pdf", "file", "audio", "video"].includes(b.type));
  let file = null;
  const src = media ? (media[media.type].type === "file" ? media[media.type].file.url : media[media.type].external?.url) : null;
  if (media && src) {
    const f = media[media.type];
    const ext = (new URL(src).pathname.split(".").pop() || "").toLowerCase();
    const mime = media.type === "pdf" ? "application/pdf" : media.type === "image" ? ({ png: "image/png", gif: "image/gif", webp: "image/webp" }[ext] ?? "image/jpeg") : "application/octet-stream";
    file = { src, mime, name: f.name ?? null };
  }
  const p = page.properties;
  const detailsBlock = results.find((b) => b.type === "toggle" && plain({ rich_text: b.toggle.rich_text }) === DETAILS_HEADING);
  const details = detailsBlock
    ? (await n.blocks.children.list({ block_id: detailsBlock.id, page_size: 50 })).results.map((b) => plain({ rich_text: b[b.type]?.rich_text })).filter(Boolean).join("\n")
    : null;
  return {
    title: plain(p.Name),
    status: p.Status?.select?.name ?? null,
    sent: p.Sent?.date?.start ?? null,
    details,
    notes: results.filter((b) => b.type === "paragraph").map((b) => plain({ rich_text: b.paragraph.rich_text })).filter((t) => t.startsWith("Note: ")).map((t) => t.slice(6)),
    place: p.Place?.place ?? null,
    cover: page.cover ?? null,
    comment: plain(p.Comment) || null,
    telegram: parseRef(plain(p["Telegram message"])),
    text: plain(p.Message) || (quote ? quote.quote.rich_text.map((t) => t.plain_text ?? t.text?.content).join("") : null),
    url: p.Link?.url ?? null,
    from: plain(p.From) || null,
    session: plain(p.Session) || null,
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

// Writes the filing onto the entry. `cover` is a Notion file object; `place` needs
// real coordinates, so it's only set when they were shared or found in a maps link.
export async function fileEntry(pageId, f, { link = null, cover = null, place = null, collectionId = null } = {}) {
  const n = notion();
  const { items } = await ensureDatabases();
  const amount = f.receipt?.total ?? f.product?.price ?? null;
  const currency = f.receipt?.currency ?? f.product?.currency ?? null;
  const due = [f.due, f.offer?.ends].find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? "")) ?? null;
  const properties = {
    Name: { title: text(f.title, 200) },
    Status: { select: { name: STATUS.inbox } },
    Category: { select: { name: KIND_LABELS[f.kind] ?? KIND_LABELS.note } },
    Area: { select: { name: AREAS[f.area] ?? AREAS.personal } },
    Summary: { rich_text: text(f.summary) },
    Why: { rich_text: f.why ? text(f.why) : [] },
    ...(items.properties["Why (guess)"] ? { "Why (guess)": { rich_text: f.guess && !f.why ? text(f.guess) : [] } } : {}),
    ...(items.properties["Filed because"] ? { "Filed because": { rich_text: f.filedBecause ? text(f.filedBecause) : [] } } : {}),
    Tags: { multi_select: [...new Set((f.tags ?? []).map((t) => t.toLowerCase().replace(/,/g, " ").trim()).filter(Boolean))].slice(0, 6).map((name) => ({ name })) },
    // An offer's end date goes on the calendar too, so it isn't missed.
    Due: { date: due ? { start: due } : null },
    ...(items.properties.Offer ? { Offer: { rich_text: f.offer?.summary ? text(f.offer.summary) : [] } } : {}),
    ...(items.properties["Offer ends"] ? { "Offer ends": { date: f.offer?.summary && /^\d{4}-\d{2}-\d{2}$/.test(f.offer.ends ?? "") ? { start: f.offer.ends } : null } } : {}),
    ...(items.properties["Next step"] ? { "Next step": { rich_text: f.nextStep ? text(f.nextStep) : [] } } : {}),
    Amount: { number: typeof amount === "number" ? amount : null },
    Currency: { select: currency ? { name: currency.toUpperCase().slice(0, 10) } : null },
    ...(link ? { Link: { url: link } } : {}),
    ...(collectionId && items.properties.Collection ? { Collection: { relation: [{ id: collectionId }] } } : {}),
    ...(place && items.properties.Place ? { Place: { place: place } } : {}),
  };
  await n.pages.update({ page_id: pageId, properties, ...(cover ? { cover } : {}) });
  // Refiling an item doesn't repeat details it already shows.
  const shown = new Set((await n.blocks.children.list({ block_id: pageId, page_size: 100 })).results.map((b) => plain({ rich_text: b[b.type]?.rich_text })));
  const children = [];
  const lines = facts(f).filter((l) => !shown.has(l));
  if (f.keyText && shown.has(f.keyText.slice(0, 2000))) f = { ...f, keyText: null };
  if (lines.length) children.push(...lines.map((l) => ({ type: "bulleted_list_item", bulleted_list_item: { rich_text: text(l) } })));
  if (f.keyText) children.push({ type: "code", code: { language: "plain text", rich_text: text(f.keyText) } });
  if (children.length) await n.blocks.children.append({ block_id: pageId, children });
}

// For batch filing: everything that doesn't need Claude, done as soon as an item is
// saved. The link's title and preview image, a map pin, and the page's text, kept so
// the batch can file it later without fetching the page again.
export async function prepareEntry(pageId, { title = null, category = null, link = null, cover = null, place = null, details = [] } = {}) {
  const n = notion();
  const { items } = await ensureDatabases();
  await n.pages.update({
    page_id: pageId,
    properties: {
      Status: { select: { name: STATUS.toFile } },
      ...(title ? { Name: { title: text(title, 200) } } : {}),
      // A first guess from the page or file type; the batch decides for real.
      ...(category ? { Category: { select: { name: category } } } : {}),
      ...(link ? { Link: { url: link } } : {}),
      ...(place && items.properties.Place ? { Place: { place } } : {}),
    },
    ...(cover ? { cover } : {}),
  });
  if (details.length) {
    await n.blocks.children.append({ block_id: pageId, children: [{
      type: "toggle",
      toggle: { rich_text: text(DETAILS_HEADING), children: details.slice(0, 40).map((d) => para(d)) },
    }] });
  }
}

// Items waiting for the next batch, oldest first.
export async function waitingItems(limit = 25) {
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { property: "Status", select: { equals: STATUS.toFile } },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    page_size: limit,
  });
  return res.results.filter((p) => !p.in_trash).map((p) => p.id.replace(/-/g, ""));
}

export async function markFailed(pageId, reason) {
  await notion().pages.update({
    page_id: pageId,
    properties: { Status: { select: { name: STATUS.failed } }, Summary: { rich_text: text(`Couldn’t file this: ${reason}`) } },
  });
}

export const trash = (pageId) => notion().pages.update({ page_id: pageId, in_trash: true });
export const setCollection = (pageId, collectionId) => notion().pages.update({ page_id: pageId, properties: { Collection: { relation: [{ id: collectionId }] } } });

export async function addNote(pageId, note, { why = true } = {}) {
  const n = notion();
  await n.blocks.children.append({ block_id: pageId, children: [para(`Note: ${note}`)] });
  const page = await n.pages.retrieve({ page_id: pageId });
  if (why && !page.properties.Why?.rich_text?.length) {
    await n.pages.update({ page_id: pageId, properties: { Why: { rich_text: text(note) } } });
  }
  return page;
}

// Archives an item: it stays in Notion and in search, but isn't brought up again.
// Setting its Status back to Inbox in Notion undoes it.
export async function archiveItem(pageId, reason) {
  const { items } = await ensureDatabases();
  await notion().pages.update({ page_id: pageId, properties: {
    Status: { select: { name: STATUS.archived } },
    ...(items.properties["Archived because"] && reason ? { "Archived because": { rich_text: text(reason) } } : {}),
  } });
}

// Events whose date has gone, archived the day after. Returns what was archived.
export async function archivePassedEvents(today) {
  const { items } = await ensureDatabases();
  const pages = await queryAll(items.ds, { filter: { and: [
    { property: "Category", select: { equals: KIND_LABELS.event } },
    { property: "Status", select: { equals: STATUS.inbox } },
    { property: "Due", date: { before: today } },
  ] } });
  const out = [];
  for (const p of pages) {
    const due = p.properties.Due?.date?.start?.slice(0, 10);
    await archiveItem(p.id, `The event has passed (${due})`);
    out.push({ id: p.id.replace(/-/g, ""), title: plain(p.properties.Name), due });
  }
  return out;
}

// Entries saved more than `olderThanMs` ago that were never filed.
export async function unfinished(olderThanMs = 120_000) {
  const before = new Date(Date.now() - olderThanMs).toISOString();
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { and: [
      { property: "Status", select: { equals: STATUS.filing } },
      { timestamp: "created_time", created_time: { before } },
    ] },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    page_size: 25,
  });
  return res.results.map((p) => ({ id: p.id.replace(/-/g, ""), createdTime: p.created_time }));
}

// Recent filed items that aren't in a collection yet: candidates to group.
export async function unsortedItems({ exclude = [], limit = 40 } = {}) {
  const { items } = await ensureDatabases();
  if (!items.properties.Collection) return [];
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { and: [
      { property: "Collection", relation: { is_empty: true } },
      { property: "Status", select: { does_not_equal: STATUS.filing } },
      { property: "Status", select: { does_not_equal: STATUS.failed } },
      { property: "Status", select: { does_not_equal: STATUS.toFile } },
    ] },
    sorts: [{ timestamp: "created_time", direction: "descending" }],
    page_size: limit,
  });
  const skip = new Set(exclude.map((id) => id.replace(/-/g, "")));
  return res.results.filter((p) => !p.in_trash && !skip.has(p.id.replace(/-/g, ""))).map(brief);
}

// ---------- collections ----------

export async function listCollections() {
  const { collections } = await ensureDatabases();
  const out = [];
  let cursor;
  do {
    const res = await notion().dataSources.query({
      data_source_id: collections.ds,
      filter: { property: "Status", select: { does_not_equal: COLLECTION_STATUS.retired } },
      start_cursor: cursor,
      page_size: 100,
    });
    for (const p of res.results) {
      if (p.in_trash) continue;
      const area = p.properties.Area?.select?.name;
      out.push({
        id: p.id.replace(/-/g, ""),
        url: p.url,
        name: plain(p.properties.Name),
        area: area === AREAS.work ? "work" : "personal",
        summary: plain(p.properties.Summary),
        count: p.properties["Item count"]?.rollup?.number ?? null,
        hasCover: Boolean(p.cover),
      });
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return out;
}

export async function createCollection({ name, area, summary }) {
  const { collections } = await ensureDatabases();
  const page = await notion().pages.create({
    parent: { data_source_id: collections.ds },
    properties: {
      Name: { title: text(name, 200) },
      Area: { select: { name: AREAS[area] ?? AREAS.personal } },
      Summary: { rich_text: text(summary ?? "") },
      Status: { select: { name: COLLECTION_STATUS.active } },
    },
  });
  return { id: page.id.replace(/-/g, ""), url: page.url, name, area, summary, count: 0, hasCover: false };
}

export async function updateCollection(id, { summary, cover } = {}) {
  const update = { page_id: id };
  if (summary) update.properties = { Summary: { rich_text: text(summary) } };
  if (cover) update.cover = cover;
  if (update.properties || update.cover) await notion().pages.update(update);
}

export { plain };

// ---------- covers ----------

// Recent items with a link but no cover, so a missed preview image can be found again.
export async function linksWithoutCover(limit = 100) {
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { property: "Link", url: { is_not_empty: true } },
    sorts: [{ timestamp: "created_time", direction: "descending" }],
    page_size: limit,
  });
  return res.results.filter((p) => !p.in_trash && !p.cover).map((p) => ({ id: p.id.replace(/-/g, ""), link: p.properties.Link.url }));
}

export const setCover = (pageId, cover) => notion().pages.update({ page_id: pageId, cover });

// ---------- filing log ----------

export const LOG_TITLE = "Filing log";
const LOG_INTRO = "What each filing run changed, newest first.";

// The "Filing log" page inside the shared page, made on first use.
async function logPage() {
  const n = notion();
  let cursor;
  do {
    const res = await n.blocks.children.list({ block_id: config.notionPageId, start_cursor: cursor, page_size: 100 });
    const found = res.results.find((b) => b.type === "child_page" && b.child_page.title === LOG_TITLE);
    if (found) return found.id;
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  const page = await n.pages.create({
    parent: { type: "page_id", page_id: config.notionPageId },
    properties: { title: { title: text(LOG_TITLE) } },
    children: [para(LOG_INTRO)],
  });
  return page.id;
}

// Adds a short recap of one run to the top of the log. Each line is a list of rich
// text pieces: strings, or { mention: pageId }.
export async function logRun(heading, lines) {
  const n = notion();
  const id = await logPage();
  const first = (await n.blocks.children.list({ block_id: id, page_size: 1 })).results[0];
  const rich = (parts) => parts.flatMap((x) => (typeof x === "string" ? text(x) : [mention(x.mention)]));
  await n.blocks.children.append({
    block_id: id,
    position: first && plain({ rich_text: first.paragraph?.rich_text }) === LOG_INTRO ? { type: "after_block", after_block: { id: first.id } } : { type: "start" },
    children: [
      { type: "heading_3", heading_3: { rich_text: text(heading) } },
      ...lines.slice(0, 90).map((l) => ({ type: "bulleted_list_item", bulleted_list_item: { rich_text: rich(l) } })),
    ],
  });
}

// ---------- for nudges and the weekly message ----------

const summaryOf = (p) => ({
  id: p.id.replace(/-/g, ""),
  url: p.url,
  title: plain(p.properties.Name),
  link: p.properties.Link?.url ?? null,
  source: plain(p.properties.Source) || null,
  tags: (p.properties.Tags?.multi_select ?? []).map((t) => t.name),
  sent: p.properties.Sent?.date?.start ?? null,
  resurfaced: p.properties.Resurfaced?.date?.start?.slice(0, 10) ?? null,
  category: p.properties.Category?.select?.name ?? null,
  status: p.properties.Status?.select?.name ?? null,
  offer: plain(p.properties.Offer) || null,
  nextStep: plain(p.properties["Next step"]) || null,
  due: p.properties.Due?.date?.start?.slice(0, 10) ?? null,
  reminded: p.properties.Reminded?.date?.start?.slice(0, 10) ?? null,
  created: p.created_time,
});

// Open items with an offer, a next step or a date: the things worth acting on.
export async function actionableItems() {
  const { items } = await ensureDatabases();
  const p = items.properties;
  const any = [["Offer", { rich_text: { is_not_empty: true } }], ["Next step", { rich_text: { is_not_empty: true } }], ["Due", { date: { is_not_empty: true } }]]
    .filter(([name]) => p[name]).map(([property, f]) => ({ property, ...f }));
  if (!any.length) return [];
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { and: [...OPEN, { or: any }] },
    page_size: 100,
  });
  return res.results.filter((x) => !x.in_trash).map(summaryOf);
}

// Items and collections added since a time.
export async function addedSince(iso) {
  const { items, collections } = await ensureDatabases();
  const since = { timestamp: "created_time", created_time: { on_or_after: iso } };
  const [i, c] = await Promise.all([
    notion().dataSources.query({ data_source_id: items.ds, filter: since, page_size: 100 }),
    notion().dataSources.query({ data_source_id: collections.ds, filter: since, page_size: 100 }),
  ]);
  return {
    items: i.results.filter((x) => !x.in_trash).map(summaryOf),
    collections: c.results.filter((x) => !x.in_trash).map((x) => ({ id: x.id.replace(/-/g, ""), url: x.url, name: plain(x.properties.Name) })),
  };
}

export const markReminded = (pageId, isoDate) => notion().pages.update({ page_id: pageId, properties: { Reminded: { date: { start: isoDate } } } });

// ---------- briefing ----------

export const BRIEFING = "Briefing";

// Replaces the briefing at the top of the home page: a blue callout, so it stands
// apart from everything else. `children` are the blocks inside it.
export async function writeBriefing(subtitle, children) {
  const n = notion();
  const home = (await n.blocks.children.list({ block_id: config.notionPageId, page_size: 100 })).results;
  for (const b of home) {
    if (b.type === "callout" && plain({ rich_text: b.callout.rich_text }).startsWith(BRIEFING)) await n.blocks.delete({ block_id: b.id });
  }
  await n.blocks.children.append({
    block_id: config.notionPageId,
    position: { type: "start" },
    children: [{
      type: "callout",
      callout: {
        rich_text: [
          { type: "text", text: { content: BRIEFING }, annotations: { bold: true } },
          { type: "text", text: { content: `  ${subtitle}` }, annotations: { color: "gray" } },
        ],
        icon: { type: "emoji", emoji: "📌" },
        color: "blue_background",
        children: children.slice(0, 60),
      },
    }],
  });
}

// ---------- duplicates ----------

// An item already saved with this link, if any.
export async function findByLink(url) {
  const { items } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { property: "Link", url: { equals: url } },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    page_size: 5,
  });
  const p = res.results.find((x) => !x.in_trash);
  return p ? { id: p.id.replace(/-/g, ""), url: p.url, status: p.properties.Status?.select?.name ?? null } : null;
}

// The same link sent again: noted on the item that has it, and the new message added
// to its references, so a comment or reply to it finds the item. The original record
// stays as it was. Something marked done comes back.
export async function noteResent(pageId, { sentAt, text: words = null, telegram = null, reopen = false }) {
  const n = notion();
  const { items } = await ensureDatabases();
  await n.blocks.children.append({ block_id: pageId, children: [para(`Sent again ${sessionLabel(sentAt)}${words ? `: ${words}` : ""}`)] });
  const properties = {
    ...(reopen ? { Status: { select: { name: STATUS.inbox } } } : {}),
  };
  if (telegram && items.properties["Telegram message"]) {
    const page = await n.pages.retrieve({ page_id: pageId });
    const refs = plain(page.properties["Telegram message"]);
    properties["Telegram message"] = { rich_text: text(refs ? `${refs} ${telegram}` : telegram) };
  }
  if (Object.keys(properties).length) await n.pages.update({ page_id: pageId, properties });
}

// ---------- corrections ----------

const FILED_AS_SEP = " · ";
export const filedAs = ({ category, area, collection }) => [category, area, collection ?? "No collection"].join(FILED_AS_SEP);
const parseFiledAs = (s) => {
  const [category, area, collection] = s.split(FILED_AS_SEP);
  return { category: category || null, area: area || null, collection: collection && collection !== "No collection" ? collection : null };
};

export async function recordFiledAs(pageId, what) {
  const { items } = await ensureDatabases();
  if (!items.properties["Filed as"]) return;
  await notion().pages.update({ page_id: pageId, properties: { "Filed as": { rich_text: text(filedAs(what)) } } });
}

async function queryAllItems(filter, limit = 300) {
  const { items } = await ensureDatabases();
  return queryAll(items.ds, { filter, sorts: [{ timestamp: "created_time", direction: "descending" }], limit });
}

const collectionNames = async () => new Map((await listCollectionsAll()).map((c) => [c.id, c.name]));
async function listCollectionsAll() {
  const { collections } = await ensureDatabases();
  const res = await notion().dataSources.query({ data_source_id: collections.ds, page_size: 100 });
  return res.results.filter((p) => !p.in_trash).map((p) => ({ id: p.id.replace(/-/g, ""), name: plain(p.properties.Name) }));
}

const nowFiled = (p, names) => ({
  category: p.properties.Category?.select?.name ?? null,
  area: p.properties.Area?.select?.name ?? null,
  collection: (p.properties.Collection?.relation ?? []).map((r) => names.get(r.id.replace(/-/g, ""))).filter(Boolean)[0] ?? null,
});

// Items the person refiled by hand: what filing chose, and what they changed it to.
// Newest first. These are lessons for the next filing.
export async function corrections(limit = 40) {
  const { items } = await ensureDatabases();
  if (!items.properties["Filed as"]) return [];
  const pages = await queryAllItems({ property: "Filed as", rich_text: { is_not_empty: true } });
  const names = await collectionNames();
  const out = [];
  for (const p of pages) {
    const c = changedBy(p, names);
    if (!c.changed.length) continue;
    out.push({ id: p.id.replace(/-/g, ""), title: plain(p.properties.Name), source: plain(p.properties.Source) || null, link: p.properties.Link?.url ?? null, ...c });
    if (out.length >= limit) break;
  }
  return out;
}

// What was changed by hand since filing: none of category, area or collection, or some.
function changedBy(p, names) {
  const filedAs = parseFiledAs(plain(p.properties["Filed as"]));
  const changedTo = nowFiled(p, names);
  return { filedAs, changedTo, changed: ["category", "area", "collection"].filter((k) => (filedAs[k] ?? null) !== (changedTo[k] ?? null)) };
}

// How much of each month's filing was changed by hand, by the month items were saved,
// newest first. Fewer changes over time means filing is learning.
export async function correctionRates(sinceIso) {
  const { items } = await ensureDatabases();
  if (!items.properties["Filed as"]) return [];
  const pages = await queryAllItems({ and: [
    { property: "Filed as", rich_text: { is_not_empty: true } },
    { timestamp: "created_time", created_time: { on_or_after: sinceIso } },
  ] }, 3000);
  const names = await collectionNames();
  const months = new Map();
  for (const p of pages) {
    const month = localDate(new Date(p.created_time)).iso.slice(0, 7);
    const m = months.get(month) ?? { month, filed: 0, changed: 0 };
    m.filed++;
    if (changedBy(p, names).changed.length) m.changed++;
    months.set(month, m);
  }
  return [...months.values()].sort((a, b) => b.month.localeCompare(a.month));
}

// Filed items saved before "Filed as" existed get it now, so later changes count.
export async function backfillFiledAs(limit = 300) {
  const { items } = await ensureDatabases();
  if (!items.properties["Filed as"]) return 0;
  const pages = await queryAllItems({ and: [
    { property: "Filed as", rich_text: { is_empty: true } },
    { or: [{ property: "Status", select: { equals: STATUS.inbox } }, { property: "Status", select: { equals: STATUS.done } }] },
  ] }, limit);
  const names = await collectionNames();
  for (const p of pages) await recordFiledAs(p.id.replace(/-/g, ""), nowFiled(p, names));
  return pages.length;
}

// ---------- resurfacing ----------

// Filed items, not done, saved before `beforeIso`: candidates to bring back up.
export async function olderItems(beforeIso, limit = 200) {
  const pages = await queryAllItems({ and: [
    { property: "Status", select: { equals: STATUS.inbox } },
    { timestamp: "created_time", created_time: { before: beforeIso } },
  ] }, limit);
  return pages.map((p) => ({ ...summaryOf(p), summary: plain(p.properties.Summary) || null }));
}

export const markResurfaced = (pageId, isoDate) => notion().pages.update({ page_id: pageId, properties: { Resurfaced: { date: { start: isoDate } } } });

// ---------- search ----------

// Items whose name, summary, comment, reasons, message or source contain any of the
// words, or that carry one of them as a tag. Ranking is left to the caller.
export async function findItems(words, { category = null, range = null, limit = 100 } = {}) {
  const { items } = await ensureDatabases();
  const p = items.properties;
  const textProps = ["Summary", "Comment", "Why", "Why (guess)", "Message", "Source", "Filed because"].filter((x) => p[x]);
  // Notion refuses a tag that doesn't exist, so only ask for tags it has: "font"
  // finds the tag "fonts".
  const tagNames = words.length ? ((await notion().dataSources.retrieve({ data_source_id: items.ds })).properties.Tags?.multi_select?.options ?? []).map((o) => o.name) : [];
  const any = words.flatMap((w) => [
    { property: "Name", title: { contains: w } },
    ...textProps.map((x) => ({ property: x, rich_text: { contains: w } })),
    ...tagNames.filter((t) => t.toLowerCase().includes(w.toLowerCase())).slice(0, 5).map((t) => ({ property: "Tags", multi_select: { contains: t } })),
  ]);
  const parts = [{ property: "Status", select: { does_not_equal: STATUS.filing } }];
  if (any.length) parts.push({ or: any.slice(0, 100) });
  if (category) parts.push({ property: "Category", select: { equals: category } });
  // Sent carries a time, so the last day runs up to the start of the next.
  if (range) {
    const next = new Date(Date.parse(`${range.to}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
    parts.push({ property: "Sent", date: { on_or_after: range.from } }, { property: "Sent", date: { before: next } });
  }
  const res = await notion().dataSources.query({
    data_source_id: items.ds,
    filter: { and: parts },
    sorts: [{ timestamp: "created_time", direction: "descending" }],
    page_size: limit,
  });
  return res.results.filter((x) => !x.in_trash).map((x) => ({
    ...summaryOf(x),
    summary: plain(x.properties.Summary) || null,
    comment: plain(x.properties.Comment) || null,
    why: plain(x.properties.Why) || null,
    message: plain(x.properties.Message) || null,
  }));
}

export async function findCollections(words) {
  if (!words.length) return [];
  const { collections } = await ensureDatabases();
  const res = await notion().dataSources.query({
    data_source_id: collections.ds,
    filter: { and: [
      { property: "Status", select: { does_not_equal: COLLECTION_STATUS.retired } },
      { or: words.flatMap((w) => [{ property: "Name", title: { contains: w } }, { property: "Summary", rich_text: { contains: w } }]) },
    ] },
    page_size: 20,
  });
  return res.results.filter((x) => !x.in_trash).map((x) => ({ id: x.id.replace(/-/g, ""), url: x.url, name: plain(x.properties.Name), summary: plain(x.properties.Summary) }));
}
