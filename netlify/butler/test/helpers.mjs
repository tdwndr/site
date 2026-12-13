// Test doubles: an in-memory Notion, a recording Telegram, and canned filing.
import { randomUUID } from "node:crypto";

process.env.BUTLER_SECRET = "test-secret-that-is-long-enough-123";
process.env.TELEGRAM_BOT_TOKEN = "123:abc";
process.env.TELEGRAM_OWNER_ID = "42";
process.env.ANTHROPIC_API_KEY = "test";
process.env.NOTION_TOKEN = "secret_test";
process.env.NOTION_PAGE_ID = "https://www.notion.so/Inbox-0123456789abcdef0123456789abcdef";

export const PARENT = "0123456789abcdef0123456789abcdef";

export function fakeServices() {
  const notion = { pages: new Map(), blocks: new Map(), databases: new Map(), dataSources: new Map(), uploads: new Map(), calls: [] };
  notion.blocks.set(PARENT, []);
  const telegram = [];
  let nextMessage = 1000;
  const real = globalThis.fetch;
  const json = (body, status = 200) => Response.json(body, { status });
  const norm = (id) => id.replace(/-/g, "");

  async function notionApi(method, path, body) {
    notion.calls.push({ method, path, body });
    let m;
    if ((m = path.match(/^blocks\/([\w-]+)\/children$/))) {
      const id = norm(m[1]);
      if (method === "GET") return json({ results: notion.blocks.get(id) ?? [], has_more: false, next_cursor: null });
      const list = notion.blocks.get(id) ?? [];
      list.push(...body.children);
      notion.blocks.set(id, list);
      return json({ results: body.children });
    }
    if (path === "databases" && method === "POST") {
      const dbId = norm(randomUUID()), dsId = norm(randomUUID());
      notion.databases.set(dbId, { id: dbId, data_sources: [{ id: dsId }] });
      notion.dataSources.set(dsId, { id: dsId, properties: { ...body.initial_data_source.properties }, url: `https://www.notion.so/${dbId}` });
      notion.blocks.get(norm(body.parent.page_id)).push({ id: dbId, type: "child_database", child_database: { title: body.title[0].text.content } });
      return json(notion.databases.get(dbId));
    }
    if ((m = path.match(/^databases\/([\w-]+)$/))) return json(notion.databases.get(norm(m[1])));
    if ((m = path.match(/^data_sources\/([\w-]+)$/))) {
      const ds = notion.dataSources.get(norm(m[1]));
      if (method === "PATCH") Object.assign(ds.properties, body.properties);
      return json(ds);
    }
    if ((m = path.match(/^data_sources\/([\w-]+)\/query$/))) {
      const [statusFilter, timeFilter] = body.filter.and;
      const results = [...notion.pages.values()].filter((p) => !p.in_trash
        && p.properties.Status?.select?.name === statusFilter.select.equals
        && p.created_time < timeFilter.created_time.before);
      return json({ results, has_more: false });
    }
    if (path === "pages" && method === "POST") {
      const id = norm(randomUUID());
      const pageObj = { id, url: `https://www.notion.so/${id}`, created_time: new Date().toISOString(), properties: structuredClone(body.properties), parent: body.parent };
      notion.pages.set(id, pageObj);
      notion.blocks.set(id, structuredClone(body.children ?? []));
      return json(pageObj);
    }
    if ((m = path.match(/^pages\/([\w-]+)$/))) {
      const p = notion.pages.get(norm(m[1]));
      if (!p) return json({ object: "error", code: "object_not_found", message: "Not found" }, 404);
      if (method === "PATCH") {
        Object.assign(p.properties, structuredClone(body.properties ?? {}));
        if (body.in_trash) p.in_trash = true;
      }
      return json(p);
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
    return json({ object: "error", code: "invalid_request_url", message: `No fake for ${method} ${path}` }, 400);
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.hostname === "api.notion.com") {
      const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(init.body) : undefined;
      return notionApi(method, url.pathname.replace(/^\/v1\//, ""), body);
    }
    if (url.hostname === "files.example") return new Response(new Uint8Array([0xff, 0xd8, 0xff, 9]));
    if (url.href.startsWith("https://api.telegram.org/file/")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
    if (url.hostname === "api.telegram.org") {
      const tgMethod = url.pathname.split("/").pop();
      const body = init.body ? JSON.parse(init.body) : {};
      telegram.push({ method: tgMethod, body });
      const result = tgMethod === "getFile" ? { file_path: "photos/x.jpg" }
        : tgMethod === "getMe" ? { username: "test_butler_bot" }
        : tgMethod === "sendMessage" ? { message_id: nextMessage++ } : true;
      return json({ ok: true, result });
    }
    return real(input, init);
  };
  return { notion, telegram, restore: () => { globalThis.fetch = real; } };
}

export const fakeFiling = (overrides = {}) => async ({ item, page, file }) => ({
  kind: file ? "receipt" : page ? "read" : "note",
  title: page?.title ?? (file ? "Pret A Manger" : (item.input.text || "Note").slice(0, 40)),
  summary: "A test summary.",
  why: item.input.text?.includes("for Sam") ? "Gift idea for Sam" : null,
  tags: ["Testing", "testing"],
  due: null,
  receipt: file ? { merchant: "Pret", total: 4.5, currency: "GBP", date: "2026-12-12", category: "food" } : null,
  place: null, event: null, product: null, keyText: null,
  ...overrides,
});

export const fakeLink = async (url) => ({ url, title: `Page at ${new URL(url).hostname}`, description: "desc", siteName: "Site", text: "body" });
