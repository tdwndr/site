// Batch filing: the bot saves and prepares items, and a scheduled Claude Code task files
// them with batch.mjs. Runs in its own process, so batch mode doesn't leak into the
// instant-filing tests.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeServices, fakeLink, PARENT } from "./helpers.mjs";
import { webhookSecret } from "../src/config.mjs";
import { ITEMS, COLLECTIONS, STATUS } from "../src/notion.mjs";
import { setFilingDepsForTests, fileLeftovers } from "../src/filing.mjs";
import { listBatch, applyBatch, setBatchDownloadForTests } from "../src/batch.mjs";
import telegram from "../../../netlify/functions/capture-telegram.mjs";
import setup from "../../../netlify/functions/capture-setup.mjs";

process.env.CAPTURE_FILING = "batch";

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
const sent = (method) => fakes.telegram.filter((c) => c.method === method);
const ds = (title) => [...fakes.notion.dataSources.values()].find((d) => d.title === title);
const inDs = (title) => [...fakes.notion.pages.values()].filter((p) => !p.in_trash && p.parent.data_source_id === ds(title).id);
const prop = (p, name) => {
  const v = p.properties[name];
  return v?.title?.[0]?.text.content ?? v?.rich_text?.[0]?.text.content ?? v?.select?.name ?? v?.url ?? v?.relation?.map((r) => r.id);
};

before(async () => {
  fakes = fakeServices();
  setFilingDepsForTests({
    fileItem: async () => { throw new Error("batch mode must not call the Claude API"); },
    fetchLink: fakeLink,
  });
  setBatchDownloadForTests(async () => new Uint8Array([0xff, 0xd8, 0xff, 7]));
  dir = await mkdtemp(path.join(tmpdir(), "capture-batch-"));
});
after(() => fakes.restore());

test("set-up explains batch filing", async () => {
  const html = await (await setup(new Request(`https://example.test/tools/capture/setup?key=${process.env.CAPTURE_SECRET}`))).text();
  assert.match(html, /<h1>Ready<\/h1>/);
  assert.match(html, /scheduled Claude Code task/);
});

test("items are saved and prepared without Claude, ready for the next batch", async () => {
  const hotelMessage = msg({ text: "for the Lisbon trip https://hotel.example/lisbon" });
  await hook(hotelMessage);
  await hook(msg({ photo: [{ file_id: "big", file_size: 100 }], caption: "Lisbon dinner receipt" }));
  await hook(msg({ text: "remind me Friday to call the dentist" }));
  await settle();
  const items = inDs(ITEMS);
  assert.equal(items.length, 3);
  assert.ok(items.every((p) => prop(p, "Status") === STATUS.toFile));
  const hotel = items.find((p) => prop(p, "Link") === "https://hotel.example/lisbon");
  assert.equal(prop(hotel, "Name"), "Page at hotel.example", "the page title is used straight away");
  assert.deepEqual(hotel.cover, { type: "external", external: { url: "https://img.example/hotel.example.jpg" } });
  const toggle = fakes.notion.blocks.get(hotel.id).find((b) => b.type === "toggle");
  assert.ok(fakes.notion.blocks.get(toggle.id).some((b) => b.paragraph.rich_text[0].text.content === "Page text: body"));
  const photo = items.find((p) => prop(p, "Message") === "Lisbon dinner receipt");
  assert.equal(photo.cover.type, "file_upload");
  assert.equal(sent("sendMessage").length, 0, "no replies to read");
  assert.equal(sent("setMessageReaction").length, 3);

  // A note added before the batch runs is passed on.
  await hook(msg({ text: "the one near the river", reply_to_message: { message_id: hotelMessage.message.message_id } }));
});

test("the batch lists waiting items with the rules, schema, files and notes", async () => {
  const batch = await listBatch(dir);
  assert.equal(batch.items.length, 3);
  assert.match(batch.rules, /Collections group items/);
  assert.ok(batch.filingSchema.properties.collection);
  const hotel = batch.items.find((i) => i.link === "https://hotel.example/lisbon");
  assert.deepEqual(hotel.notes, ["the one near the river"]);
  assert.match(hotel.pageDetails, /Page title: Page at hotel\.example/);
  assert.ok(hotel.sentWeekday);
  const photo = batch.items.find((i) => i.message === "Lisbon dinner receipt");
  assert.ok(existsSync(photo.file.path));
  assert.deepEqual(hotel.sameSession.map((s) => s.title).sort(), ["Lisbon dinner receipt", "remind me Friday to call the dentist"]);
  assert.deepEqual(hotel.sentWith, []);
  assert.match(batch.rules, /Their comment/);
  assert.ok(JSON.parse(await readFile(path.join(dir, "batch.json"), "utf8")).items.length === 3);
});

