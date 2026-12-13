import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeServices, fakeFiling, fakeLink, PARENT } from "./helpers.mjs";
import { config, webhookSecret } from "../config.mjs";
import { resetNotionForTests, STATUS, DATABASE_TITLE } from "../notion.mjs";
import { setFilingDepsForTests, splitShare, fileLeftovers } from "../filing.mjs";
import { parseHtml, extractUrls, decodeEntities } from "../link.mjs";
import { buildContent } from "../ai.mjs";
import { filedMessage, entryButtons, entryFromMessage } from "../format.mjs";
import telegram from "../../functions/butler-telegram.mjs";
import setup from "../../functions/butler-setup.mjs";

let fakes;
const pending = [];
const context = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
let updateId = 1;

before(() => {
  fakes = fakeServices();
  setFilingDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink });
});
after(() => fakes.restore());
beforeEach(() => { fakes.telegram.length = 0; });

const hook = (update, secret = webhookSecret()) => telegram(new Request("https://example.test/api/butler/telegram", {
  method: "POST", headers: { "x-telegram-bot-api-secret-token": secret },
  body: JSON.stringify({ update_id: updateId++, ...update }),
}), context);
const msg = (fields, from = 42) => ({ message: { message_id: updateId * 10, chat: { id: from }, from: { id: from }, ...fields } });
const sent = (method) => fakes.telegram.filter((c) => c.method === method);
const pages = () => [...fakes.notion.pages.values()].filter((p) => !p.in_trash);
const prop = (p, name) => {
  const v = p.properties[name];
  return v?.title?.[0]?.text.content ?? v?.rich_text?.[0]?.text.content ?? v?.select?.name ?? v?.url ?? v?.number ?? v?.date?.start ?? v?.multi_select?.map((x) => x.name);
};

// ---------- pieces ----------

test("a list of links becomes one entry per link; a link with a sentence stays whole", () => {
  assert.equal(splitShare("https://a.com/1\nhttps://b.com/2\nhttps://c.com/3").length, 3);
  assert.equal(splitShare("Look at this for Sam https://shop.com/x and also https://shop.com/y because it would make a lovely present for the party").length, 1);
  assert.equal(splitShare("just a note")[0].url, null);
  assert.deepEqual(extractUrls("see (https://x.com/a)."), ["https://x.com/a"]);
});

test("NOTION_PAGE_ID accepts a pasted link", () => {
  assert.equal(config.notionPageId, PARENT);
});

test("parseHtml reads meta, canonical, JSON-LD and the main text", () => {
  const html = `<html><head><title>Fallback</title>
    <meta content="The &amp; Real Title" property="og:title"><meta name='description' content='A page about things'>
    <link rel="canonical" href="/canon"><script type="application/ld+json">{"@type":"Recipe","name":"Soup"}</script>
    <script>var junk = 1;</script></head><body><nav>Menu</nav><p>Hello&nbsp;world</p></body></html>`;
  const p = parseHtml(html, "https://site.com/page?utm=1");
  assert.equal(p.title, "The & Real Title");
  assert.equal(p.url, "https://site.com/canon");
  assert.match(p.jsonLd, /Recipe/);
  assert.match(p.text, /Hello world/);
  assert.doesNotMatch(p.text, /junk|Menu/);
  assert.equal(decodeEntities("&#8217;&#x2014;"), "’—");
});

test("Claude is given the image, the owner's words and the page", () => {
  const content = buildContent({
    item: { source: "telegram", input: { text: "for Sam" }, notes: [] },
    page: { url: "https://x.com", title: "Jumper", text: "Lovely jumper" },
    file: { bytes: new Uint8Array([1]), mime: "image/png" },
    today: { iso: "2026-12-12", weekday: "Saturday" },
  });
  assert.equal(content[0].type, "image");
  for (const s of ["Saturday 2026-12-12", "for Sam", "Jumper", "Lovely jumper"]) assert.ok(content.at(-1).text.includes(s), s);
});

test("the filed message escapes HTML, and its buttons carry the Notion page", () => {
  const msg = filedMessage({ kind: "receipt", title: "<Pret>", summary: "Lunch", tags: ["food"], receipt: { total: 4.5, currency: "GBP", merchant: "Pret" } });
  assert.match(msg, /&lt;Pret&gt;/);
  assert.match(msg, /£4\.50 at Pret/);
  const entry = { id: "0123abcd-0123-abcd-0123-abcdef012345", url: "https://www.notion.so/x" };
  const back = entryFromMessage({ reply_markup: entryButtons(entry) });
  assert.equal(back.id, "0123abcd0123abcd0123abcdef012345");
  assert.equal(back.url, entry.url);
});

