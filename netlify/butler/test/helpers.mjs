import { BlobsServer } from "@netlify/blobs/server";
import { getStore } from "@netlify/blobs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setStoreForTests } from "../store.mjs";

process.env.BUTLER_SECRET = "test-secret-that-is-long-enough-123";
process.env.BUTLER_PASSWORD = "open sesame";
process.env.TELEGRAM_BOT_TOKEN = "123:abc";
process.env.TELEGRAM_OWNER_ID = "42";
process.env.ANTHROPIC_API_KEY = "test";
process.env.URL = "https://example.test";

export async function startStore() {
  const dir = mkdtempSync(join(tmpdir(), "butler-"));
  const server = new BlobsServer({ directory: dir, token: "tok" });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  const real = getStore({ name: "butler", siteID: "site", token: "tok", edgeURL: url, uncachedEdgeURL: url, consistency: "strong" });
  setStoreForTests(atomic(real));
  return async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); };
}

// The local emulator checks an etag and writes in two steps, so it can lose races the
// real service rejects. Serialising conditional writes gives the same guarantee as production.
function atomic(store) {
  let chain = Promise.resolve();
  const locked = (fn) => (...args) => {
    const opts = args[2];
    if (!opts?.onlyIfMatch && !opts?.onlyIfNew) return fn(...args);
    const run = chain.then(() => fn(...args));
    chain = run.catch(() => {});
    return run;
  };
  return new Proxy(store, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      const bound = v.bind(target);
      return prop === "set" || prop === "setJSON" ? locked(bound) : bound;
    },
  });
}

// Records Telegram calls and answers them; passes anything else to the real fetch (the blobs server).
export function fakeTelegram() {
  const calls = [];
  const real = globalThis.fetch;
  let nextId = 1000;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://api.telegram.org/file/")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop();
      const body = init.body ? JSON.parse(init.body) : {};
      calls.push({ method, body });
      const result = method === "getFile" ? { file_path: "photos/x.jpg" }
        : method === "getMe" ? { username: "test_butler_bot" }
        : method === "sendMessage" ? { message_id: nextId++ } : true;
      return Response.json({ ok: true, result });
    }
    if (url.startsWith("https://example.test/")) { calls.push({ method: "kick", url }); return new Response("ok"); }
    return real(input, init);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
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
