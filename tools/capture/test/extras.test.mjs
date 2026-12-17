// Search from Telegram, duplicates, corrections, suggestions, resurfacing, quick
// sorting and reading sites that turn the bot away.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeServices, fakeFiling, fakeLink } from "./helpers.mjs";
import { webhookSecret } from "../src/config.mjs";
import { actionableItems, archivePassedEvents, itemsFromMessages, correctionRates, createCollection, createEntry, corrections, ensureDatabases, fileEntry, ITEMS, COLLECTIONS, SUGGESTIONS, setCollection, STATUS, SUGGESTION_STATUS, recordFiledAs } from "../src/notion.mjs";
import { quickKind, setFilingDepsForTests } from "../src/filing.mjs";
import { parseQuery, search, searchQuery, searchReply } from "../src/search.mjs";
import { checkPrices, clearEndedOffers, compare, joinOffer, setPriceFetchForTests, splitOffer } from "../src/prices.mjs";
import { offerFrom, parseHtml } from "../src/link.mjs";
import { Action, applyApproved, applyReview, likelyDuplicates, listReview } from "../src/suggest.mjs";
import { filingLine, pickResurface, sendWeekly } from "../src/digest.mjs";
import { fetchLink, looksBlocked, titleFromAddress } from "../src/link.mjs";
import { buildContent } from "../src/ai.mjs";
import telegram from "../../../netlify/functions/capture-telegram.mjs";
import { isMorning } from "../../../netlify/functions/capture-nudge.mjs";
import { FINISHED } from "../src/bot.mjs";

let fakes, dir;
const pending = [];
const context = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
let updateId = 1;
const hook = (update) => telegram(new Request("https://example.test/tools/capture/telegram", {
  method: "POST", headers: { "x-telegram-bot-api-secret-token": webhookSecret() },
  body: JSON.stringify({ update_id: updateId++, ...update }),
}), context);
const msg = (fields) => ({ message: { message_id: updateId * 10, date: Math.floor(Date.now() / 1000), chat: { id: 42 }, from: { id: 42 }, ...fields } });
const sends = () => fakes.telegram.filter((c) => c.method === "sendMessage");
const ds = (title) => [...fakes.notion.dataSources.values()].find((d) => d.title === title);
const inDs = (title) => [...fakes.notion.pages.values()].filter((p) => !p.in_trash && p.parent.data_source_id === ds(title).id);
const prop = (p, name) => {
  const v = p.properties[name];
  return v?.title?.[0]?.text.content ?? v?.rich_text?.[0]?.text.content ?? v?.select?.name ?? v?.url ?? v?.relation?.map((r) => r.id);
};
const base = { kind: "read", area: "personal", collection: { choice: "none", id: null, name: null, summary: null }, alsoBelong: [], summary: "s", why: null, guess: null, tags: [], due: null, offer: null, nextStep: null, receipt: null, place: null, event: null, product: null, keyText: null, filedBecause: null, about: null };
async function item(title, f = {}, extra = {}) {
  const e = await createEntry({ title, text: extra.text ?? title, url: extra.url ?? null, sentAt: extra.sentAt ?? new Date(), session: "s", source: extra.source ?? null });
  await fileEntry(e.id, { ...base, title, ...f });
  return e;
}

before(async () => {
  fakes = fakeServices();
  setFilingDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink });
  dir = await mkdtemp(path.join(tmpdir(), "capture-extras-"));
  await ensureDatabases();
});
after(() => fakes.restore());
beforeEach(() => { fakes.telegram.length = 0; });

// ---------- search ----------

test("a question mark or /find searches, rather than saving", () => {
  assert.equal(searchQuery("?font"), "font");
  assert.equal(searchQuery("/find lamp sophie"), "lamp sophie");
  assert.equal(searchQuery("/find@capture_bot lamp"), "lamp");
  assert.equal(searchQuery("/find"), "");
  assert.equal(searchQuery("Nice font"), null);
  assert.equal(searchQuery("For me or present?"), null, "a comment ending in a question mark is still a comment");
  assert.deepEqual(parseQuery("what was that recipe with miso?"), { words: ["miso"], category: "Recipes", range: null });
  assert.deepEqual(parseQuery("the lamp for Sophie"), { words: ["lamp", "sophie"], category: null, range: null });
});