// ---------- the whole flow ----------

test("set-up needs the secret, creates the database and connects Telegram", async () => {
  resetNotionForTests();
  assert.equal((await setup(new Request("https://example.test/api/butler/setup?key=wrong"))).status, 401);
  const res = await setup(new Request(`https://example.test/api/butler/setup?key=${process.env.BUTLER_SECRET}`));
  const html = await res.text();
  assert.match(html, /Your butler is ready/);
  assert.equal(fakes.notion.databases.size, 1);
  const hookCall = sent("setWebhook")[0];
  assert.equal(hookCall.body.url, "https://example.test/api/butler/telegram");
  assert.equal(hookCall.body.secret_token, webhookSecret());
  // Running it again reuses the same database.
  resetNotionForTests();
  await setup(new Request(`https://example.test/api/butler/setup?key=${process.env.BUTLER_SECRET}`));
  assert.equal(fakes.notion.databases.size, 1);
});

test("a deleted property is put back", async () => {
  const [ds] = fakes.notion.dataSources.values();
  delete ds.properties.Why;
  resetNotionForTests();
  await setup(new Request(`https://example.test/api/butler/setup?key=${process.env.BUTLER_SECRET}`));
  assert.ok(ds.properties.Why);
});

test("rejects webhook calls without Telegram's secret", async () => {
  assert.equal((await hook(msg({ text: "hi" }), "wrong")).status, 401);
});

test("a shared link is saved to Notion, filed, and the reply shows the result", async () => {
  await hook(msg({ text: "for Sam https://news.example/story" }));
  assert.equal(sent("sendMessage")[0].body.text, "Got it. Filing…");
  await settle();
  const p = pages().find((x) => prop(x, "Link") === "https://news.example/story");
  assert.equal(prop(p, "Name"), "Page at news.example");
  assert.equal(prop(p, "Status"), STATUS.inbox);
  assert.equal(prop(p, "Category"), "Read later");
  assert.equal(prop(p, "Why"), "Gift idea for Sam");
  assert.deepEqual(prop(p, "Tags"), ["testing"]);
  assert.equal(fakes.notion.blocks.get(p.id)[0].quote.rich_text[0].text.content, "for Sam https://news.example/story");
  const edit = sent("editMessageText").at(-1);
  assert.match(edit.body.text, /Filed under <b>Read later<\/b>/);
  assert.equal(edit.body.reply_markup.inline_keyboard[1][0].url, p.url);
});

test("photos are uploaded to Notion and filed as receipts", async () => {
  await hook(msg({ photo: [{ file_id: "small", file_size: 10 }, { file_id: "big", file_size: 100 }], caption: "lunch" }));
  await settle();
  assert.equal(sent("getFile")[0].body.file_id, "big");
  const p = pages().find((x) => prop(x, "Category") === "Receipts");
  assert.equal(prop(p, "Amount"), 4.5);
  assert.equal(prop(p, "Currency"), "GBP");
  const image = fakes.notion.blocks.get(p.id).find((b) => b.type === "image");
  assert.equal(fakes.notion.uploads.get(image.image.file_upload.id).status, "uploaded");
  assert.match(sent("editMessageText").at(-1).body.text, /£4\.50 at Pret/);
});

test("a file Notion won't take is still saved and filed", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => (String(input).includes("/file_uploads") && (init?.method ?? "GET") === "POST" && !String(input).includes("/send"))
    ? Response.json({ object: "error", status: 400, code: "validation_error", message: "File too large" }, { status: 400 })
    : realFetch(input, init);
  resetNotionForTests(); // the Notion client keeps the fetch it was created with
  try {
    await hook(msg({ document: { file_id: "pdf", file_name: "manual.pdf", mime_type: "application/pdf", file_size: 9_000_000 } }));
    await settle();
  } finally { globalThis.fetch = realFetch; resetNotionForTests(); }
  const p = pages().at(-1);
  assert.equal(prop(p, "Status"), STATUS.inbox);
  assert.match(fakes.notion.blocks.get(p.id)[0].callout.rich_text[0].text.content, /couldn’t be stored in Notion \(File too large\)/);
});

