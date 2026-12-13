// Nudges and the weekly message: what's worth acting on, said once, and nothing when
// there's nothing to say.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeServices, fakeFiling, fakeLink, PARENT } from "./helpers.mjs";
import { ensureDatabases, fileEntry, createEntry } from "../src/notion.mjs";
import { setFilingDepsForTests } from "../src/filing.mjs";
import { pickNudges, refreshBriefing, sendNudges, sendWeekly, weeklyMessage } from "../src/digest.mjs";

let fakes;
before(() => { fakes = fakeServices(); setFilingDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink }); });
after(() => fakes.restore());

const sends = () => fakes.telegram.filter((c) => c.method === "sendMessage");
const NOW = new Date("2026-12-14T08:00:00Z"); // a Monday
const base = { kind: "wishlist", area: "personal", collection: { choice: "none", id: null, name: null, summary: null }, alsoBelong: [], summary: "s", why: null, guess: null, tags: [], due: null, offer: null, nextStep: null, receipt: null, place: null, event: null, product: null, keyText: null };
async function item(title, f) {
  const e = await createEntry({ title, text: title, sentAt: NOW, session: "s" });
  await fileEntry(e.id, { ...base, title, ...f });
  return e;
}

test("offers and things due soon are filed where they can be found", async () => {
  await ensureDatabases();
  const lamp = await item("Teal lamp", { offer: { summary: "20% off with code XMAS20", ends: "2026-12-16" }, nextStep: "Use code XMAS20 before it ends" });
  const p = fakes.notion.pages.get(lamp.id);
  assert.equal(p.properties.Offer.rich_text[0].text.content, "20% off with code XMAS20");
  assert.equal(p.properties["Next step"].rich_text[0].text.content, "Use code XMAS20 before it ends");
  assert.equal(p.properties.Due.date.start, "2026-12-16", "the offer's end goes on the calendar");
});

test("the morning nudge mentions offers once, and dates again when they come close", async () => {
  await item("Prints", { offer: { summary: "Sale prices", ends: null } });
  await item("Passport", { kind: "todo", due: "2026-12-30", nextStep: "Renew the passport" });
  await item("Gig tickets", { kind: "event", due: "2026-12-15" });
  await item("Old sale", { offer: { summary: "Black Friday sale", ends: "2026-11-30" } });

  assert.equal(await sendNudges(NOW), 3);
  const text = sends().at(-1).body.text;
  assert.match(text, /<b>Coming up soon<\/b>\n• <a href="[^"]+">Gig tickets<\/a>: due tomorrow\n• <a href="[^"]+">Teal lamp<\/a>: 20% off with code XMAS20, Use code XMAS20 before it ends, ends Wed 16 Dec/);
  assert.match(text, /<b>On offer<\/b>\n• <a href="[^"]+">Prints<\/a>: Sale prices/);
  assert.doesNotMatch(text, /Passport|Old sale/, "not due yet, or already over");

  // The next day, nothing new: no message at all.
  const before = sends().length;
  assert.equal(await sendNudges(new Date("2026-12-15T08:00:00Z")), 0);
  assert.equal(sends().length, before);
  // The passport comes within three days later on.
  assert.equal(await sendNudges(new Date("2026-12-27T08:00:00Z")), 1);
  assert.match(sends().at(-1).body.text, /Passport<\/a>: Renew the passport, due Wed 30 Dec/);
});

test("an offer found early is mentioned again when it's about to end", () => {
  const today = "2026-12-14";
  const offer = { id: "a", title: "Boots", offer: "£80, down from £120", due: "2026-12-20", reminded: "2026-12-10", status: "Inbox" };
  assert.equal(pickNudges([offer], today).length, 0);
  assert.equal(pickNudges([offer], "2026-12-18").length, 1);
});

test("the weekly message says what was saved and what's worth acting on", async () => {
  assert.equal(await sendWeekly(NOW), true);
  const text = sends().at(-1).body.text;
  assert.match(text, /^<b>This week<\/b>\n\d+ saved\./);
  assert.match(text, /<b>To do<\/b>\n• <a[^>]+>Teal lamp<\/a>/);
  assert.match(text, /<b>On offer<\/b>\n• <a[^>]+>Prints<\/a>/);
  assert.match(text, /<b>Coming up<\/b>\n• <a[^>]+>Gig tickets<\/a>: due tomorrow/);
  assert.match(text, /Open Items in Notion/);
  assert.equal(weeklyMessage({ added: [], collections: [], actionable: [] }, "2026-12-14"), null, "a quiet week sends nothing");
});

test("the briefing at the top of the page shows what matters, and is replaced each time", async () => {
  fakes.notion.blocks.get(PARENT).push({ id: "x1", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "Other content" } }] } });
  await refreshBriefing(NOW);
  await refreshBriefing(NOW);
  const home = fakes.notion.blocks.get(PARENT);
  const callouts = home.filter((b) => b.type === "callout");
  assert.equal(callouts.length, 1);
  assert.equal(home[0], callouts[0], "it sits at the top");
  assert.equal(callouts[0].callout.color, "blue_background");
  assert.match(callouts[0].callout.rich_text.map((r) => r.text.content).join(""), /^Briefing {2}updated Mon 14 Dec 2026, 08:00$/);
  const lines = fakes.notion.blocks.get(callouts[0].id).map((b) => b[b.type].rich_text.map((r) => r.text?.content ?? `[${r.mention.page.id}]`).join(""));
  const at = (label) => lines.indexOf(label);
  assert.ok(at("Act now") >= 0 && at("To do") > at("Act now") && at("On offer") > at("To do"), lines.join("\n"));
  assert.ok(lines.some((l) => /^\[\w+\]  Use code XMAS20 before it ends, due Wed 16 Dec$/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /due tomorrow$/.test(l)));
  assert.match(lines.at(-1), /^\d+ saved in the last 7 days/);
  assert.ok(!lines.some((l) => /Old sale|Black Friday/.test(l)), "finished offers are left out");
});