test("applying the filings files each item and builds collections once", async () => {
  const batch = JSON.parse(await readFile(path.join(dir, "batch.json"), "utf8"));
  const byMessage = (s) => batch.items.find((i) => (i.message ?? "").includes(s)).id;
  const base = { why: null, guess: null, filedBecause: null, about: null, offer: null, nextStep: null, tags: ["lisbon"], due: null, receipt: null, place: null, event: null, product: null, keyText: null, alsoBelong: [] };
  await writeFile(path.join(dir, "filings.json"), JSON.stringify({ filings: [
    { id: byMessage("hotel"), filing: { ...base, kind: "place", area: "personal", title: "Hotel Lisboa", summary: "A hotel.", collection: { choice: "new", id: null, name: "Lisbon trip", summary: "Plans for Lisbon." } } },
    { id: byMessage("receipt"), filing: { ...base, kind: "receipt", area: "personal", title: "Dinner", summary: "Dinner receipt.", receipt: { merchant: "Tasca", total: 42, currency: "EUR", date: "2026-12-12", category: "food" }, collection: { choice: "new", id: null, name: "lisbon trip", summary: "Plans and costs for Lisbon." } } },
    { id: byMessage("dentist"), filing: { kind: "todo", title: "Call the dentist" } },
  ] }));
  const report = await applyBatch(dir);
  assert.deepEqual(report.map((r) => r.ok), [true, true, false]);
  assert.match(report[2].reason, /doesn't match the schema/);

  const [lisbon] = inDs(COLLECTIONS);
  assert.equal(inDs(COLLECTIONS).length, 1, "the same name doesn't make a second collection");
  assert.equal(prop(lisbon, "Summary"), "Plans and costs for Lisbon.");
  assert.deepEqual(lisbon.cover, { type: "external", external: { url: "https://img.example/hotel.example.jpg" } });
  const items = inDs(ITEMS);
  const hotel = items.find((p) => prop(p, "Name") === "Hotel Lisboa");
  const dinner = items.find((p) => prop(p, "Name") === "Dinner");
  assert.equal(prop(hotel, "Status"), STATUS.inbox);
  assert.equal(prop(hotel, "Category"), "Places");
  assert.deepEqual(prop(hotel, "Collection"), [lisbon.id]);
  assert.deepEqual(prop(dinner, "Collection"), [lisbon.id]);
  assert.equal(dinner.properties.Amount.number, 42);
  const dentist = items.find((p) => prop(p, "Message") === "remind me Friday to call the dentist");
  assert.equal(prop(dentist, "Status"), STATUS.toFile, "a bad filing leaves it for the next batch");

  // The filing log has a short recap of the run, newest first.
  const logEntry = fakes.notion.blocks.get(PARENT).find((b) => b.type === "child_page" && b.child_page.title === "Filing log");
  const log = fakes.notion.blocks.get(logEntry.id);
  assert.equal(log[0].paragraph.rich_text[0].text.content, "What each filing run changed, newest first.");
  assert.match(log[1].heading_3.rich_text[0].text.content, / · 2 filed · 1 not filed$/);
  const line = log[2].bulleted_list_item.rich_text;
  assert.equal(line[0].mention.page.id, hotel.id);
  assert.equal(line[1].text.content, " → Places · Personal · Lisbon trip (new)");
  assert.match(log[4].bulleted_list_item.rich_text[2].text.content, /doesn't match the schema/);

  // Running it again doesn't refile what's done; the log says only what's still wrong.
  const logged = log.length;
  const again = await applyBatch(dir);
  assert.equal(fakes.notion.blocks.get(logEntry.id).length, logged + 2);
  assert.match(fakes.notion.blocks.get(logEntry.id)[1].heading_3.rich_text[0].text.content, / · 0 filed · 1 not filed$/);
  assert.equal(again[0].skipped, true);
  assert.match(again[0].reason, /status is now Inbox/);
});

test("the sweep prepares stuck items for the batch instead of failing them", async () => {
  const stuck = { id: "a".repeat(32), url: "https://www.notion.so/stuck", created_time: new Date(Date.now() - 2 * 864e5).toISOString(), seq: 999, parent: { data_source_id: ds(ITEMS).id },
    properties: { Name: { title: [{ text: { content: "https://late.example/x" } }] }, Status: { select: { name: STATUS.filing } }, Link: { url: "https://late.example/x" } } };
  fakes.notion.pages.set(stuck.id, stuck);
  fakes.notion.blocks.set(stuck.id, []);
  assert.equal(await fileLeftovers(), 1);
  assert.equal(prop(stuck, "Status"), STATUS.toFile);
  assert.equal(prop(stuck, "Name"), "Page at late.example");
  assert.ok(PARENT);
});

test("set-up finds preview images that were missed", async () => {
  const bare = { id: "b".repeat(32), url: "https://www.notion.so/bare", created_time: new Date().toISOString(), seq: 1000, parent: { data_source_id: ds(ITEMS).id }, cover: null,
    properties: { Name: { title: [{ text: { content: "Prints" } }] }, Status: { select: { name: STATUS.toFile } }, Link: { url: "https://prints.example/limited" } } };
  fakes.notion.pages.set(bare.id, bare);
  fakes.notion.blocks.set(bare.id, []);
  const html = await (await setup(new Request(`https://example.test/tools/capture/setup?key=${process.env.CAPTURE_SECRET}`))).text();
  assert.deepEqual(bare.cover, { type: "external", external: { url: "https://img.example/prints.example.jpg" } });
  assert.match(html, /Found 1 preview image that were missing/);
});