test("a list of links becomes separate entries with one reply", async () => {
  const before = pages().length;
  await hook(msg({ text: "https://a.example/1\nhttps://b.example/2\nhttps://c.example/3\nhttps://d.example/4" }));
  await settle();
  assert.equal(pages().length, before + 4);
  assert.match(sent("editMessageText")[0].body.text, /Saved 4 links/);
  assert.equal(sent("editMessageText").length, 1);
  assert.ok(pages().slice(-4).every((p) => prop(p, "Status") === STATUS.inbox));
});

test("replying to a filed message adds a note", async () => {
  await hook(msg({ text: "https://shop.example/lamp" }));
  await settle();
  const filed = sent("editMessageText").at(-1).body;
  await hook(msg({ text: "size M", reply_to_message: { message_id: 1, reply_markup: filed.reply_markup } }));
  const p = pages().find((x) => prop(x, "Link") === "https://shop.example/lamp");
  assert.equal(fakes.notion.blocks.get(p.id).at(-1).paragraph.rich_text[0].text.content, "Note: size M");
  assert.equal(prop(p, "Why"), "size M");
});

test("buttons mark done, reopen and delete", async () => {
  const p = pages().find((x) => prop(x, "Link") === "https://shop.example/lamp");
  const markup = entryButtons({ id: p.id, url: p.url });
  const press = (data) => hook({ callback_query: { id: "q", from: { id: 42 }, data, message: { message_id: 5, chat: { id: 42 }, reply_markup: markup } } });
  await press(`d:${p.id}`);
  assert.equal(prop(p, "Status"), STATUS.done);
  await press(`o:${p.id}`);
  assert.equal(prop(p, "Status"), STATUS.inbox);
  await press(`x:${p.id}`);
  assert.ok(fakes.notion.pages.get(p.id).in_trash);
});

test("strangers are turned away and nothing is saved", async () => {
  const before = pages().length;
  await hook(msg({ text: "https://spam.example" }, 7));
  await settle();
  assert.equal(pages().length, before);
  assert.match(sent("sendMessage")[0].body.text, /private butler/);
});

test("when Claude fails, the entry stays in Notion marked as couldn't file", async () => {
  setFilingDepsForTests({ fileItem: async () => { throw new Error("boom"); } });
  await hook(msg({ text: "remember the boom" }));
  await settle();
  setFilingDepsForTests({ fileItem: fakeFiling() });
  const p = pages().find((x) => prop(x, "Name") === "remember the boom");
  assert.equal(prop(p, "Status"), STATUS.failed);
  assert.match(sent("editMessageText").at(-1).body.text, /couldn’t file it: boom/);
});

test("the sweep files entries that were saved but never filed, including photos", async () => {
  const p = pages()[0];
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const stuck = { id: "f".repeat(32), url: "https://www.notion.so/stuck", created_time: old, properties: { Name: { title: [{ text: { content: "Photo" } }] }, Status: { select: { name: STATUS.filing } } } };
  fakes.notion.pages.set(stuck.id, stuck);
  fakes.notion.blocks.set(stuck.id, [{ type: "image", image: { type: "file", file: { url: "https://files.example/abc.jpg?sig=1" } } }]);
  const tooOld = { ...structuredClone(stuck), id: "e".repeat(32), created_time: new Date(Date.now() - 2 * 864e5).toISOString() };
  fakes.notion.pages.set(tooOld.id, tooOld);
  fakes.notion.blocks.set(tooOld.id, []);
  assert.equal(await fileLeftovers(), 1);
  assert.equal(prop(stuck, "Status"), STATUS.inbox);
  assert.equal(prop(stuck, "Category"), "Receipts");
  assert.equal(prop(tooOld, "Status"), STATUS.failed);
  assert.ok(p);
});

test("an unknown sender before set-up is told their Telegram ID", async () => {
  const saved = process.env.TELEGRAM_OWNER_ID;
  delete process.env.TELEGRAM_OWNER_ID;
  await hook(msg({ text: "hello" }, 555));
  process.env.TELEGRAM_OWNER_ID = saved;
  assert.match(sent("sendMessage")[0].body.text, /Your Telegram ID is <code>555<\/code>/);
});