test("searches can say when: last month, in November, since October, on Friday", () => {
  const q = (s) => parseQuery(s, "2026-12-14");
  assert.deepEqual(q("recipes last month"), { words: [], category: "Recipes", range: { from: "2026-11-01", to: "2026-11-30", label: "last month (1 Nov to 30 Nov)" } });
  assert.deepEqual(q("lamp in november").range, { from: "2026-11-01", to: "2026-11-30", label: "in November 2026" });
  assert.equal(q("since october fonts").range.from, "2026-10-01");
  assert.equal(q("since october fonts").range.to, "2026-12-14");
  assert.deepEqual(q("on friday").range, { from: "2026-12-11", to: "2026-12-11", label: "on Friday 11 Dec" });
  assert.equal(q("last week shoes").range.from, "2026-12-07");
  assert.equal(q("dec 2025").range.to, "2025-12-31");
  assert.equal(q("in may").range.from, "2026-05-01");
  assert.deepEqual(q("may the force").words, ["may", "force"], "ordinary words aren't dates");
  assert.equal(q("friday gig").range, null);
});

test("search finds things by their name, tags and the person's own words, best match first", async () => {
  await item("Teal desk lamp", { kind: "wishlist", tags: ["lighting"] }, { source: "lamps.example" });
  await item("Brass floor lamp", { kind: "wishlist", tags: ["lighting"], why: "Present for Sophie" });
  await item("Miso aubergine", { kind: "recipe" });
  await item("Nothing related", {});
  const before = inDs(ITEMS).length;

  await hook(msg({ text: "?lamp sophie" }));
  const reply = sends().at(-1).body.text;
  assert.match(reply, /^• <a href="[^"]+">Brass floor lamp<\/a> \(Wish list, /, "matching every word comes first");
  assert.match(reply, /Teal desk lamp/);
  assert.doesNotMatch(reply, /Miso|Nothing related/);
  assert.equal(inDs(ITEMS).length, before, "a search isn't saved");

  await hook(msg({ text: "/find recipes" }));
  assert.match(sends().at(-1).body.text, /Miso aubergine/);
  await hook(msg({ text: "?zebra crossing" }));
  assert.equal(sends().at(-1).body.text, "Nothing saved matches “zebra crossing”.");
  await hook(msg({ text: "/find" }));
  assert.match(sends().at(-1).body.text, /Add some words to search for/);
});

test("a search with a date only finds things saved then", async () => {
  await item("Wool socks", {}, { sentAt: new Date("2026-11-20T10:00:00Z") });
  await item("Wool hat", {}, { sentAt: new Date("2026-12-14T10:00:00Z") });
  const r = await search("wool last month", { today: "2026-12-14" });
  assert.deepEqual(r.items.map((i) => i.title), ["Wool socks"]);
  assert.match(searchReply("wool last month", r), /^Saved last month \(1 Nov to 30 Nov\):\n• <a[^>]+>Wool socks<\/a>/);
});

// ---------- duplicates ----------

test("a link sent again is noted on the item that has it, not saved twice", async () => {
  await hook(msg({ text: "https://shop.example/boots?utm_source=ig" }));
  await settle();
  const count = inDs(ITEMS).length;
  const again = msg({ text: "https://shop.example/boots" });
  await hook(again);
  await settle();
  assert.equal(inDs(ITEMS).length, count);
  const boots = inDs(ITEMS).find((p) => prop(p, "Link") === "https://shop.example/boots");
  assert.match(fakes.notion.blocks.get(boots.id).at(-1).paragraph.rich_text[0].text.content, /^Sent again /);
  const refs = boots.properties["Telegram message"].rich_text[0].text.content;
  assert.match(refs, new RegExp(` ${again.message.message_id}@\\d+$`), "a reply to the new message finds it");
  assert.doesNotMatch(refs, new RegExp(`^${again.message.message_id}@`), "and the original record is unchanged");
  const found = await itemsFromMessages([again.message.message_id]);
  assert.deepEqual(found.map((x) => [x.id, x.messageId]), [[boots.id, again.message.message_id]]);
  assert.equal(fakes.telegram.filter((c) => c.method === "setMessageReaction").length, 2);
});

// ---------- corrections ----------

