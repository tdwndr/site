// The profile: a living set of inferences about the person, built from what they save
// and when. Run by the batch task after filing (see BATCH.md):
//
//   npm run profile:list    (Saturdays, or with --now) writes .batch/profile.json: the current inferences, the
//                           person's corrections, recent items and simple counts
//   npm run profile:apply   reads .batch/profile-updates.json (written by Claude) and
//                           updates the Profile database in Notion
//
// Quiet, but never hidden: nothing is sent anywhere. The Profile database is on the
// Capture page, to read, correct or delete from at any time.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { config, localDate, sessionLabel, weeklyDue } from "./config.mjs";
import { CONFIDENCE, corrections, ensureDatabases, INFERENCE, listCollections, logRun, notion, plain, PROFILE_KINDS, STATUS, text } from "./notion.mjs";

const DAY = 864e5;
const FADE_AFTER_DAYS = 45;
const RETIRE_AFTER_DAYS = 120;
const LOOKBACK_DAYS = 120;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const norm = (id) => String(id).replace(/-/g, "");

export const PROFILE_RULES = `This keeps a quiet profile of one person, built from what they save and when. It helps file, summarise and resurface their things better. It is never used to sell to them or nag them, and nothing in it is sent anywhere: they read it in Notion when they choose.

Update the profile from the items listed. Each inference is one short, plain sentence about them, in the third person without a name ("Saves a lot of independent shops' products", "Interested in personal website design", "Sophie: gift ideas", "Saves in bursts on Sunday evenings").

Kinds:
- Interest: topics they keep coming back to, and how that shifts ("Saving more about running since October").
- Preference: tastes shown across several items ("Likes bold colour in homeware", "Mid-century design").
- Habit: when and how they save ("Saves shopping finds late in the evening", "Rarely marks reading as done").
- Project: something ongoing that several items serve.
- Person: someone who comes up in their own words, and only how they relate to what was saved ("Sophie: gift ideas"). Never infer anything else about other people.
- Work theme: work topics they return to.

Evidence:
- Every inference lists the ids of the items it rests on, from \`items\`. Prefer two or more. An inference from a single item is Low confidence, unless their own words state it outright.
- confidence: Low (one or two items, or a weak pattern), Medium (a clear pattern), High (a strong, repeated pattern or their own words).
- basis: one line saying what the evidence shows, for example "4 of 6 shop links in two weeks were independent homeware brands".
- Their own words (comment, why) are the strongest evidence, and so are their corrections: an item they moved to another category, area or collection shows how they think about it. Never use the filing's guesses as evidence.
- Habits come from \`stats\` and the items' sent times, not from guesswork.

Keeping it current:
- Update an existing inference (give its id) when new items support or sharpen it. Keep its wording stable unless it has really changed.
- Add a new inference only when nothing existing covers it. Don't restate an existing one in other words.
- Leave out anything that isn't supported. Fewer, truer inferences are better than many weak ones. Inferences that stop being supported fade by themselves; don't delete or weaken them just because today's items don't mention them.
- Inferences marked "Confirmed by you" or "Wrong", and every "correction", are the person's own word. They beat any inference. Never contradict them, never re-add something marked Wrong in other words, and read each correction as fact.

Care:
- Health, money, relationships and beliefs: record only what they saved, as plain fact ("Saved two articles on sleep"), never a judgement or a diagnosis.
- Plain British English, calm and specific. No flattery, no emoji, no marketing language.`;

export const ProfileUpdates = z.object({
  updates: z.array(z.object({
    id: z.string().nullable(),
    statement: z.string().min(3).max(200),
    kind: z.enum(PROFILE_KINDS),
    confidence: z.enum(CONFIDENCE),
    basis: z.string().max(300),
    evidence: z.array(z.string()).min(1),
  })),
});

async function queryAll(params, limit = 500) {
  const out = [];
  let cursor;
  do {
    const res = await notion().dataSources.query({ ...params, start_cursor: cursor, page_size: 100 });
    out.push(...res.results.filter((p) => !p.in_trash));
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor && out.length < limit);
  return out;
}

const dateOnly = (d) => d?.date?.start?.slice(0, 10) ?? null;

export async function readInferences() {
  const { profile } = await ensureDatabases();
  const pages = await queryAll({ data_source_id: profile.ds });
  return pages.map((p) => {
    const P = p.properties;
    return {
      id: norm(p.id),
      url: p.url,
      statement: plain(P.Inference),
      kind: P.Kind?.select?.name ?? null,
      confidence: P.Confidence?.select?.name ?? null,
      status: P.Status?.select?.name ?? INFERENCE.current,
      basis: plain(P.Basis) || null,
      correction: plain(P["Your correction"]) || null,
      firstSeen: dateOnly(P["First seen"]),
      lastSeen: dateOnly(P["Last seen"]),
      evidence: (P.Evidence?.relation ?? []).map((r) => norm(r.id)),
    };
  });
}

