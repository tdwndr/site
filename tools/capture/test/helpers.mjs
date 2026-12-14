// Test doubles: an in-memory Notion, a recording Telegram, and canned filing.
import { randomUUID } from "node:crypto";

process.env.CAPTURE_SECRET = "test-secret-that-is-long-enough-123";
process.env.TELEGRAM_BOT_TOKEN = "123:abc";
process.env.TELEGRAM_OWNER_ID = "42";
process.env.ANTHROPIC_API_KEY = "test";
process.env.NOTION_TOKEN = "secret_test";
process.env.CAPTURE_COMMENT_WAIT_MS = "0";
process.env.NOTION_PAGE_ID = "https://www.notion.so/Inbox-0123456789abcdef0123456789abcdef";

export const PARENT = "0123456789abcdef0123456789abcdef";

const norm = (id) => String(id).replace(/-/g, "");
const plain = (v) => (v?.title ?? v?.rich_text ?? []).map((t) => t.text?.content ?? "").join("");

// Enough of Notion's filter language for the queries the code makes.
function matches(page, f) {
  if (!f) return true;
  if (f.and) return f.and.every((x) => matches(page, x));
  if (f.or) return f.or.some((x) => matches(page, x));
  if (f.timestamp === "created_time") return (!f.created_time.before || page.created_time < f.created_time.before) && (!f.created_time.on_or_after || page.created_time >= f.created_time.on_or_after);
  const v = page.properties[f.property];
  if (f.select) {
    const name = v?.select?.name ?? null;
    if ("equals" in f.select) return name === f.select.equals;
    if ("does_not_equal" in f.select) return name !== f.select.does_not_equal;
  }
  if (f.title) return plain(v).toLowerCase().includes(f.title.contains.toLowerCase());
  if (f.multi_select) return (v?.multi_select ?? []).some((t) => t.name === f.multi_select.contains);
  if (f.rich_text) {
    const s = plain(v);
    if ("contains" in f.rich_text) return s.toLowerCase().includes(f.rich_text.contains.toLowerCase());
    if ("equals" in f.rich_text) return s === f.rich_text.equals;
    if ("starts_with" in f.rich_text) return s.startsWith(f.rich_text.starts_with);
    if (f.rich_text.is_not_empty) return s !== "";
    if (f.rich_text.is_empty) return s === "";
  }
  if (f.date) {
    const d = v?.date?.start ?? null;
    if (f.date.is_not_empty) return Boolean(d);
    if (f.date.is_empty) return !d;
    if ("on_or_before" in f.date) return Boolean(d) && d.slice(0, 10) <= f.date.on_or_before;
    if ("on_or_after" in f.date) return Boolean(d) && d.slice(0, 10) >= f.date.on_or_after;
    if ("before" in f.date) return Boolean(d) && d.slice(0, 10) < f.date.before;
  }
  if (f.url) {
    if ("equals" in f.url) return v?.url === f.url.equals;
    if (f.url.is_not_empty) return Boolean(v?.url);
    if (f.url.is_empty) return !v?.url;
  }
  if (f.relation) {
    const ids = (v?.relation ?? []).map((r) => norm(r.id));
    if (f.relation.is_empty) return ids.length === 0;
    if (f.relation.contains) return ids.includes(norm(f.relation.contains));
  }
  throw new Error(`Fake Notion can't filter on ${JSON.stringify(f)}`);
}