test("changes made by hand in Notion become corrections that filing learns from", async () => {
  const e = await item("Running backpack", { kind: "wishlist" }, { source: "stoltrunning.com" });
  await recordFiledAs(e.id, { category: "Wish list", area: "Personal", collection: null });
  const quiet = await item("Unchanged", {});
  await recordFiledAs(quiet.id, { category: "Read later", area: "Personal", collection: null });
  // The person moves it to Work, into a collection.
  const kit = await createCollection({ name: "Commute kit", area: "work", summary: "" });
  fakes.notion.pages.get(e.id).properties.Area = { select: { name: "Work" } };
  await setCollection(e.id, kit.id);

  const found = await corrections();
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].changed, ["area", "collection"]);
  assert.deepEqual(found[0].changedTo, { category: "Wish list", area: "Work", collection: "Commute kit" });
  const text = buildContent({ item: { source: "telegram", input: { text: "bag" } }, page: null, file: null, today: { iso: "2026-12-13", weekday: "Sunday" }, context: { corrections: found } }).at(-1).text;
  assert.match(text, /Corrections they made by hand[^\n]*\n- Running backpack \(stoltrunning\.com\): filed as Wish list, Personal, no collection; they changed it to Wish list, Work, Commute kit/);
});

test("filing records what it chose, and why", async () => {
  await hook(msg({ text: "for the lisbon trip https://hotel.example/lisbon" }));
  await settle();
  const hotel = inDs(ITEMS).find((p) => prop(p, "Link") === "https://hotel.example/lisbon");
  assert.equal(prop(hotel, "Filed as"), "Read later · Personal · Lisbon trip");
  assert.equal(prop(hotel, "Filed because"), "Mentions Lisbon");
});

// ---------- suggestions ----------

test("the review suggests changes, never twice, and only with real ids", async () => {
  const type = await createCollection({ name: "Type design", area: "personal", summary: "Fonts." });
  const typo = await createCollection({ name: "Typography", area: "personal", summary: "Fonts and lettering." });
  const old = new Date(Date.now() - 10 * 864e5);
  const a = await item("Grotesk specimen", {}, { sentAt: old });
  const b = await item("Serif specimen", {}, { sentAt: old });
  await setCollection(a.id, type.id);
  await setCollection(b.id, typo.id);
  const data = await listReview(dir);
  assert.ok(data.collections.some((c) => c.name === "Type design" && c.items[0].title === "Grotesk specimen"));
  assert.match(data.rules, /At most five changes/);

  const merge = { type: "merge", from: [type.id], into: typo.id, name: null };
  await writeFile(path.join(dir, "review-updates.json"), JSON.stringify({
    summaries: [{ collection: typo.id, summary: "Type specimens and lettering." }],
    suggestions: [
      { title: "Merge “Type design” into “Typography”", reason: "Both hold font specimens", action: merge },
      { title: "Merge them again", reason: "Same", action: { ...merge, name: "Type" } },
      { title: "Retire something made up", reason: "x", action: { type: "retire", collection: "f".repeat(32) } },
    ],
  }));
  const report = await applyReview(dir);
  assert.deepEqual(report.map((r) => r.ok), [true, true, false, false]);
  assert.match(report[2].reason, /already suggested/);
  assert.match(report[3].reason, /unknown ids/);
  assert.equal(prop(fakes.notion.pages.get(typo.id), "Summary"), "Type specimens and lettering.");
  const [s] = inDs(SUGGESTIONS);
  assert.equal(prop(s, "Status"), SUGGESTION_STATUS.waiting);
});

test("Sunday's message asks about suggestions, and one tap makes the change", async () => {
  assert.equal(await sendWeekly(new Date()), true);
  const last = sends().at(-1).body;
  assert.match(last.text, /<b>Suggested tidying<\/b>\n1\. Merge “Type design” into “Typography”\. <i>Both hold font specimens<\/i>/);
  const [row] = last.reply_markup.inline_keyboard;
  assert.deepEqual(row.map((x) => x.text), ["1: Do it", "1: No thanks"]);
  const [s] = inDs(SUGGESTIONS);
  assert.ok(fakes.notion.pages.get(s.id).properties.Asked?.date?.start, "marked as asked");

  await hook({ callback_query: { id: "q1", from: { id: 42 }, data: row[0].callback_data, message: { message_id: 5, chat: { id: 42 }, reply_markup: last.reply_markup } } });
  assert.equal(prop(fakes.notion.pages.get(s.id), "Status"), SUGGESTION_STATUS.done);
  const cols = inDs(COLLECTIONS);
  assert.equal(prop(cols.find((c) => prop(c, "Name") === "Type design"), "Status"), "Retired");
  const typo = cols.find((c) => prop(c, "Name") === "Typography");
  const grotesk = inDs(ITEMS).find((p) => prop(p, "Name") === "Grotesk specimen");
  assert.deepEqual(prop(grotesk, "Collection"), [typo.id]);
  assert.deepEqual(fakes.telegram.find((c) => c.method === "editMessageReplyMarkup").body.reply_markup.inline_keyboard, [], "its buttons go");
  assert.match(fakes.telegram.find((c) => c.method === "answerCallbackQuery").body.text, /^Done: moved 1 item/);
});

