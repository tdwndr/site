import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStore, fakeTelegram, fakeFiling, fakeLink } from "./helpers.mjs";
import { capture, splitShare } from "../ingest.mjs";
import { getItem, listEntries, updateItem, deleteItem, getFile, reconcileIndex, store } from "../store.mjs";
import { processItem, work, pendingIds } from "../worker.mjs";
import { parseHtml, extractUrls, decodeEntities } from "../link.mjs";
import { search } from "../search.mjs";
import { weeklyMessage, dailyMessage } from "../digest.mjs";
import { buildContent } from "../ai.mjs";
import { filedMessage } from "../format.mjs";
import { checkPassword, sessionCookie, authorised } from "../auth.mjs";
import { keys } from "../config.mjs";

let stop;
before(async () => { stop = await startStore(); });
after(async () => { await stop(); });

const deps = { fileItem: fakeFiling(), fetchLink: fakeLink, notify: async () => {} };

test("a list of links becomes one item per link; a link with a sentence stays whole", () => {
  const tabs = "https://a.com/1\nhttps://b.com/2\nhttps://c.com/3";
  assert.equal(splitShare({ text: tabs }).length, 3);
  assert.ok(splitShare({ text: tabs }).every((p) => p.batch));
  const one = splitShare({ text: "Look at this for Sam https://shop.com/x and also https://shop.com/y because it would make a lovely present for the birthday party next month" });
  assert.equal(one.length, 1);
  assert.equal(splitShare({ text: "just a note" })[0].url, null);
});

test("extractUrls trims trailing punctuation", () => {
  assert.deepEqual(extractUrls("see (https://x.com/a)."), ["https://x.com/a"]);
});

test("capture, file and list an item", async () => {
  const [item] = await capture({ source: "test", text: "for Sam https://shop.example/thing" });
  assert.equal(item.status, "pending");
  assert.equal(item.input.url, "https://shop.example/thing");
  const filed = await processItem(item.id, deps);
  assert.equal(filed.status, "ready");
  assert.equal(filed.kind, "read");
  assert.equal(filed.why, "Gift idea for Sam");
  assert.deepEqual(filed.tags, ["testing"]);
  assert.equal(filed.link.title, "Page at shop.example");
  const entries = await listEntries();
  const e = entries.find((x) => x.id === item.id);
  assert.equal(e.status, "ready");
  assert.equal(e.host, "shop.example");
  // Processing again does nothing.
  assert.equal(await processItem(item.id, deps), null);
});

test("photos are stored and passed to the filer", async () => {
  let sawFile = null;
  const [item] = await capture({ source: "test", file: { bytes: new Uint8Array([1, 2, 3]), mime: "image/jpeg", name: "r.jpg" } });
  await processItem(item.id, { ...deps, fileItem: async (a) => { sawFile = a.file; return fakeFiling()(a); } });
  assert.equal(sawFile.mime, "image/jpeg");
  assert.equal(sawFile.bytes.length, 3);
  const saved = await getItem(item.id);
  assert.equal(saved.kind, "receipt");
  assert.equal(saved.receipt.total, 4.5);
  assert.equal((await getFile(item.id)).meta.mime, "image/jpeg");
});

test("a failing filer retries, then marks the item failed", async () => {
  const [item] = await capture({ source: "test", text: "will fail" });
  const bad = { ...deps, fileItem: async () => { throw new Error("boom"); } };
  for (let i = 0; i < 3; i++) await processItem(item.id, bad);
  const saved = await getItem(item.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.kind, "note");
  assert.equal(saved.error, "boom");
});

test("the worker drains the queue and concurrent saves all land in the index", async () => {
  const items = (await Promise.all(Array.from({ length: 12 }, (_, i) => capture({ source: "test", text: `note ${i}` })))).flat();
  const ids = new Set((await listEntries()).map((e) => e.id));
  for (const it of items) assert.ok(ids.has(it.id), "every concurrent save is in the index");
  const { remaining } = await work({ deps });
  assert.equal(remaining, 0);
  assert.equal((await pendingIds()).length, 0);
  assert.deepEqual(await reconcileIndex(), { added: 0, removed: 0, refreshed: 0 });
});

test("moving an item keeps its kind when it is re-filed", async () => {
  const [item] = await capture({ source: "test", text: "a thought" });
  await processItem(item.id, deps);
  await updateItem(item.id, (it) => { it.kind = "idea"; it.kindLocked = true; it.status = "pending"; it.attempts = 0; });
  const again = await processItem(item.id, deps);
  assert.equal(again.kind, "idea");
});

test("the repair step restores a lost index entry and drops a stale one", async () => {
  const [item] = await capture({ source: "test", text: "repair me" });
  const month = `${item.id.slice(0, 4)}-${item.id.slice(4, 6)}`;
  const list = await store().get(`index/${month}`, { type: "json" });
  await store().setJSON(`index/${month}`, [...list.filter((e) => e.id !== item.id), { ...list[0], id: "20000101000000-000000" }]);
  const r = await reconcileIndex();
  assert.ok(r.added >= 1);
  const ids = (await listEntries()).map((e) => e.id);
  assert.ok(ids.includes(item.id));
  assert.ok(!ids.includes("20000101000000-000000"));
});

