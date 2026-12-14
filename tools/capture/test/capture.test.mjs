import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeServices, fakeFiling, fakeLink, filingCalls, PARENT } from "./helpers.mjs";
import { config, webhookSecret } from "../src/config.mjs";
import { resetNotionForTests, STATUS, ITEMS, COLLECTIONS } from "../src/notion.mjs";
import { setFilingDepsForTests, splitShare, fileLeftovers } from "../src/filing.mjs";
import { parseHtml, extractUrls, decodeEntities, coordsFromUrl, cleanUrl } from "../src/link.mjs";
import { buildContent } from "../src/ai.mjs";
import { entryFromMessage } from "../src/format.mjs";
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

// Replies from earlier versions carried buttons; they still lead back to the item.
const oldButtons = (id, url = "https://www.notion.so/x") => ({ inline_keyboard: [[{ text: "Mark done", callback_data: `d:${id}` }, { text: "Delete", callback_data: `x:${id}` }], [{ text: "Open in Notion", url }]] });

test("an earlier reply's buttons still say which item it was about", () => {
  const back = entryFromMessage({ reply_markup: oldButtons("0123abcd0123abcd0123abcdef012345") });
  assert.equal(back.id, "0123abcd0123abcd0123abcdef012345");
  assert.equal(back.url, "https://www.notion.so/x");
});

test("preview images are made absolute and https, with fallbacks", () => {
  const img = (head, url = "https://shop.example/p/1") => parseHtml(`<html><head>${head}</head><body></body></html>`, url).image;
  // Shopify gives an http address, with the https one separately.
  assert.equal(img(`<meta property="og:image" content="http://shop.example/cdn/a.jpg?v=1"><meta property="og:image:secure_url" content="https://shop.example/cdn/a.jpg?v=1">`), "https://shop.example/cdn/a.jpg?v=1");
  // Squarespace gives only http.
  assert.equal(img(`<meta property="og:image" content="http://static1.squarespace.com/static/x.jpg?format=1500w">`), "https://static1.squarespace.com/static/x.jpg?format=1500w");
  assert.equal(img(`<meta property="og:image" content="//cdn.example/b.png">`), "https://cdn.example/b.png");
  assert.equal(img(`<meta property="og:image" content="/images/c.png">`), "https://shop.example/images/c.png");
  assert.equal(img(`<meta name="twitter:image" content="https://cdn.example/d.png">`), "https://cdn.example/d.png");
  assert.equal(img(`<link rel="image_src" href="https://cdn.example/e.png">`), "https://cdn.example/e.png");
  assert.equal(img(`<script type="application/ld+json">{"@type":"Product","image":["https:\\/\\/cdn.example\\/f.jpg"]}</script>`), "https://cdn.example/f.jpg");
  assert.equal(img(`<script type="application/ld+json">{"@type":"Product","image":{"@type":"ImageObject","url":"https://cdn.example/g.jpg"}}</script>`), "https://cdn.example/g.jpg");
  assert.equal(img(`<meta property="og:image" content="data:image/png;base64,AAAA">`), null);
  assert.equal(img(""), null);
});

// ---------- the whole flow ----------