test("a suggestion approved in Notion is made by the sweep; duplicates keep every comment", async () => {
  const keep = await item("Linen shirt", {});
  const dupe = await item("Linen shirt", {});
  fakes.notion.pages.get(dupe.id).properties.Comment = { rich_text: [{ type: "text", text: { content: "in blue" } }] };
  const { suggestions } = await ensureDatabases();
  await fetch("https://api.notion.com/v1/pages", { method: "POST", body: JSON.stringify({
    parent: { data_source_id: suggestions.ds },
    properties: {
      Suggestion: { title: [{ type: "text", text: { content: "Remove a duplicate" } }] },
      Status: { select: { name: SUGGESTION_STATUS.approved } },
      Action: { rich_text: [{ type: "text", text: { content: JSON.stringify({ type: "duplicate", keep: keep.id, remove: [dupe.id] }) } }] },
    },
  }) });
  assert.equal(await applyApproved(), 1);
  assert.ok(fakes.notion.pages.get(dupe.id).in_trash);
  assert.equal(prop(fakes.notion.pages.get(keep.id), "Comment"), "in blue");
  assert.equal(await applyApproved(), 0, "done once");
  assert.deepEqual(likelyDuplicates([{ id: "1", title: "Same title here", link: "https://a.example/x" }, { id: "2", title: "Other", link: "https://www.a.example/x/" }, { id: "3", title: "Third" }]), [["1", "2"]]);
});

test("small changes from the review are made straight away; splitting waits", async () => {
  const runs = await createCollection({ name: "Running", area: "personal", summary: "" });
  const old = new Date(Date.now() - 20 * 864e5);
  const shoe = await item("Trail shoe review", {}, { sentAt: old });
  const a = await item("Marathon plan", {}, { sentAt: old });
  const b = await item("Track spikes", {}, { sentAt: old });
  await setCollection(a.id, runs.id);
  await setCollection(b.id, runs.id);
  await listReview(dir);
  await writeFile(path.join(dir, "review-updates.json"), JSON.stringify({ summaries: [], suggestions: [
    { title: "Move “Trail shoe review” into “Running”", reason: "About running shoes", action: { type: "move", items: [shoe.id], into: runs.id } },
    { title: "Split kit out of “Running”", reason: "Two themes", action: { type: "split", from: runs.id, name: "Running kit", area: "personal", summary: "Kit.", items: [a.id, b.id] } },
  ] }));
  const report = await applyReview(dir);
  assert.deepEqual(report.map((r) => r.what), ["Done: Move “Trail shoe review” into “Running”", "Suggested: Split kit out of “Running”"]);
  assert.deepEqual(prop(fakes.notion.pages.get(shoe.id), "Collection"), [runs.id], "moved without asking");
  assert.deepEqual(prop(fakes.notion.pages.get(a.id), "Collection"), [runs.id], "the split waits for approval");
  // The move isn't suggested again.
  const again = await applyReview(dir);
  assert.match(again[0].reason, /already suggested/);
});

// ---------- resurfacing ----------

