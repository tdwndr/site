import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeServices, fakeFiling, fakeLink, filingCalls, PARENT } from "./helpers.mjs";
import { config, webhookSecret } from "../src/config.mjs";
import { resetNotionForTests, STATUS, ITEMS, COLLECTIONS } from "../src/notion.mjs";
import { setFilingDepsForTests, splitShare, fileLeftovers } from "../src/filing.mjs";
import { parseHtml, extractUrls, decodeEntities, coordsFromUrl, cleanUrl } from "../src/link.mjs";
import { buildContent } from "../src/ai.mjs";
import { filedMessage, entryButtons, entryFromMessage } from "../src/format.mjs";
import telegram from "../../../netlify/functions/capture-telegram.mjs";
import setup from "../../../netlify/functions/capture-setup.mjs";

let fakes;
const pending = [];
const context = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
let updateId = 1;

before(() => {
  fakes = fakeServices();
  setFilingDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink });
});
const runSetup = () => setup(new Request(`https://example.test/tools/capture/setup?key=${process.env.CAPTURE_SECRET}`));
after(() => fakes.restore());
beforeEach(() => { fakes.telegram.length = 0; });

const hook = (update, secret = webhookSecret()) => telegram(new Request("https://example.test/tools/capture/telegram", {
  method: "POST", headers: { "x-telegram-bot-api-secret-token": secret },
  body: JSON.stringify({ update_id: updateId++, ...update }),
}), context);
const msg = (fields, from = 42) => ({ message: { message_id: updateId * 10, date: Math.floor(Date.now() / 1000), chat: { id: from }, from: { id: from }, ...fields } });
const sent = (method) => fakes.telegram.filter((c) => c.method === method);
const live = () => [...fakes.notion.pages.values()].filter((p) => !p.in_trash);
const dsByTitle = (title) => [...fakes.notion.dataSources.values()].find((d) => d.title === title);
const pages = () => live().filter((p) => p.parent.data_source_id === dsByTitle(ITEMS).id);
const collections = () => live().filter((p) => p.parent.data_source_id === dsByTitle(COLLECTIONS).id);
const prop = (p, name) => {
  const v = p.properties[name];
  return v?.title?.[0]?.text.content ?? v?.rich_text?.[0]?.text.content ?? v?.select?.name ?? v?.url ?? v?.number ?? v?.date?.start ?? v?.multi_select?.map((x) => x.name) ?? v?.relation?.map((r) => r.id) ?? v?.place;
};

// ---------- pieces ----------

test("a list of links becomes one entry per link; a link with a sentence stays whole", () => {
  assert.equal(splitShare("https://a.com/1\nhttps://b.com/2\nhttps://c.com/3").length, 3);
  assert.equal(splitShare("Look at this for Sam https://shop.com/x and also https://shop.com/y because it would make a lovely present for the party").length, 1);
  assert.equal(splitShare("just a note")[0].url, null);
  assert.deepEqual(extractUrls("see (https://x.com/a)."), ["https://x.com/a"]);
});