test("set-up needs the secret, creates both databases with their views, and connects Telegram", async () => {
  resetNotionForTests();
  assert.equal((await setup(new Request("https://example.test/tools/capture/setup?key=wrong"))).status, 401);
  const html = await (await runSetup()).text();
  assert.match(html, /<h1>Ready<\/h1>/);
  assert.equal(fakes.notion.databases.size, 4);
  const items = dsByTitle(ITEMS), cols = dsByTitle(COLLECTIONS);
  for (const name of ["Sent", "Message", "Comment", "From", "Source", "Session", "Why (guess)", "Telegram message", "Area", "Collection", "Place"]) assert.ok(items.properties[name], name);
  assert.equal(items.properties.Collection.relation.data_source_id, cols.id);
  assert.ok(cols.properties.Items, "the relation is two-way");
  assert.equal(cols.properties["Item count"].rollup.function, "count");
  assert.equal(cols.properties["Last added"].rollup.rollup_property_name, "Sent");
  const views = [...fakes.notion.views.values()];
  const names = (ds) => views.filter((v) => v.data_source_id === ds && !v.create_database).map((v) => v.name).sort();
  assert.deepEqual(names(items.id), ["By area", "Coming up", "Gallery", "On offer", "Places", "Receipts", "Saved", "To do", "To file", "To read"]);
  assert.equal(views.find((v) => v.name === "Saved").configuration.date_property_id, items.properties.Sent.id);
  const gallery = views.find((v) => v.name === "Gallery" && v.data_source_id === items.id);
  assert.ok(gallery.configuration.properties.some((x) => x.property_id === items.properties.Source.id), "cards show where things came from");
  assert.deepEqual(names(cols.id), ["Gallery"]);
  assert.equal(views.find((v) => v.name === "By area").configuration.group_by.property_id, items.properties.Area.id);
  assert.equal(views.find((v) => v.name === "Places").configuration.map_by, items.properties.Place.id);
  const home = fakes.notion.blocks.get(PARENT);
  // The briefing comes first, in a blue callout, then what's waiting to be filed.
  assert.equal(home[0].type, "callout");
  assert.equal(home[0].callout.color, "blue_background");
  assert.equal(home[1].heading_2.rich_text[0].text.content, "To file");
  assert.equal(home[3].type, "child_database");
  assert.deepEqual(fakes.notion.views.get(home[3].linked_view).filter, { property: "Status", select: { equals: STATUS.toFile } });
  assert.ok(home.some((b) => b.type === "heading_2" && b.heading_2.rich_text[0].text.content === "Overview"));
  // On the page: the overview's views in order, Collections first.
  const linkedOnPage = home.filter((b) => b.linked_view).map((b) => fakes.notion.views.get(b.linked_view).name);
  assert.deepEqual(linkedOnPage, ["To file", "Collections", "New this week", "Coming up"]);
  const overviewAt = home.findIndex((b) => b.heading_2?.rich_text[0].text.content === "Overview");
  assert.equal(home[overviewAt + 1].linked_view && fakes.notion.views.get(home[overviewAt + 1].linked_view).name, "Collections");
  const hookCall = sent("setWebhook")[0];
  assert.equal(hookCall.body.url, "https://example.test/tools/capture/telegram");
  assert.equal(hookCall.body.secret_token, webhookSecret());
  // Running it again reuses everything, and adds Source to cards made before it existed.
  gallery.configuration.properties = gallery.configuration.properties.filter((x) => x.property_id !== items.properties.Source.id);
  const before = fakes.notion.views.size;
  resetNotionForTests();
  await runSetup();
  assert.equal(fakes.notion.databases.size, 4);
  assert.equal(fakes.notion.views.size, before);
  assert.equal(fakes.notion.blocks.get(PARENT).filter((b) => b.type === "callout").length, 1, "the briefing is replaced, not added again");
  assert.ok(gallery.configuration.properties.some((x) => x.property_id === items.properties.Source.id));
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

test("a shared link is saved to Notion and filed, with a reaction and no reply", async () => {
  const update = msg({ text: "for Sam https://news.example/story" });
  await hook(update);
  await settle();
  const p = pages().find((x) => prop(x, "Link") === "https://news.example/story");
  assert.equal(prop(p, "Name"), "Page at news.example");
  assert.equal(prop(p, "Status"), STATUS.inbox);
  assert.equal(prop(p, "Category"), "Read later");
  assert.equal(prop(p, "Why"), "Gift idea for Sam");
  assert.equal(p.properties["Why (guess)"].rich_text.length, 0, "no guess when their words say why");
  assert.equal(prop(p, "Source"), "news.example");
  assert.deepEqual(prop(p, "Tags"), ["testing"]);
  assert.equal(fakes.notion.blocks.get(p.id)[0].quote.rich_text[0].text.content, "for Sam https://news.example/story");
  assert.equal(prop(p, "Message"), "for Sam https://news.example/story");
  assert.equal(prop(p, "Area"), "Personal");
  assert.match(prop(p, "Sent"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(p.properties.Sent.date.time_zone, "Europe/London");
  assert.match(prop(p, "Session"), /^\w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2}$/);
  assert.deepEqual(p.cover, { type: "external", external: { url: "https://img.example/news.example.jpg" } });
  assert.match(prop(p, "Telegram message"), new RegExp(`^${update.message.message_id}@\\d+$`));
  assert.equal(sent("sendMessage").length, 0, "nothing to read when it works");
  assert.equal(sent("editMessageText").length, 0);
  assert.deepEqual(sent("setMessageReaction")[0].body, { chat_id: 42, message_id: update.message.message_id, reaction: [{ type: "emoji", emoji: "👍" }] });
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

test("a list of links becomes separate entries, sent with each other", async () => {
  const before = pages().length;
  await hook(msg({ text: "https://a.example/1\nhttps://b.example/2\nhttps://c.example/3\nhttps://d.example/4" }));
  await settle();
  assert.equal(pages().length, before + 4);
  assert.equal(sent("sendMessage").length + sent("editMessageText").length, 0);
  assert.equal(sent("setMessageReaction").length, 1);
  const four = pages().slice(-4);
  assert.ok(four.every((p) => prop(p, "Status") === STATUS.inbox));
  const mentions = (id) => fakes.notion.blocks.get(id).filter((b) => b.paragraph?.rich_text[0]?.text?.content === "Sent with ").flatMap((b) => b.paragraph.rich_text.filter((r) => r.mention).map((r) => r.mention.page.id));
  assert.deepEqual(mentions(four[0].id), four.slice(1).map((p) => p.id));
});

test("replying to something you sent adds a note to it", async () => {
  const update = msg({ text: "https://shop.example/lamp" });
  await hook(update);
  await settle();
  const before = pages().length;
  await hook(msg({ text: "size M", reply_to_message: { message_id: update.message.message_id } }));
  const p = pages().find((x) => prop(x, "Link") === "https://shop.example/lamp");
  assert.equal(fakes.notion.blocks.get(p.id).at(-1).paragraph.rich_text[0].text.content, "Note: size M");
  assert.equal(prop(p, "Why"), "size M");
  assert.equal(pages().length, before, "the reply isn't an item of its own");
  // Replies to the bot's earlier messages, which had buttons, still work.
  await hook(msg({ text: "the green one", reply_to_message: { message_id: 1, reply_markup: oldButtons(p.id, p.url) } }));
  assert.equal(fakes.notion.blocks.get(p.id).at(-1).paragraph.rich_text[0].text.content, "Note: the green one");
});

test("a comment sent with a share joins it, whichever arrives first", async () => {
  const at = Math.floor(Date.now() / 1000);
  const before = pages().length;
  // The share, then its comment (the next message, the same second).
  await hook({ message: { message_id: 7001, date: at, chat: { id: 42 }, from: { id: 42 }, text: "https://type.example/jw-hand" } });
  await settle();
  filingCalls.length = 0;
  fakes.telegram.length = 0;
  await hook({ message: { message_id: 7002, date: at, chat: { id: 42 }, from: { id: 42 }, text: "Nice font" } });
  await settle();
  const font = pages().find((x) => prop(x, "Link") === "https://type.example/jw-hand");
  assert.equal(prop(font, "Comment"), "Nice font");
  assert.equal(pages().length, before + 1, "the comment isn't an item of its own");
  assert.equal(fakes.telegram.length, 0, "and gets no response");

  // The comment first, saved as a note, then the share takes it in.
  await hook({ message: { message_id: 7011, date: at + 60, chat: { id: 42 }, from: { id: 42 }, text: "Site design inspo" } });
  await settle();
  assert.ok(pages().some((x) => prop(x, "Message") === "Site design inspo"));
  await hook({ message: { message_id: 7012, date: at + 61, chat: { id: 42 }, from: { id: 42 }, text: "https://portfolio.example/" } });
  await settle();
  const site = pages().find((x) => prop(x, "Link") === "https://portfolio.example/");
  assert.equal(prop(site, "Comment"), "Site design inspo");
  assert.ok(!pages().some((x) => prop(x, "Message") === "Site design inspo"), "the note is gone");
  assert.equal(filingCalls.at(-1).item.input.comment, "Site design inspo", "filing sees the comment");
  assert.match(buildContent({ item: filingCalls.at(-1).item, page: null, file: null, today: { iso: "2026-12-13", weekday: "Sunday" } }).at(-1).text, /Their comment, sent with it:\n"""Site design inspo"""/);

  // A note sent a minute after a link, or sent on its own, stays an item.
  await hook({ message: { message_id: 7021, date: at + 200, chat: { id: 42 }, from: { id: 42 }, text: "https://later.example/" } });
  await hook({ message: { message_id: 7022, date: at + 260, chat: { id: 42 }, from: { id: 42 }, text: "buy milk" } });
  await settle();
  assert.ok(pages().some((x) => prop(x, "Message") === "buy milk"));
  assert.equal(pages().find((x) => prop(x, "Link") === "https://later.example/").properties.Comment, undefined);
});

test("buttons on earlier replies still mark done, reopen and delete", async () => {
  const p = pages().find((x) => prop(x, "Link") === "https://shop.example/lamp");
  const markup = oldButtons(p.id, p.url);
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
  assert.match(sent("sendMessage").at(-1).body.text, /Saved to Notion, but couldn’t file it: boom/);
});

test("messages sent minutes apart share a session and inform the filing, but aren't linked", async () => {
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
  const sentWith = (id) => fakes.notion.blocks.get(id).filter((b) => b.paragraph?.rich_text[0]?.text?.content === "Sent with ");
  assert.equal(sentWith(first.id).length + sentWith(second.id).length, 0, "only items from one share are \"sent with\" each other");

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
  assert.equal(prop(p, "Source"), "Forwarded: Ana Silva");
  assert.equal(prop(p, "Why (guess)"), "Possibly something to come back to");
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