test("the review notices similar saves and Sunday's message says so once", async () => {
  const lamps = [];
  for (const t of ["Anglepoise desk lamp", "Brass desk lamp", "Glass desk lamp"]) lamps.push(await item(t, { kind: "wishlist" }));
  const data = await listReview(dir);
  assert.ok(lamps.every((l) => data.recent.some((r) => r.id === l.id)), "this fortnight's saves are listed");
  const note = { title: "Three desk lamps saved this week. Two are brass.", reason: "Similar wish list items", action: { type: "notice", items: lamps.map((l) => l.id) } };
  assert.equal(Action.safeParse({ type: "notice", items: [lamps[0].id, lamps[1].id] }).success, false, "fewer than three isn't a pattern");
  await writeFile(path.join(dir, "review-updates.json"), JSON.stringify({ summaries: [], suggestions: [note] }));
  const report = await applyReview(dir);
  assert.equal(report[0].what, "Noticed: Three desk lamps saved this week. Two are brass.");

  assert.equal(await sendWeekly(new Date()), true);
  const last = sends().at(-1).body;
  assert.match(last.text, /<b>Noticed<\/b>\n• Three desk lamps saved this week\. Two are brass\.\n  <a href="https:\/\/www\.notion\.so\/[0-9a-f]+">Anglepoise desk lamp<\/a> · /);
  assert.ok(!(last.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.text.includes("Three")), "no buttons for a note");
  const rec = inDs(SUGGESTIONS).find((p) => prop(p, "Suggestion") === note.title);
  assert.equal(prop(rec, "Status"), SUGGESTION_STATUS.done, "told once");
  await sendWeekly(new Date());
  assert.doesNotMatch(sends().at(-1).body.text, /desk lamps/);
  const again = await applyReview(dir);
  assert.match(again[0].reason, /already suggested/);
});

test("how much filing was changed by hand is counted by month, and said in the first week", async () => {
  const a = await item("Counted one", {});
  await recordFiledAs(a.id, { category: "Read later", area: "Personal", collection: null });
  const b = await item("Counted two", {});
  await recordFiledAs(b.id, { category: "Read later", area: "Personal", collection: null });
  fakes.notion.pages.get(b.id).properties.Category = { select: { name: "Watch" } };
  const rates = await correctionRates(new Date(Date.now() - 864e5).toISOString());
  assert.equal(rates.length, 1);
  assert.ok(rates[0].filed >= 2 && rates[0].changed >= 1);

  const months = [{ month: "2026-11", filed: 40, changed: 3 }, { month: "2026-10", filed: 25, changed: 3 }];
  assert.equal(filingLine(months, "2026-12-06"), "Of 40 things filed in November, 3 were changed by hand (8%, down from 12% in October).");
  assert.equal(filingLine(months, "2026-12-13"), null, "only in the first week");
  assert.equal(filingLine([{ month: "2026-11", filed: 4, changed: 1 }], "2026-12-06"), null, "too few to say");
  assert.equal(filingLine([{ month: "2026-11", filed: 10, changed: 1 }], "2026-12-01"), "Of 10 things filed in November, 1 was changed by hand (10%).");
  assert.equal(filingLine([{ month: "2025-12", filed: 10, changed: 2 }, { month: "2025-11", filed: 10, changed: 2 }], "2026-01-03"), "Of 10 things filed in December, 2 were changed by hand (20%, the same as November).");
});

test("older things come back up, related ones first, and not again for months", () => {
  const today = "2026-12-14";
  const older = [
    { id: "a", title: "Old essay", category: "Read later", tags: ["running"] },
    { id: "b", title: "Old receipt", category: "Receipts", tags: ["running"] },
    { id: "c", title: "Recent mention", category: "Ideas", tags: ["running"], resurfaced: "2026-11-01" },
    { id: "d", title: "Unrelated", category: "Watch", tags: [] },
  ];
  const picked = pickResurface(older, { recentTags: ["running"], today, n: 2 });
  assert.deepEqual(picked.map((i) => i.id), ["a", "d"]);
});

// ---------- quick sorting ----------

test("items are sorted roughly before the batch, from clear signs only", () => {
  assert.equal(quickKind({ url: "https://youtu.be/abc" }), "watch");
  assert.equal(quickKind({ url: "https://open.spotify.com/episode/1" }), "listen");
  assert.equal(quickKind({ page: { url: "https://shop.example/x", jsonLd: '{"@type":"Product"}' } }), "wishlist");
  assert.equal(quickKind({ page: { url: "https://food.example/x", jsonLd: '{"@type": "Recipe"}' } }), "recipe");
  assert.equal(quickKind({ url: "https://www.google.com/maps/place/x/@51.5,-0.1,17z" }), "place");
  assert.equal(quickKind({ page: { url: "https://blog.example/post", title: "Hello" } }), null);
});

