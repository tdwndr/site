// The profile: inferences with evidence, kept current, and the person's word is final.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeServices, PARENT } from "./helpers.mjs";
import { createEntry, ensureDatabases, fileEntry, INFERENCE, PROFILE } from "../src/notion.mjs";
import { applyProfile, listProfile, profileForFiling } from "../src/profile.mjs";

let fakes, dir;
const NOW = new Date("2026-12-13T21:00:00Z");
const base = { kind: "wishlist", area: "personal", collection: { choice: "none", id: null, name: null, summary: null }, alsoBelong: [], summary: "s", why: null, guess: "A guess, never evidence", tags: [], due: null, offer: null, nextStep: null, receipt: null, place: null, event: null, product: null, keyText: null };
const ids = {};
async function item(key, title, f, sentAt = NOW) {
  const e = await createEntry({ title, text: title, sentAt, session: "s", source: f.source ?? null });
  await fileEntry(e.id, { ...base, title, ...f });
  ids[key] = e.id;
}
const rows = () => [...fakes.notion.pages.values()].filter((p) => !p.in_trash && p.parent.data_source_id === [...fakes.notion.dataSources.values()].find((d) => d.title === PROFILE).id);
const prop = (p, name) => { const v = p.properties[name]; return v?.title?.[0]?.text.content ?? v?.rich_text?.[0]?.text.content ?? v?.select?.name ?? v?.date?.start ?? v?.relation?.map((r) => r.id); };
const write = (updates) => writeFile(path.join(dir, "profile-updates.json"), JSON.stringify({ updates }));

before(async () => {
  fakes = fakeServices();
  dir = await mkdtemp(path.join(tmpdir(), "capture-profile-"));
  await ensureDatabases();
  await item("lamp", "Teal lamp", { tags: ["home", "lighting"], source: "valuelights.co.uk" }, new Date("2026-12-13T20:23:00Z"));
  await item("mug", "Striped mug", { tags: ["home"], why: "Gift idea for Sophie" }, new Date("2026-12-13T21:02:00Z"));
  await item("site", "Greg's site", { kind: "idea", tags: ["web design"], why: "Site design inspiration" }, new Date("2026-12-11T09:00:00Z"));
});
after(() => fakes.restore());

test("the profile list has the rules, recent items without guesses, and counts", async () => {
  const data = await listProfile(dir, { now: NOW });
  assert.match(data.rules, /never used to sell to them or nag them/);
  assert.equal(data.items.length, 3);
  const mug = data.items.find((i) => i.title === "Striped mug");
  assert.equal(mug.why, "Gift idea for Sophie");
  assert.equal(mug.weekday, "Sunday");
  assert.equal(mug.hour, 21);
  assert.ok(!JSON.stringify(data.items).includes("A guess"), "guesses aren't evidence");
  assert.deepEqual(data.stats.byTag[0], ["home", 2]);
  assert.deepEqual(data.stats.byTimeOfDay[0], ["evening (18–24)", 2]);
  assert.ok(data.updatesSchema.properties.updates);
});

test("new inferences are written with their evidence and dates", async () => {
  await write([
    { id: null, statement: "Drawn to bold colour in homeware", kind: "Preference", confidence: "Low", basis: "A teal lamp and a striped mug in one evening", evidence: [ids.lamp, ids.mug] },
    { id: null, statement: "Sophie: gift ideas", kind: "Person", confidence: "High", basis: "Their own words", evidence: [ids.mug] },
    { id: null, statement: "Made up", kind: "Interest", confidence: "Low", basis: "nothing", evidence: ["f".repeat(32)] },
  ]);
  const report = await applyProfile(dir, { now: NOW });
  assert.deepEqual(report.map((r) => r.ok), [true, true, false]);
  assert.match(report[2].reason, /none of its evidence/);
  const colour = rows().find((r) => prop(r, "Inference") === "Drawn to bold colour in homeware");
  assert.equal(prop(colour, "Status"), INFERENCE.current);
  assert.deepEqual(prop(colour, "Evidence"), [ids.lamp, ids.mug]);
  assert.equal(prop(colour, "First seen"), "2026-12-13");
  // The filing log says what changed.
  const logPage = fakes.notion.blocks.get(PARENT).find((b) => b.type === "child_page" && b.child_page.title === "Filing log");
  const log = fakes.notion.blocks.get(logPage.id);
  assert.match(log[1].heading_3.rich_text[0].text.content, / · profile$/);
  assert.equal(log[2].bulleted_list_item.rich_text[0].text.content, "New: ");
});

test("the person's word stands: Wrong is left alone, corrections and confirmations keep their wording", async () => {
  const colour = rows().find((r) => prop(r, "Inference") === "Drawn to bold colour in homeware");
  const sophie = rows().find((r) => prop(r, "Inference") === "Sophie: gift ideas");
  colour.properties.Status = { select: { name: INFERENCE.wrong } };
  sophie.properties["Your correction"] = { rich_text: [{ type: "text", text: { content: "Sophie is my sister" } }] };
  await listProfile(dir, { now: NOW });
  await write([
    { id: colour.id, statement: "Loves bold colour", kind: "Preference", confidence: "High", basis: "More of it", evidence: [ids.lamp] },
    { id: sophie.id, statement: "Sophie: birthday gifts", kind: "Person", confidence: "High", basis: "x", evidence: [ids.mug, ids.site] },
  ]);
  const report = await applyProfile(dir, { now: NOW });
  assert.match(report[0].reason, /marked Wrong/);
  assert.equal(prop(colour, "Inference"), "Drawn to bold colour in homeware");
  assert.equal(prop(sophie, "Inference"), "Sophie: gift ideas", "a corrected inference keeps its wording");
  assert.equal(prop(sophie, "Evidence").length, 2, "but gains evidence");
  // Filing hears the person's word.
  const known = await profileForFiling();
  assert.ok(known.some((k) => k.correction === "Sophie is my sister"));
  assert.ok(known.some((k) => k.status === INFERENCE.wrong));
});

test("inferences nothing supports any more fade, then retire; confirmed ones don't", async () => {
  await write([]);
  const sophie = rows().find((r) => prop(r, "Inference") === "Sophie: gift ideas");
  sophie.properties["Your correction"] = { rich_text: [] };
  const later = new Date("2027-03-01T21:00:00Z");
  await applyProfile(dir, { now: later });
  assert.equal(prop(sophie, "Status"), INFERENCE.fading);
  await applyProfile(dir, { now: new Date("2027-05-01T21:00:00Z") });
  assert.equal(prop(sophie, "Status"), INFERENCE.retired);
  const wrong = rows().find((r) => prop(r, "Status") === INFERENCE.wrong);
  assert.ok(wrong, "the person's Wrong stays");
  const data = await listProfile(dir, { now: later });
  assert.ok(!data.inferences.some((i) => i.status === INFERENCE.retired), "retired ones aren't listed");
});