test("a share of several pages with their titles becomes one item per page, without tracking codes", () => {
  const share = "Black Friday – errornogo\n\nAlpha Running Backpack | Black Commuter Backpack\nhttps://errornogo.com/collections/black-friday?tw_source=ig&utm_source=facebook&fbclid=AbC&seg=seg1\nhttps://stoltrunning.com/product/alpha/?fbclid=XyZ&utm_medium=paid";
  assert.deepEqual(splitShare(share), [
    { text: "Black Friday – errornogo", url: "https://errornogo.com/collections/black-friday?seg=seg1" },
    { text: "Alpha Running Backpack | Black Commuter Backpack", url: "https://stoltrunning.com/product/alpha/" },
  ]);
  assert.equal(cleanUrl("https://youtu.be/abc?si=123&t=30"), "https://youtu.be/abc?t=30");
  assert.equal(cleanUrl("https://shop.example/p?colour=red"), "https://shop.example/p?colour=red");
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

test("set-up needs the secret, creates both databases with their views, and connects Telegram", async () => {
  resetNotionForTests();
  assert.equal((await setup(new Request("https://example.test/tools/capture/setup?key=wrong"))).status, 401);
  const html = await (await runSetup()).text();
  assert.match(html, /<h1>Ready<\/h1>/);
  assert.equal(fakes.notion.databases.size, 2);
  const items = dsByTitle(ITEMS), cols = dsByTitle(COLLECTIONS);
  for (const name of ["Sent", "Message", "From", "Session", "Area", "Collection", "Place"]) assert.ok(items.properties[name], name);
  assert.equal(items.properties.Collection.relation.data_source_id, cols.id);
  assert.ok(cols.properties.Items, "the relation is two-way");
  assert.equal(cols.properties["Item count"].rollup.function, "count");
  assert.equal(cols.properties["Last added"].rollup.rollup_property_name, "Sent");
  const views = [...fakes.notion.views.values()];
  const names = (ds) => views.filter((v) => v.data_source_id === ds && !v.create_database).map((v) => v.name).sort();
  assert.deepEqual(names(items.id), ["By area", "Coming up", "Gallery", "Places", "Receipts", "To read"]);
  assert.deepEqual(names(cols.id), ["Gallery"]);
  assert.equal(views.find((v) => v.name === "By area").configuration.group_by.property_id, items.properties.Area.id);
  assert.equal(views.find((v) => v.name === "Places").configuration.map_by, items.properties.Place.id);
  const home = fakes.notion.blocks.get(PARENT);
  assert.ok(home.some((b) => b.type === "heading_2" && b.heading_2.rich_text[0].text.content === "Overview"));
  assert.deepEqual(views.filter((v) => v.create_database?.parent.page_id === PARENT).map((v) => v.name), ["New this week", "Collections", "Coming up"]);
  const hookCall = sent("setWebhook")[0];
  assert.equal(hookCall.body.url, "https://example.test/tools/capture/telegram");
  assert.equal(hookCall.body.secret_token, webhookSecret());
  // Running it again reuses everything.
  const before = fakes.notion.views.size;
  resetNotionForTests();
  await runSetup();
  assert.equal(fakes.notion.databases.size, 2);
  assert.equal(fakes.notion.views.size, before);
});

test("a deleted property is put back", async () => {
  const items = dsByTitle(ITEMS);
  delete items.properties.Why;
  delete items.properties.Collection;
  resetNotionForTests();
  await runSetup();
  assert.ok(items.properties.Why);
  assert.equal(items.properties.Collection.relation.data_source_id, dsByTitle(COLLECTIONS).id);
});

test("if Notion refuses views or the map property, set-up still finishes and says so", async () => {
  fakes.notion.failViews = true;
  const items = dsByTitle(ITEMS);
  const views = [...fakes.notion.views.entries()];
  fakes.notion.views.clear();
  try {
    resetNotionForTests();
    const html = await (await runSetup()).text();
    assert.match(html, /<h1>Ready<\/h1>/);
    assert.match(html, /Views aren’t available|Views aren't available/);
    assert.match(html, /Capture still works/);
  } finally {
    fakes.notion.failViews = false;
    for (const [k, v] of views) fakes.notion.views.set(k, v);
    resetNotionForTests();
  }
  assert.ok(items.properties.Place);
});

test("rejects webhook calls without Telegram's secret", async () => {
  assert.equal((await hook(msg({ text: "hi" }), "wrong")).status, 401);
});

test("a shared link is saved to Notion, filed, and the reply shows the result", async () => {
  await hook(msg({ text: "for Sam https://news.example/story" }));
  assert.equal(sent("sendMessage")[0].body.text, "Saved. Filing…");
  await settle();
  const p = pages().find((x) => prop(x, "Link") === "https://news.example/story");
  assert.equal(prop(p, "Name"), "Page at news.example");
  assert.equal(prop(p, "Status"), STATUS.inbox);
  assert.equal(prop(p, "Category"), "Read later");
  assert.equal(prop(p, "Why"), "Gift idea for Sam");
  assert.deepEqual(prop(p, "Tags"), ["testing"]);
  assert.equal(fakes.notion.blocks.get(p.id)[0].quote.rich_text[0].text.content, "for Sam https://news.example/story");
  assert.equal(prop(p, "Message"), "for Sam https://news.example/story");
  assert.equal(prop(p, "Area"), "Personal");
  assert.match(prop(p, "Sent"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(p.properties.Sent.date.time_zone, "Europe/London");
  assert.match(prop(p, "Session"), /^\w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2}$/);
  assert.deepEqual(p.cover, { type: "external", external: { url: "https://img.example/news.example.jpg" } });
  const edit = sent("editMessageText").at(-1);
  assert.match(edit.body.text, /Filed under <b>Read later<\/b> · Personal/);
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
  assert.equal(p.cover.type, "file_upload");
  assert.notEqual(p.cover.file_upload.id, image.image.file_upload.id, "the cover is its own upload");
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
  assert.match(sent("sendMessage")[0].body.text, /This bot is private/);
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

test("messages sent minutes apart share a session, are linked, and inform the filing", async () => {
  const t = Math.floor(Date.now() / 1000) + 3600; // an hour on, so it's a fresh session
  await hook(msg({ text: "https://first.example/a", date: t }));
  await settle();
  filingCalls.length = 0;
  await hook(msg({ text: "https://second.example/b", date: t + 300 }));
  await settle();
  const first = pages().find((x) => prop(x, "Link") === "https://first.example/a");
  const second = pages().find((x) => prop(x, "Link") === "https://second.example/b");
  assert.equal(prop(first, "Session"), prop(second, "Session"));
  assert.deepEqual(filingCalls[0].context.session.map((s) => s.title), ["Page at first.example"]);
  const mentions = (id) => fakes.notion.blocks.get(id).filter((b) => b.paragraph?.rich_text[0]?.text?.content === "Sent with ").map((b) => b.paragraph.rich_text.filter((r) => r.mention).map((r) => r.mention.page.id));
  assert.deepEqual(mentions(second.id), [[first.id]]);
  assert.deepEqual(mentions(first.id), [[second.id]]);

  // Twenty minutes later is a new session.
  await hook(msg({ text: "https://third.example/c", date: t + 1500 }));
  await settle();
  const third = pages().find((x) => prop(x, "Link") === "https://third.example/c");
  assert.notEqual(prop(third, "Session"), prop(first, "Session"));
});

test("forwarded messages say who from and when", async () => {
  await hook(msg({ text: "worth a look", forward_origin: { type: "user", sender_user: { first_name: "Ana", last_name: "Silva" }, date: Date.UTC(2026, 11, 2, 12) / 1000 } }));
  await settle();
  const p = pages().find((x) => prop(x, "Message") === "worth a look");
  assert.equal(prop(p, "From"), "Ana Silva, 2 Dec 2026");
});

test("a lasting theme becomes a collection, gathers related items, and gets a cover and gallery", async () => {
  // Something about Lisbon that arrives before there's a collection for it.
  setFilingDepsForTests({ fileItem: fakeFiling({ collection: { choice: "none", id: null, name: null, summary: null } }) });
  await hook(msg({ text: "Lisbon tram museum" }));
  await settle();
  setFilingDepsForTests({ fileItem: fakeFiling() });
  const earlier = pages().find((x) => prop(x, "Name") === "Lisbon tram museum");
  assert.equal(earlier.properties.Collection, undefined);

  await hook(msg({ text: "for the Lisbon trip https://hotel.example/lisbon" }));
  await settle();
  const [c] = collections();
  assert.equal(prop(c, "Name"), "Lisbon trip");
  assert.equal(prop(c, "Area"), "Personal");
  assert.equal(prop(c, "Status"), "Active");
  const hotel = pages().find((x) => prop(x, "Link") === "https://hotel.example/lisbon");
  assert.deepEqual(prop(hotel, "Collection"), [c.id]);
  assert.deepEqual(prop(earlier, "Collection"), [c.id], "the earlier item moved in");
  assert.deepEqual(c.cover, { type: "external", external: { url: "https://img.example/hotel.example.jpg" } });
  const gallery = [...fakes.notion.views.values()].find((v) => v.create_database?.parent.page_id === c.id);
  assert.deepEqual(gallery.filter, { property: "Collection", relation: { contains: c.id } });
  assert.match(sent("editMessageText").at(-1).body.text, /Lisbon trip<\/a> \(new collection\)/);

  // The next Lisbon item joins it; the summary is kept up to date.
  await hook(msg({ text: "Lisbon restaurant list" }));
  await settle();
  assert.equal(collections().length, 1);
  const third = pages().find((x) => prop(x, "Name") === "Lisbon restaurant list");
  assert.deepEqual(prop(third, "Collection"), [c.id]);
  assert.equal(prop(c, "Summary"), "Plans for Lisbon.");
  assert.equal(filingCalls.at(-1).context.collections.find((x) => x.name === "Lisbon trip").count, 2, "Claude sees how big each collection is");
});

test("two items filed at once can't create the same collection twice", async () => {
  const before = collections().length;
  setFilingDepsForTests({ fileItem: fakeFiling({ collection: { choice: "new", id: null, name: "Kitchen renovation", summary: "Ideas." } }) });
  await hook(msg({ text: "https://tiles.example/1\nhttps://taps.example/2\nhttps://lights.example/3" }));
  await settle();
  setFilingDepsForTests({ fileItem: fakeFiling() });
  const kitchen = collections().filter((x) => prop(x, "Name") === "Kitchen renovation");
  assert.equal(collections().length, before + 1);
  assert.equal(kitchen.length, 1);
  assert.equal(pages().filter((p) => (prop(p, "Collection") ?? [])[0] === kitchen[0].id).length, 3);
});

test("places go on the map only with real coordinates", async () => {
  await hook(msg({ venue: { title: "Dishoom", address: "7 Boundary St", location: { latitude: 51.5246, longitude: -0.0769 } } }));
  await hook(msg({ text: "https://www.google.com/maps/place/Barrafina/@51.5126,-0.1318,17z" }));
  await hook(msg({ text: "Barrafina in Soho" }));
  await settle();
  const venue = pages().find((x) => (prop(x, "Message") ?? "").includes("Dishoom"));
  assert.deepEqual(prop(venue, "Place"), { name: "Dishoom", address: "7 Boundary St", lat: 51.5246, lon: -0.0769 });
  const maps = pages().find((x) => (prop(x, "Link") ?? "").includes("google.com/maps"));
  assert.equal(prop(maps, "Place").lat, 51.5126);
  const words = pages().find((x) => prop(x, "Message") === "Barrafina in Soho");
  assert.equal(words.properties.Place, undefined);
  assert.deepEqual(coordsFromUrl("https://maps.apple.com/?ll=51.5,-0.12&q=Cafe"), { lat: 51.5, lon: -0.12 });
  assert.equal(coordsFromUrl("https://example.com/@51.5,-0.1"), null);
});

test("work items are labelled as work", async () => {
  await hook(msg({ text: "work: slides for the client review" }));
  await settle();
  const p = pages().find((x) => prop(x, "Message") === "work: slides for the client review");
  assert.equal(prop(p, "Area"), "Work");
  assert.match(sent("editMessageText").at(-1).body.text, / · Work/);
});

test("the sweep files entries that were saved but never filed, including photos", async () => {
  const p = pages()[0];
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const stuck = { id: "f".repeat(32), url: "https://www.notion.so/stuck", created_time: old, seq: 9999, parent: { data_source_id: dsByTitle(ITEMS).id }, properties: { Name: { title: [{ text: { content: "Photo" } }] }, Status: { select: { name: STATUS.filing } } } };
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