// ---------- sites that turn the bot away ----------

const html = (title) => new Response(`<html><head><title>${title}</title><meta property="og:image" content="https://img.example/x.jpg"></head><body><p>Body</p></body></html>`, { headers: { "content-type": "text/html" } });

test("a site that refuses the bot is read as a link preview, then from the archive, then from the address", async () => {
  assert.equal(titleFromAddress("https://stoltrunning.com/product/alpha-running-backpack/"), "Alpha running backpack");
  assert.equal(titleFromAddress("https://example.com/"), null);
  assert.ok(looksBlocked({ title: "Just a moment..." }));
  assert.ok(!looksBlocked({ title: "Alpha backpack" }));

  const seen = [];
  const previewOk = async (url, init) => {
    seen.push(init.headers["user-agent"].split("/")[0]);
    return /facebookexternalhit/.test(init.headers["user-agent"]) ? html("Alpha backpack") : new Response("no", { status: 403 });
  };
  const viaPreview = await fetchLink("https://shop.example/alpha", { fetchImpl: previewOk });
  assert.equal(viaPreview.title, "Alpha backpack");
  assert.equal(viaPreview.via, "preview");

  const archiveOk = async (url) => {
    if (url.startsWith("https://archive.org/wayback/available")) return Response.json({ archived_snapshots: { closest: { available: true, timestamp: "20261101120000" } } });
    if (url.startsWith("https://web.archive.org/web/20261101120000id_/")) return html("Alpha backpack (archived)");
    return html("Just a moment...");
  };
  const archived = await fetchLink("https://shop.example/alpha", { fetchImpl: archiveOk });
  assert.equal(archived.archived, "2026-11-01");
  assert.equal(archived.url, "https://shop.example/alpha");

  const nothing = await fetchLink("https://shop.example/product/alpha-running-backpack", { fetchImpl: async () => new Response("no", { status: 403 }) });
  assert.equal(nothing.title, "Alpha running backpack");
  assert.equal(nothing.titleFromAddress, true);
  assert.match(nothing.error, /403/);
});

// ---------- wish list prices ----------

test("prices and stock are read from a product page's structured data", () => {
  const ld = '{"@type":"Product","name":"Lamp","offers":{"@type":"Offer","price":"36.99","priceCurrency":"GBP","availability":"https://schema.org/InStock"}}';
  assert.deepEqual(offerFrom(ld), { price: "36.99", currency: "GBP", availability: "In stock" });
  const page = parseHtml(`<html><head><title>Lamp</title><script type="application/ld+json">${ld}</script></head></html>`, "https://shop.example/lamp");
  assert.equal(page.price, "36.99");
  assert.equal(page.availability, "In stock");
});

test("a real price drop or a restock becomes an offer; noise and first looks don't", () => {
  const seen = { amount: 40.99, currency: "GBP", checked: "2026-12-13", stock: "In stock", offer: null };
  assert.equal(compare(seen, { price: "36.99", priceCurrency: "GBP" }).offer, "Price down to £36.99 from £40.99");
  assert.equal(compare(seen, { price: "40.49", priceCurrency: "GBP" }).offer, undefined, "small moves are noise");
  assert.equal(compare({ ...seen, checked: null }, { price: "30", priceCurrency: "GBP" }).offer, undefined, "the first check only sets the starting price");
  assert.equal(compare({ ...seen, currency: "EUR" }, { price: "30", priceCurrency: "GBP" }).price, null, "another currency isn't compared");
  assert.equal(compare({ ...seen, stock: "Out of stock" }, { price: "40.99", priceCurrency: "GBP", availability: "In stock" }).offer, "Back in stock at £40.99");
  assert.equal(compare({ ...seen, amount: 36.99, offer: "Price down to £36.99 from £40.99" }, { price: "40.99", priceCurrency: "GBP" }).offer, null, "a drop that's over is cleared");
});