// What the profile and filing get to see of each recent item. Guesses are left out:
// they're inferences already, not evidence.
export async function recentItems(now = new Date()) {
  const { items } = await ensureDatabases();
  const since = new Date(+now - LOOKBACK_DAYS * DAY).toISOString();
  const pages = await queryAll({
    data_source_id: items.ds,
    filter: { timestamp: "created_time", created_time: { on_or_after: since } },
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
  });
  const names = new Map((await listCollections().catch(() => [])).map((c) => [c.id, c.name]));
  const filed = new Set([STATUS.inbox, STATUS.done]);
  return pages.filter((p) => filed.has(p.properties.Status?.select?.name)).map((p) => {
    const P = p.properties;
    const sent = P.Sent?.date?.start ?? p.created_time;
    const local = new Date(sent);
    return {
      id: norm(p.id),
      title: plain(P.Name),
      category: P.Category?.select?.name ?? null,
      area: P.Area?.select?.name ?? null,
      collection: (P.Collection?.relation ?? []).map((r) => names.get(norm(r.id))).filter(Boolean)[0] ?? null,
      tags: (P.Tags?.multi_select ?? []).map((t) => t.name),
      why: plain(P.Why) || null,
      comment: plain(P.Comment) || null,
      source: plain(P.Source) || null,
      offer: plain(P.Offer) || null,
      done: P.Status?.select?.name === STATUS.done,
      sent: sent.slice(0, 16),
      weekday: local.toLocaleDateString("en-GB", { weekday: "long", timeZone: config.timezone }),
      hour: Number(local.toLocaleTimeString("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: config.timezone })),
    };
  });
}

// Simple counts, so habits rest on numbers rather than impressions.
export function stats(items) {
  const count = (key) => Object.entries(items.reduce((m, i) => { const k = key(i); if (k != null) m[k] = (m[k] ?? 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]);
  const part = (h) => (h < 6 ? "night (0–6)" : h < 12 ? "morning (6–12)" : h < 18 ? "afternoon (12–18)" : "evening (18–24)");
  return {
    items: items.length,
    firstSent: items[0]?.sent ?? null,
    lastSent: items.at(-1)?.sent ?? null,
    byCategory: count((i) => i.category),
    byArea: count((i) => i.area),
    byWeekday: count((i) => i.weekday),
    byTimeOfDay: count((i) => part(i.hour)),
    bySource: count((i) => i.source).slice(0, 15),
    byTag: Object.entries(items.flatMap((i) => i.tags).reduce((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).slice(0, 25),
    markedDone: items.filter((i) => i.done).length,
  };
}

export async function listProfile(dir, { now = new Date() } = {}) {
  await mkdir(dir, { recursive: true });
  const [inferences, items] = await Promise.all([readInferences(), recentItems(now)]);
  const data = {
    today: localDate(now),
    howTo: "Update the profile following `rules`, using `items` and `stats` as evidence. Write profile-updates.json next to this file, matching `updatesSchema`. Give an existing inference's `id` to update it, or null for a new one. Leave out anything with no change.",
    rules: PROFILE_RULES,
    updatesSchema: z.toJSONSchema(ProfileUpdates),
    inferences: inferences.filter((i) => i.status !== INFERENCE.retired),
    items,
    stats: stats(items),
    // Items they refiled by hand: their own word on what things are.
    corrections: await corrections(40).catch(() => []),
  };
  await writeFile(path.join(dir, "profile.json"), JSON.stringify(data, null, 2));
  return data;
}

// What filing gets to know about the person: current inferences, and their own word.
export async function profileForFiling() {
  const all = await readInferences();
  return all
    .filter((i) => i.status === INFERENCE.current || i.status === INFERENCE.confirmed || i.status === INFERENCE.wrong || i.correction)
    .map((i) => ({ kind: i.kind, statement: i.statement, status: i.status, ...(i.correction ? { correction: i.correction } : {}) }));
}

const props = (u, dates) => ({
  Inference: { title: text(u.statement, 200) },
  Kind: { select: { name: u.kind } },
  Confidence: { select: { name: u.confidence } },
  Basis: { rich_text: text(u.basis) },
  ...(dates.first ? { "First seen": { date: { start: dates.first } } } : {}),
  ...(dates.last ? { "Last seen": { date: { start: dates.last } } } : {}),
});

// Writes Claude's updates to Notion. The person's own word ("Confirmed by you", "Wrong",
// a correction) is never overwritten. Then inferences nothing has supported lately fade.
export async function applyProfile(dir, { now = new Date() } = {}) {
  const data = JSON.parse(await readFile(path.join(dir, "profile.json"), "utf8"));
  const { updates } = ProfileUpdates.parse(JSON.parse(await readFile(path.join(dir, "profile-updates.json"), "utf8")));
  const { profile } = await ensureDatabases();
  const n = notion();
  const sentById = new Map(data.items.map((i) => [i.id, i.sent.slice(0, 10)]));
  const existing = new Map((await readInferences()).map((i) => [i.id, i]));
  const report = [];
  const touched = new Set();

  for (const u of updates) {
    const evidence = [...new Set(u.evidence.map(norm))].filter((id) => sentById.has(id));
    if (!evidence.length) { report.push({ ok: false, statement: u.statement, reason: "none of its evidence is in the recent items" }); continue; }
    const seen = evidence.map((id) => sentById.get(id)).sort();
    if (u.id) {
      const row = existing.get(norm(u.id));
      if (!row) { report.push({ ok: false, statement: u.statement, reason: "no inference has that id" }); continue; }
      touched.add(row.id);
      if (row.status === INFERENCE.wrong) { report.push({ ok: false, id: row.id, statement: row.statement, reason: "marked Wrong, so left alone" }); continue; }
      const allEvidence = [...new Set([...row.evidence, ...evidence])].slice(-100);
      const dates = { first: [row.firstSeen, seen[0]].filter(Boolean).sort()[0], last: [row.lastSeen, seen.at(-1)].filter(Boolean).sort().at(-1) };
      // Confirmed or corrected: only the evidence and dates move. Their wording stands.
      const theirs = row.status === INFERENCE.confirmed || row.correction;
      const properties = theirs
        ? { "Last seen": { date: { start: dates.last } } }
        : { ...props(u, dates), Status: { select: { name: INFERENCE.current } } };
      if (profile.properties.Evidence) properties.Evidence = { relation: allEvidence.map((id) => ({ id })) };
      await n.pages.update({ page_id: row.id, properties });
      report.push({ ok: true, id: row.id, statement: theirs ? row.statement : u.statement, change: "updated" });
    } else {
      const page = await n.pages.create({
        parent: { data_source_id: profile.ds },
        properties: {
          ...props(u, { first: seen[0], last: seen.at(-1) }),
          Status: { select: { name: INFERENCE.current } },
          ...(profile.properties.Evidence ? { Evidence: { relation: evidence.slice(0, 100).map((id) => ({ id })) } } : {}),
        },
      });
      report.push({ ok: true, id: norm(page.id), statement: u.statement, change: "new" });
    }
  }

  // Fading: anything not seen for a while, unless the person confirmed it.
  const today = localDate(now).iso;
  for (const row of existing.values()) {
    if (touched.has(row.id) || !row.lastSeen) continue;
    const next = row.status === INFERENCE.current && row.lastSeen < addDays(today, -FADE_AFTER_DAYS) ? INFERENCE.fading
      : row.status === INFERENCE.fading && row.lastSeen < addDays(today, -RETIRE_AFTER_DAYS) ? INFERENCE.retired : null;
    if (!next) continue;
    await n.pages.update({ page_id: row.id, properties: { Status: { select: { name: next } } } });
    report.push({ ok: true, id: row.id, statement: row.statement, change: next.toLowerCase() });
  }

  const changed = report.filter((r) => r.ok);
  if (changed.length) {
    const lines = changed.map((r) => [`${r.change[0].toUpperCase()}${r.change.slice(1)}: `, { mention: r.id }]);
    await logRun(`${sessionLabel(now)} · profile`, lines).catch((e) => console.warn("Couldn't write the filing log:", e.message));
  }
  return report;
}

// Command line.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("uncaughtException", (e) => { console.error(`Profile update stopped: ${e.cause?.message ?? e.message}`); process.exit(1); });
  const [command] = process.argv.slice(2);
  const dir = path.resolve(process.env.CAPTURE_BATCH_DIR ?? ".batch");
  if (command === "list" && !weeklyDue()) {
    console.log("The profile is updated on Saturdays. Nothing to do today.");
  } else if (command === "list") {
    const data = await listProfile(dir);
    console.log(`${data.inferences.length} inference(s), ${data.items.length} recent item(s). Read ${path.join(dir, "profile.json")}, then write ${path.join(dir, "profile-updates.json")}.`);
  } else if (command === "apply") {
    const report = await applyProfile(dir);
    for (const r of report) console.log(r.ok ? `${r.change}: ${r.statement}` : `Not changed: ${r.statement} (${r.reason})`);
    console.log(`${report.filter((r) => r.ok).length} change(s), ${report.filter((r) => !r.ok).length} left alone.`);
  } else {
    console.log("Usage: node tools/capture/src/profile.mjs list|apply");
    process.exitCode = 2;
  }
}