test("delete removes the item, its file and its index entry", async () => {
  const [item] = await capture({ source: "test", file: { bytes: new Uint8Array([9]), mime: "application/pdf", name: "x.pdf" } });
  assert.ok(await deleteItem(item.id));
  assert.equal(await getItem(item.id), null);
  assert.equal(await getFile(item.id), null);
  assert.ok(!(await listEntries()).some((e) => e.id === item.id));
});

test("parseHtml reads meta, canonical, JSON-LD and the main text", () => {
  const html = `<html><head><title>Fallback</title>
    <meta content="The &amp; Real Title" property="og:title">
    <meta name='description' content='A page about things'>
    <link rel="canonical" href="/canon">
    <script type="application/ld+json">{"@type":"Recipe","name":"Soup"}</script>
    <script>var junk = 1;</script></head>
    <body><nav>Menu</nav><p>Hello&nbsp;world</p></body></html>`;
  const p = parseHtml(html, "https://site.com/page?utm=1");
  assert.equal(p.title, "The & Real Title");
  assert.equal(p.description, "A page about things");
  assert.equal(p.url, "https://site.com/canon");
  assert.match(p.jsonLd, /Recipe/);
  assert.match(p.text, /Hello world/);
  assert.doesNotMatch(p.text, /junk|Menu/);
  assert.equal(decodeEntities("&#8217;&#x2014;"), "’—");
});

test("search ranks title matches first and needs every word", () => {
  const entries = [
    { id: "2", title: "Ramen place", summary: "", tags: ["soho"], kind: "place" },
    { id: "1", title: "Something", summary: "mentions ramen", tags: [], kind: "read" },
    { id: "3", title: "Pizza", summary: "", tags: [], kind: "place" },
  ];
  assert.deepEqual(search(entries, "ramen").map((e) => e.id), ["2", "1"]);
  assert.deepEqual(search(entries, "ramen soho").map((e) => e.id), ["2"]);
});

test("round-ups mention what's due, the reading pile and receipts", () => {
  const now = new Date("2026-12-13T09:00:00Z");
  const entries = [
    { id: "20261212000000-aaaaaa", createdAt: "2026-12-12T00:00:00Z", status: "ready", state: "open", kind: "read", title: "Long essay", url: "https://x.com" },
    { id: "20261211000000-bbbbbb", createdAt: "2026-12-11T00:00:00Z", status: "ready", state: "open", kind: "todo", title: "Call the dentist", due: "2026-12-13" },
    { id: "20261210000000-cccccc", createdAt: "2026-12-10T00:00:00Z", status: "ready", state: "open", kind: "receipt", title: "Pret", amount: 4.5, currency: "GBP" },
  ];
  const week = weeklyMessage(entries, now);
  assert.match(week, /You saved 3 things this week/);
  assert.match(week, /Long essay/);
  assert.match(week, /£4\.50/);
  assert.match(dailyMessage(entries, now), /Call the dentist/);
  assert.equal(dailyMessage(entries.slice(0, 1), now), null);
});

test("buildContent includes the image, the owner's words and the page", () => {
  const content = buildContent({
    item: { source: "telegram", input: { text: "for Sam" }, notes: [{ text: "size M" }] },
    page: { url: "https://x.com", title: "Jumper", text: "Lovely jumper" },
    file: { bytes: new Uint8Array([1]), mime: "image/png" },
    today: { iso: "2026-12-12", weekday: "Saturday" },
  });
  assert.equal(content[0].type, "image");
  const text = content.at(-1).text;
  for (const s of ["Saturday 2026-12-12", "for Sam", "size M", "Jumper", "Lovely jumper"]) assert.ok(text.includes(s), s);
});

test("filed message escapes HTML and shows the useful facts", () => {
  const msg = filedMessage({ id: "x", kind: "receipt", title: "<Pret>", summary: "Lunch", tags: ["food"], receipt: { total: 4.5, currency: "GBP", merchant: "Pret" } });
  assert.match(msg, /&lt;Pret&gt;/);
  assert.match(msg, /£4\.50 at Pret/);
  assert.match(msg, /#food/);
});

test("sign-in cookie and capture token", () => {
  assert.ok(checkPassword("open sesame"));
  assert.ok(!checkPassword("open sesam"));
  assert.ok(!checkPassword(undefined));
  const cookie = sessionCookie().split(";")[0];
  assert.ok(authorised(new Request("https://x/", { headers: { cookie } })));
  assert.ok(!authorised(new Request("https://x/", { headers: { cookie: cookie.slice(0, -2) + "xx" } })));
  const bearer = new Request("https://x/", { headers: { authorization: `Bearer ${keys.capture}` } });
  assert.ok(!authorised(bearer));
  assert.ok(authorised(bearer, { allowToken: true }));
});