test("an offer filed with the item is kept beside the price check's own", () => {
  const filed = "10% off with code LAMP";
  assert.deepEqual(splitOffer(filed), { watch: null, filed });
  const both = joinOffer("Price down to £36.99 from £40.99", filed);
  assert.equal(both, "Price down to £36.99 from £40.99 · 10% off with code LAMP");
  assert.deepEqual(splitOffer(both), { watch: "Price down to £36.99 from £40.99", filed });
  assert.equal(joinOffer(null, filed), filed);
  assert.equal(joinOffer(null, null), null);
  // A drop on an item with a filed offer is still noticed, and still cleared when it's over.
  const seen = { amount: 36.99, currency: "GBP", checked: "2026-12-13", stock: "In stock", offer: both };
  assert.equal(compare(seen, { price: "40.99", priceCurrency: "GBP" }).offer, null);
  assert.equal(compare({ ...seen, offer: filed }, { price: "40.99", priceCurrency: "GBP" }).offer, undefined, "a filed offer is never cleared");
});

test("wish list pages are checked once a day, and a drop is left for the morning nudge", async () => {
  const lamp = await item("Price lamp", { kind: "wishlist", product: { name: "Lamp", price: 40, currency: "GBP", store: "Shop" } }, { url: "https://shop.example/price-lamp" });
  let price = "40.00";
  setPriceFetchForTests(async (url) => ({ url, title: "Lamp", price, priceCurrency: "GBP", availability: "In stock" }));
  const day1 = await checkPrices({ now: new Date("2026-12-14T09:00:00Z") });
  assert.ok(day1.checked >= 1);
  assert.equal(fakes.notion.pages.get(lamp.id).properties["Price checked"].date.start, "2026-12-14");
  const again = await checkPrices({ now: new Date("2026-12-14T15:00:00Z") });
  assert.equal(again.checked, 0, "not twice in a day");
  price = "32.00";
  const day2 = await checkPrices({ now: new Date("2026-12-15T09:00:00Z") });
  assert.deepEqual(day2.changes.filter((c) => c.id === lamp.id).map((c) => c.offer), ["Price down to £32 from £40"]);
  const p = fakes.notion.pages.get(lamp.id).properties;
  assert.equal(p.Offer.rich_text[0].text.content, "Price down to £32 from £40");
  assert.equal(p.Amount.number, 32);
  assert.equal(p.Reminded.date, null, "the next nudge mentions it");
});

// ---------- archiving ----------

const pageOf = (id) => fakes.notion.pages.get([...fakes.notion.pages.keys()].find((k) => k.replace(/-/g, "") === id.replace(/-/g, "")));

test("events are archived the day after they happen, and drop out of what's brought up", async () => {
  const past = await item("Jazz at the Vortex", { kind: "event", due: "2026-12-10" });
  const soon = await item("Carol concert", { kind: "event", due: "2026-12-18" });
  const archived = await archivePassedEvents("2026-12-16");
  assert.deepEqual(archived.map((a) => a.title), ["Jazz at the Vortex"]);
  assert.equal(prop(pageOf(past.id), "Status"), STATUS.archived);
  assert.equal(prop(pageOf(past.id), "Archived because"), "The event has passed (2026-12-10)");
  assert.equal(prop(pageOf(soon.id), "Status"), STATUS.inbox);
  const open = (await actionableItems()).map((i) => i.title);
  assert.ok(open.includes("Carol concert") && !open.includes("Jazz at the Vortex"));
  assert.deepEqual(await archivePassedEvents("2026-12-16"), [], "and only once");
});

test("a reply saying it's done with archives the item; other replies are just notes", async () => {
  for (const [reply, done] of [["bought it", true], ["I’ve just ordered one", true], ["Watched it, brilliant", true], ["don't need this any more", true],
    ["size M", false], ["buy before Friday", false], ["the one I booked was nicer", false]]) {
    assert.equal(FINISHED.test(reply.replace(/[’‘]/g, "'")), done, reply);
  }
  const share = msg({ text: "https://shop.example/kettle" });
  await hook(share);
  await settle();
  await hook(msg({ text: "Bought it in the sale", reply_to_message: { message_id: share.message.message_id } }));
  await settle();
  const p = [...fakes.notion.pages.values()].find((x) => prop(x, "Link") === "https://shop.example/kettle");
  assert.equal(prop(p, "Status"), STATUS.archived);
  assert.equal(prop(p, "Archived because"), "Bought it in the sale");
  assert.equal(prop(p, "Why"), undefined, "what happened isn't why it was saved");
  assert.equal(fakes.notion.blocks.get(p.id).at(-1).paragraph.rich_text[0].text.content, "Note: Bought it in the sale");
});