export function fakeServices() {
  const notion = { pages: new Map(), blocks: new Map(), databases: new Map(), dataSources: new Map(), uploads: new Map(), views: new Map(), calls: [], failViews: false };
  notion.blocks.set(PARENT, []);
  const telegram = [];
  let nextMessage = 1000;
  const real = globalThis.fetch;
  const json = (body, status = 200) => Response.json(body, { status });
  const error = (status, message) => json({ object: "error", status, code: "validation_error", message }, status);

  // Adds properties to a data source, giving each an ID and making the other side of a
  // two-way relation.
  function addProperties(ds, props) {
    for (const [name, def] of Object.entries(props)) {
      if (def.place && notion.refusePlace) throw new Error("Place properties aren't available");
      ds.properties[name] = { id: name.slice(0, 4).toLowerCase() + Math.random().toString(36).slice(2, 6), name, ...structuredClone(def) };
      const other = def.relation?.dual_property?.synced_property_name;
      if (other) {
        const target = notion.dataSources.get(norm(def.relation.data_source_id));
        target.properties[other] = { id: "rel" + Math.random().toString(36).slice(2, 6), name: other, relation: { data_source_id: ds.id, synced_property_name: name } };
      }
    }
  }

  // Rollups are worked out when read, like Notion does.
  function withRollups(p) {
    const ds = notion.dataSources.get(norm(p.parent?.data_source_id ?? ""));
    if (!ds?.properties["Item count"]) return p;
    const items = [...notion.pages.values()].filter((x) => !x.in_trash && (x.properties.Collection?.relation ?? []).some((r) => norm(r.id) === p.id));
    return { ...p, properties: { ...p.properties, "Item count": { type: "rollup", rollup: { type: "number", number: items.length } } } };
  }

  async function notionApi(method, path, body, query) {
    notion.calls.push({ method, path, body });
    let m;
    if ((m = path.match(/^blocks\/([\w-]+)$/)) && method === "DELETE") {
      const id = norm(m[1]);
      for (const list of notion.blocks.values()) {
        const i = list.findIndex((b) => b.id === id);
        if (i >= 0) list.splice(i, 1);
      }
      return json({ id, archived: true });
    }
    if ((m = path.match(/^blocks\/([\w-]+)\/children$/))) {
      const id = norm(m[1]);
      // Like Notion, uploaded files read back as temporary file URLs.
      const asRead = (b) => (b[b.type]?.type === "file_upload" ? { ...b, [b.type]: { type: "file", file: { url: `https://files.example/${b[b.type].file_upload.id}.jpg?sig=1` } } } : b);
      if (method === "GET") return json({ results: (notion.blocks.get(id) ?? []).map(asRead), has_more: false, next_cursor: null });
      const list = notion.blocks.get(id) ?? [];
      const added = body.children.map((b) => ({ id: norm(randomUUID()), ...structuredClone(b) }));
      const pos = body.position;
      const at = pos?.type === "start" ? 0 : pos?.type === "after_block" ? list.findIndex((b) => b.id === norm(pos.after_block.id)) + 1 : list.length;
      list.splice(at, 0, ...added);
      for (const b of added) if (b[b.type]?.children) notion.blocks.set(b.id, b[b.type].children);
      notion.blocks.set(id, list);
      return json({ results: added });
    }
    if (path === "databases" && method === "POST") {
      const dbId = norm(randomUUID()), dsId = norm(randomUUID());
      const title = body.title[0].text.content;
      notion.databases.set(dbId, { id: dbId, title, data_sources: [{ id: dsId }] });
      const ds = { id: dsId, database_id: dbId, title, properties: {}, url: `https://www.notion.so/${dbId}` };
      notion.dataSources.set(dsId, ds);
      try { addProperties(ds, body.initial_data_source.properties); } catch (e) { return error(400, e.message); }
      notion.blocks.get(norm(body.parent.page_id)).push({ id: dbId, type: "child_database", child_database: { title } });
      return json(notion.databases.get(dbId));
    }
    if ((m = path.match(/^databases\/([\w-]+)$/))) return json(notion.databases.get(norm(m[1])));
    if ((m = path.match(/^data_sources\/([\w-]+)$/))) {
      const ds = notion.dataSources.get(norm(m[1]));
      if (method === "PATCH") { try { addProperties(ds, body.properties); } catch (e) { return error(400, e.message); } }
      return json(ds);
    }
    if ((m = path.match(/^data_sources\/([\w-]+)\/query$/))) {
      const dsId = norm(m[1]);
      let results = [...notion.pages.values()].filter((p) => !p.in_trash && norm(p.parent.data_source_id) === dsId && matches(p, body.filter));
      const sort = body.sorts?.[0];
      if (sort?.timestamp === "created_time") results.sort((a, b) => (a.seq - b.seq) * (sort.direction === "descending" ? -1 : 1));
      results = results.slice(0, body.page_size ?? 100).map(withRollups);
      return json({ results, has_more: false, next_cursor: null });
    }
    if (path === "pages" && method === "POST") {
      const id = norm(randomUUID());
      const pageObj = { id, url: `https://www.notion.so/${id}`, created_time: new Date().toISOString(), seq: notion.pages.size, properties: structuredClone(body.properties), parent: body.parent, cover: null };
      notion.pages.set(id, pageObj);
      notion.blocks.set(id, structuredClone(body.children ?? []).map((b) => ({ id: norm(randomUUID()), ...b })));
      if (body.parent.page_id) notion.blocks.get(norm(body.parent.page_id)).push({ id, type: "child_page", child_page: { title: body.properties.title.title[0].text.content } });
      return json(pageObj);
    }
    if ((m = path.match(/^pages\/([\w-]+)$/))) {
      const p = notion.pages.get(norm(m[1]));
      if (!p) return json({ object: "error", code: "object_not_found", message: "Not found" }, 404);
      if (method === "PATCH") {
        Object.assign(p.properties, structuredClone(body.properties ?? {}));
        if (body.cover) p.cover = structuredClone(body.cover);
        if (body.in_trash) p.in_trash = true;
      }
      return json(withRollups(p));
    }
    if (path === "file_uploads" && method === "POST") {
      const id = randomUUID();
      notion.uploads.set(id, { ...body, status: "pending" });
      return json({ id, status: "pending" });
    }
    if ((m = path.match(/^file_uploads\/([\w-]+)\/send$/))) {
      notion.uploads.get(m[1]).status = "uploaded";
      notion.uploads.get(m[1]).size = body.get("file").size;
      return json({ id: m[1], status: "uploaded" });
    }
    if (path === "views" && method === "GET") {
      const ds = norm(query.get("data_source_id"));
      const results = [...notion.views.values()].filter((v) => norm(v.data_source_id) === ds && !v.create_database).map((v) => ({ object: "view", id: v.id }));
      return json({ object: "list", results, has_more: false, next_cursor: null });
    }
    if (path === "views" && method === "POST") {
      if (notion.failViews) return error(400, "Views aren't available");
      const id = norm(randomUUID());
      notion.views.set(id, { id, object: "view", ...structuredClone(body) });
      if (body.create_database) {
        const parent = norm(body.create_database.parent.page_id);
        const list = notion.blocks.get(parent) ?? [];
        const after = body.create_database.position?.block_id;
        const at = after ? list.findIndex((b) => b.id === norm(after)) + 1 : list.length;
        list.splice(at, 0, { id: norm(randomUUID()), type: "child_database", child_database: { title: "" }, linked_view: id });
        notion.blocks.set(parent, list);
      }
      return json(notion.views.get(id));
    }
    if ((m = path.match(/^views\/([\w-]+)$/))) {
      if (method === "PATCH") Object.assign(notion.views.get(norm(m[1])), structuredClone(body));
      return json(notion.views.get(norm(m[1])));
    }
    return json({ object: "error", code: "invalid_request_url", message: `No fake for ${method} ${path}` }, 400);
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.hostname === "api.notion.com") {
      const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(init.body) : undefined;
      return notionApi(method, url.pathname.replace(/^\/v1\//, ""), body, url.searchParams);
    }
    if (url.hostname === "files.example") return new Response(new Uint8Array([0xff, 0xd8, 0xff, 9]));
    if (url.href.startsWith("https://api.telegram.org/file/")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
    if (url.hostname === "api.telegram.org") {
      const tgMethod = url.pathname.split("/").pop();
      const body = init.body ? JSON.parse(init.body) : {};
      telegram.push({ method: tgMethod, body });
      const result = tgMethod === "getFile" ? { file_path: "photos/x.jpg" }
        : tgMethod === "getMe" ? { username: "test_capture_bot" }
        : tgMethod === "sendMessage" ? { message_id: nextMessage++ } : true;
      return json({ ok: true, result });
    }
    return real(input, init);
  };
  return { notion, telegram, restore: () => { globalThis.fetch = real; } };
}

// Canned filing. Words in the message steer it, so tests can ask for collections.
export const filingCalls = [];
export const fakeFiling = (overrides = {}) => async ({ item, page, file, context }) => {
  filingCalls.push({ item, page, context });
  const text = item.input.text ?? "";
  const lisbon = /lisbon/i.test(text + (item.input.url ?? ""));
  const existing = context?.collections?.find((c) => c.name === "Lisbon trip");
  return {
    kind: file ? "receipt" : page ? "read" : "note",
    area: /work/i.test(text) ? "work" : "personal",
    collection: lisbon
      ? (existing ? { choice: "existing", id: existing.id, name: null, summary: "Plans for Lisbon." } : { choice: "new", id: null, name: "Lisbon trip", summary: "Plans for Lisbon." })
      : { choice: "none", id: null, name: null, summary: null },
    alsoBelong: lisbon && !existing ? (context?.unsorted ?? []).filter((u) => /lisbon/i.test(u.title)).map((u) => u.id) : [],
    title: page?.title ?? (file ? "Pret A Manger" : (text || "Note").slice(0, 40)),
    summary: "A test summary.",
    why: text.includes("for Sam") ? "Gift idea for Sam" : null,
    guess: text.includes("for Sam") ? null : "Possibly something to come back to",
    tags: ["Testing", "testing"],
    due: null,
    offer: null, nextStep: null,
    receipt: file ? { merchant: "Pret", total: 4.5, currency: "GBP", date: "2026-12-12", category: "food" } : null,
    place: null, event: null, product: null, keyText: null,
    filedBecause: lisbon ? "Mentions Lisbon" : null,
    ...overrides,
  };
};

export const fakeLink = async (url) => ({ url, title: `Page at ${new URL(url).hostname}`, description: "desc", siteName: "Site", text: "body", image: `https://img.example/${new URL(url).hostname}.jpg` });