test("a message about something saved earlier is noted on it, and archives it if it's done with", async () => {
  const press = await item("Biscuit press", { kind: "wishlist", summary: "A stainless steel biscuit press." });
  let seen = null;
  setFilingDepsForTests({ fileItem: async (args) => {
    seen = args.context.matches;
    const hit = seen.find((m) => m.title === "Biscuit press");
    return { ...(await fakeFiling()(args)), about: hit ? { id: hit.id, archive: true, reason: "Bought" } : null };
  } });
  try {
    const before = inDs(ITEMS).length;
    await hook(msg({ text: "bought the biscuit press" }));
    await settle();
    assert.deepEqual(seen.map((m) => m.title), ["Biscuit press"]);
    assert.equal(prop(pageOf(press.id), "Status"), STATUS.archived);
    assert.equal(prop(pageOf(press.id), "Archived because"), "Bought");
    assert.match(JSON.stringify(fakes.notion.blocks.get(pageOf(press.id).id)), /Note: bought the biscuit press/);
    const update = inDs(ITEMS).find((p) => prop(p, "Message") === "bought the biscuit press");
    assert.equal(inDs(ITEMS).length, before + 1);
    assert.equal(prop(update, "Status"), STATUS.archived);
    assert.equal(prop(update, "Archived because"), "Update to “Biscuit press”");
    // Links and long messages aren't looked up, and an id that wasn't offered is ignored.
    seen = null;
    await hook(msg({ text: "https://shop.example/biscuit-press" }));
    await settle();
    assert.deepEqual(seen, []);
  } finally {
    setFilingDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink });
  }
  const buildText = buildContent({ item: { source: "telegram", input: { text: "went" } }, today: { weekday: "Wednesday", iso: "2026-12-16" }, context: { matches: [{ id: "abc", title: "Dishoom", category: "Places", sent: "2026-11-01", summary: null }] } }).at(-1).text;
  assert.match(buildText, /Possible matches[^]*id abc: Dishoom \[Places\], saved 2026-11-01/);
});

test("the morning run goes ahead at 6:30 UK time, winter and summer", () => {
  assert.equal(isMorning(new Date("2026-12-16T06:30:00Z")), true);
  assert.equal(isMorning(new Date("2026-12-16T05:30:00Z")), false);
  assert.equal(isMorning(new Date("2026-07-01T05:30:00Z")), true);
  assert.equal(isMorning(new Date("2026-07-01T06:30:00Z")), false);
});

test("offers that have ended are cleared the next morning, and a line says what they were", async () => {
  const ended = await item("Mosaic kit", { kind: "wishlist", offer: { summary: "Order by 14 Dec for Christmas", ends: "2026-12-14" } });
  const later = await item("Teal lamp", { kind: "wishlist", offer: { summary: "20% off with code XMAS20", ends: "2026-12-24" } });
  // A deadline of their own isn't the offer's end.
  const own = await item("Mug", { kind: "wishlist", due: "2026-12-10", offer: { summary: "Limited edition", ends: null } });
  // A price drop has no end, so it stays.
  const drop = await item("Night light", { kind: "wishlist", due: "2026-12-12", offer: { summary: "Gift sale", ends: "2026-12-12" } });
  pageOf(drop.id).properties.Offer = { rich_text: [{ type: "text", text: { content: joinOffer("Price down to £30 from £35", "Gift sale") }, plain_text: joinOffer("Price down to £30 from £35", "Gift sale") }] };
  const cleared = await clearEndedOffers("2026-12-16");
  assert.deepEqual(cleared.map((c) => c.title).sort(), ["Mosaic kit", "Night light"]);
  assert.equal(prop(pageOf(ended.id), "Offer"), undefined);
  assert.match(JSON.stringify(fakes.notion.blocks.get(pageOf(ended.id).id)), /Offer ended 2026-12-14: Order by 14 Dec for Christmas/);
  assert.equal(prop(pageOf(later.id), "Offer"), "20% off with code XMAS20");
  assert.equal(prop(pageOf(own.id), "Offer"), "Limited edition");
  assert.equal(prop(pageOf(drop.id), "Offer"), "Price down to £30 from £35");
  assert.deepEqual(await clearEndedOffers("2026-12-16"), [], "and only once");
});
