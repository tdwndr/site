// Keeping the structure tidy: collection summaries kept current, older items moved into
// a better home straight away, patterns in what's been saved noted, and bigger changes (merging, splitting, renaming or
// retiring collections, removing duplicates) suggested rather than made. A suggestion is made once approved, with a
// tap in Telegram or by setting its Status to Approved in Notion.
//
// Run by the batch task on Saturdays, so suggestions are ready for Sunday's message:
//
//   npm run review:list    writes .batch/review.json: collections with their items,
//                          older unsorted items, likely duplicates, earlier suggestions
//   npm run review:apply   reads .batch/review-updates.json (written by Claude): updates
//                          summaries and records new suggestions
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AREAS, localDate, sessionLabel, weeklyDue } from "./config.mjs";
import {
  addComment, COLLECTION_STATUS, createCollection, ensureDatabases, logRun, notion, plain, readEntry, setCollection,
  queryAll as queryPages, STATUS, SUGGESTION_STATUS, text, trash, updateCollection,
} from "./notion.mjs";

const queryAll = (ds, filter, limit) => queryPages(ds, { filter, limit });

const norm = (id) => String(id ?? "").replace(/-/g, "");
const DAY = 864e5;

export const Action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("merge"), from: z.array(z.string()).min(1), into: z.string(), name: z.string().nullable() }),
  z.object({ type: z.literal("rename"), collection: z.string(), name: z.string().min(1).max(80) }),
  z.object({ type: z.literal("retire"), collection: z.string() }),
  z.object({ type: z.literal("move"), items: z.array(z.string()).min(1).max(30), into: z.string() }),
  z.object({ type: z.literal("new"), name: z.string().min(1).max(80), area: z.enum(["personal", "work"]), summary: z.string(), items: z.array(z.string()).min(2).max(30) }),
  z.object({ type: z.literal("duplicate"), keep: z.string(), remove: z.array(z.string()).min(1).max(10) }),
  z.object({ type: z.literal("split"), from: z.string(), name: z.string().min(1).max(80), area: z.enum(["personal", "work"]), summary: z.string(), items: z.array(z.string()).min(2).max(30) }),
  // Not a change: something noticed, told once in Sunday's message. `titles` is filled in
  // when it's recorded.
  z.object({ type: z.literal("notice"), items: z.array(z.string()).min(3).max(8), titles: z.array(z.string()).optional() }),
]);

// Small changes are made straight away and logged; big ones wait for approval.
export const SMALL = new Set(["move", "new"]);
const MAX_NOTICES = 2;

export const ReviewUpdates = z.object({
  summaries: z.array(z.object({ collection: z.string(), summary: z.string().min(3).max(400) })),
  suggestions: z.array(z.object({ title: z.string().min(3).max(120), reason: z.string().max(300), action: Action })),
});

export const REVIEW_RULES = `This keeps one person's saved things tidy, without them having to organise anything. Look over their collections and older items, and:

1. Summaries: for any collection whose summary no longer describes what it holds, write a new one: one or two plain sentences about what's in it now and what it's for, naming the standouts where that helps ("The best five so far: …"). Leave out collections whose summary is still right.

2. Changes, as "suggestions". Two kinds:

Small changes, made straight away and logged:
- move: older unsorted items that clearly belong in an existing collection.
- new: two or more older unsorted items that share a lasting theme no collection covers.

Big changes, shown to the person and made only if they approve:
- merge: two or more collections about the same thing ("from" go into "into"; "name" renames the result, or null).
- split: a collection that has grown into two themes. "items" (from that collection) move to a new collection called "name".
- rename: a collection whose name no longer fits what it holds.
- retire: a collection that has gone quiet and served its purpose (a trip that's happened, an event that's passed). Retiring hides it; nothing is deleted.
- duplicate: the same thing saved more than once ("keep" the fuller one).

3. Noticed, as "suggestions" with action "notice": when they've saved three or more similar things lately (look at "recent" first), a short note that helps them see the pattern or choose. The title is the note itself, up to 120 characters, and the reason says what it's based on. For example: "Three desk lamps saved in two weeks. The Anglepoise is the cheapest at £95; the other two are brass." Use only what the items say: no prices, sizes or opinions that aren't in them. At most two, and only for a real pattern.

Rules:
- At most five changes in all, plus up to two notes. None is fine, and usually right.
- Never repeat a suggestion that's waiting or that they declined, in any wording.
- Only use ids from this file. Never suggest anything that deletes their words: duplicates keep every comment.
- Titles say the change plainly, in sentence case: "Merge “Type design” into “Typography”". Reasons say what the evidence shows in a few words: "Both hold font specimens; 3 items each".
- Plain British English. No emoji.`;

const itemBrief = (p) => ({
  id: norm(p.id),
  title: plain(p.properties.Name),
  category: p.properties.Category?.select?.name ?? null,
  summary: plain(p.properties.Summary).slice(0, 200) || null,
  comment: plain(p.properties.Comment) || null,
  link: p.properties.Link?.url ?? null,
  sent: p.properties.Sent?.date?.start?.slice(0, 10) ?? p.created_time.slice(0, 10),
});

export async function readSuggestions() {
  const { suggestions } = await ensureDatabases();
  return (await queryAll(suggestions.ds)).map((p) => {
    let action = null;
    try { action = Action.parse(JSON.parse(plain(p.properties.Action))); } catch {}
    return {
      id: norm(p.id), url: p.url, title: plain(p.properties.Suggestion), reason: plain(p.properties.Reason) || null,
      status: p.properties.Status?.select?.name ?? SUGGESTION_STATUS.waiting, asked: p.properties.Asked?.date?.start ?? null, action,
    };
  });
}

// The same link, or the same title from the same site, saved more than once.
export function likelyDuplicates(items) {
  const groups = new Map();
  const key = (i) => (i.link ? `l:${i.link.replace(/^https?:\/\/(www\.)?/, "").replace(/[/#?]+$/, "")}` : null);
  const host = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
  const tkey = (i) => (i.title && i.title.length > 8 ? `t:${i.title.toLowerCase().trim()}|${i.link ? host(i.link) : ""}` : null);
  for (const i of items) {
    for (const k of [key(i), tkey(i)].filter(Boolean)) groups.set(k, [...(groups.get(k) ?? []), i.id]);
  }
  const seen = new Set();
  const out = [];
  for (const ids of groups.values()) {
    const unique = [...new Set(ids)];
    const sig = unique.sort().join(",");
    if (unique.length > 1 && !seen.has(sig)) { seen.add(sig); out.push(unique); }
  }
  return out;
}

export async function listReview(dir, { now = new Date() } = {}) {
  await mkdir(dir, { recursive: true });
  const { items, collections } = await ensureDatabases();
  const cols = await queryAll(collections.ds, { property: "Status", select: { does_not_equal: COLLECTION_STATUS.retired } });
  const filed = await queryAll(items.ds, { or: [{ property: "Status", select: { equals: STATUS.inbox } }, { property: "Status", select: { equals: STATUS.done } }] }, 1000);
  const byCollection = new Map();
  const unsorted = [];
  for (const p of filed) {
    const c = norm(p.properties.Collection?.relation?.[0]?.id);
    if (c) byCollection.set(c, [...(byCollection.get(c) ?? []), p]);
    else unsorted.push(p);
  }
  const all = filed.map(itemBrief);
  const earlier = await readSuggestions();
  const data = {
    today: localDate(now),
    howTo: "Follow `rules`. Write review-updates.json next to this file, matching `updatesSchema`. Write { \"summaries\": [], \"suggestions\": [] } if nothing needs changing.",
    rules: REVIEW_RULES,
    updatesSchema: z.toJSONSchema(ReviewUpdates),
    collections: cols.map((c) => {
      const members = (byCollection.get(norm(c.id)) ?? []).map(itemBrief).sort((a, b) => b.sent.localeCompare(a.sent));
      return {
        id: norm(c.id), name: plain(c.properties.Name), area: c.properties.Area?.select?.name ?? AREAS.personal,
        summary: plain(c.properties.Summary) || null, itemCount: members.length,
        lastAdded: members[0]?.sent ?? null, items: members.slice(0, 40),
      };
    }),
    // Everything saved in the last fortnight: where a pattern shows first.
    recent: all.filter((i) => Date.parse(i.sent) >= +now - 14 * DAY).sort((a, b) => b.sent.localeCompare(a.sent)).slice(0, 80),
    // Older items with no collection, the newest 150: candidates to move or group.
    unsorted: unsorted.map(itemBrief).filter((i) => Date.parse(i.sent) < +now - 3 * DAY).sort((a, b) => b.sent.localeCompare(a.sent)).slice(0, 150),
    likelyDuplicates: likelyDuplicates(all).map((ids) => ids.map((id) => all.find((i) => i.id === id))),
    earlierSuggestions: earlier.filter((s) => s.status !== SUGGESTION_STATUS.done).map(({ title, status, action }) => ({ title, status, action })),
  };
  await writeFile(path.join(dir, "review.json"), JSON.stringify(data, null, 2));
  return data;
}

const sameAction = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(a) {
  if (!a) return null;
  const sorted = (xs) => [...xs].map(norm).sort();
  switch (a.type) {
    case "merge": return { type: a.type, from: sorted(a.from), into: norm(a.into) };
    case "move": return { type: a.type, items: sorted(a.items), into: norm(a.into) };
    case "new": return { type: a.type, items: sorted(a.items) };
    case "duplicate": return { type: a.type, ids: sorted([a.keep, ...a.remove]) };
    case "split": case "notice": return { type: a.type, items: sorted(a.items) };
    default: return { type: a.type, collection: norm(a.collection) };
  }
}

// Ids an action refers to, by what they must be.
function refs(a) {
  switch (a.type) {
    case "merge": return { collections: [...a.from, a.into], items: [] };
    case "rename": case "retire": return { collections: [a.collection], items: [] };
    case "move": return { collections: [a.into], items: a.items };
    case "new": return { collections: [], items: a.items };
    case "duplicate": return { collections: [], items: [a.keep, ...a.remove] };
    case "split": return { collections: [a.from], items: a.items };
    case "notice": return { collections: [], items: a.items };
  }
}

export async function applyReview(dir, { now = new Date(), max = 5 } = {}) {
  const data = JSON.parse(await readFile(path.join(dir, "review.json"), "utf8"));
  const updates = ReviewUpdates.parse(JSON.parse(await readFile(path.join(dir, "review-updates.json"), "utf8")));
  const { suggestions } = await ensureDatabases();
  const collectionIds = new Set(data.collections.map((c) => c.id));
  const known = [...data.collections.flatMap((c) => c.items), ...data.unsorted, ...(data.recent ?? []), ...data.likelyDuplicates.flat()];
  const titles = new Map(known.map((i) => [i.id, i.title]));
  const report = [];
  const log = [];

  for (const s of updates.summaries) {
    const id = norm(s.collection);
    if (!collectionIds.has(id)) { report.push({ ok: false, what: `summary for ${s.collection}`, reason: "no such collection" }); continue; }
    await updateCollection(id, { summary: s.summary });
    report.push({ ok: true, what: `Summary updated: ${data.collections.find((c) => c.id === id).name}` });
    log.push(["Summary updated: ", { mention: id }]);
  }

  const earlier = await readSuggestions();
  let added = 0;
  let noticed = 0;
  for (const s of updates.suggestions) {
    const r = refs(s.action);
    const bad = [...r.collections.filter((x) => !collectionIds.has(norm(x))), ...r.items.filter((x) => !titles.has(norm(x)))];
    if (bad.length) { report.push({ ok: false, what: s.title, reason: `unknown ids: ${bad.join(", ")}` }); continue; }
    if (earlier.some((e) => sameAction(e.action, s.action) && (e.status !== SUGGESTION_STATUS.done || SMALL.has(s.action.type) || s.action.type === "notice"))) { report.push({ ok: false, what: s.title, reason: "already suggested" }); continue; }
    const notice = s.action.type === "notice";
    if (notice ? noticed >= MAX_NOTICES : added >= max) { report.push({ ok: false, what: s.title, reason: `more than ${notice ? MAX_NOTICES : max} at once` }); continue; }
    if (notice) s.action.titles = s.action.items.map((x) => titles.get(norm(x)));
    const small = SMALL.has(s.action.type);
    let done = null;
    if (small) {
      try { done = await perform(s.action); } catch (e) { report.push({ ok: false, what: s.title, reason: e.message }); continue; }
    }
    // Small changes are recorded as done, so they're never suggested again and can be traced.
    const page = await notion().pages.create({
      parent: { data_source_id: suggestions.ds },
      properties: {
        Suggestion: { title: text(s.title, 200) },
        Status: { select: { name: small ? SUGGESTION_STATUS.done : SUGGESTION_STATUS.waiting } },
        Reason: { rich_text: text(s.reason) },
        Action: { rich_text: text(JSON.stringify(s.action)) },
      },
    });
    if (notice) noticed++; else added++;
    earlier.push({ action: s.action, status: small ? SUGGESTION_STATUS.done : SUGGESTION_STATUS.waiting });
    const verb = small ? "Done" : notice ? "Noticed" : "Suggested";
    report.push({ ok: true, what: `${verb}: ${s.title}` });
    log.push([`${verb}: `, { mention: norm(page.id) }, ...(done ? [` (${done})`] : [])]);
  }
  if (log.length) await logRun(`${sessionLabel(now)} · review`, log).catch((e) => console.warn("Couldn't write the filing log:", e.message));
  return report;
}

// ---------- making a change ----------

async function collectionItems(collectionId) {
  const { items } = await ensureDatabases();
  return (await queryAll(items.ds, { property: "Collection", relation: { contains: collectionId } })).map((p) => norm(p.id));
}

const retire = (id) => notion().pages.update({ page_id: id, properties: { Status: { select: { name: COLLECTION_STATUS.retired } } } });
const rename = (id, name) => notion().pages.update({ page_id: id, properties: { Name: { title: text(name, 200) } } });

// Makes the change a suggestion describes. Returns a short description of what changed.
export async function perform(action) {
  const a = Action.parse(action);
  switch (a.type) {
    case "merge": {
      let moved = 0;
      for (const from of a.from.map(norm).filter((x) => x !== norm(a.into))) {
        for (const id of await collectionItems(from)) { await setCollection(id, norm(a.into)); moved++; }
        await retire(from);
      }
      if (a.name) await rename(norm(a.into), a.name);
      return `moved ${moved} item${moved === 1 ? "" : "s"}`;
    }
    case "rename": await rename(norm(a.collection), a.name); return "renamed";
    case "retire": await retire(norm(a.collection)); return "retired";
    case "move": {
      for (const id of a.items) await setCollection(norm(id), norm(a.into));
      return `moved ${a.items.length} item${a.items.length === 1 ? "" : "s"}`;
    }
    case "new": {
      const c = await createCollection({ name: a.name, area: a.area, summary: a.summary });
      for (const id of a.items) await setCollection(norm(id), c.id);
      return `made “${a.name}” with ${a.items.length} items`;
    }
    case "split": {
      const c = await createCollection({ name: a.name, area: a.area, summary: a.summary });
      for (const id of a.items) await setCollection(norm(id), c.id);
      return `moved ${a.items.length} items to “${a.name}”`;
    }
    case "notice": return "noted";
    case "duplicate": {
      const keep = norm(a.keep);
      for (const id of a.remove.map(norm).filter((x) => x !== keep)) {
        // Nothing they wrote is lost: comments and notes move to the one kept.
        const gone = await readEntry(id).catch(() => null);
        const words = [gone?.comment, ...(gone?.notes ?? [])].filter(Boolean);
        for (const w of words) await addComment(keep, w);
        await trash(id);
      }
      return `removed ${a.remove.length} duplicate${a.remove.length === 1 ? "" : "s"}`;
    }
  }
}

const setStatus = (id, status, extra = {}) => notion().pages.update({ page_id: id, properties: { Status: { select: { name: status } }, ...extra } });

// Approves or declines one suggestion. Safe to call twice: only a waiting or approved
// suggestion is acted on.
export async function decide(id, approve) {
  const s = (await readSuggestions()).find((x) => x.id === norm(id));
  if (!s) return { ok: false, message: "That suggestion has gone." };
  if (s.status === SUGGESTION_STATUS.done || s.status === SUGGESTION_STATUS.declined) return { ok: true, message: `Already ${s.status.toLowerCase()}.` };
  if (!approve) { await setStatus(s.id, SUGGESTION_STATUS.declined); return { ok: true, message: "Left as it is." }; }
  try {
    const what = await perform(s.action);
    await setStatus(s.id, SUGGESTION_STATUS.done);
    await logRun(`${sessionLabel(new Date())} · suggestion`, [["Done: ", { mention: s.id }, ` (${what})`]]).catch(() => {});
    return { ok: true, message: `Done: ${what}.` };
  } catch (e) {
    await setStatus(s.id, SUGGESTION_STATUS.failed, { Reason: { rich_text: text(`${s.reason ?? ""} Couldn’t apply: ${e.message}`.trim()) } }).catch(() => {});
    return { ok: false, message: `Couldn’t do that: ${e.message}` };
  }
}

// Suggestions approved in Notion, made by the sweep.
export async function applyApproved() {
  let done = 0;
  for (const s of await readSuggestions()) {
    if (s.status !== SUGGESTION_STATUS.approved) continue;
    await decide(s.id, true);
    done++;
  }
  return done;
}

// Waiting changes, which get buttons, and waiting notes, which are told once.
export async function waitingSuggestions() {
  return (await readSuggestions()).filter((s) => s.status === SUGGESTION_STATUS.waiting && s.action && s.action.type !== "notice");
}
export async function waitingNotices() {
  return (await readSuggestions()).filter((s) => s.status === SUGGESTION_STATUS.waiting && s.action?.type === "notice");
}
export const markNoticed = (id, isoDate) => notion().pages.update({ page_id: id, properties: { Status: { select: { name: SUGGESTION_STATUS.done } }, Asked: { date: { start: isoDate } } } });

export const markAsked = (id, isoDate) => notion().pages.update({ page_id: id, properties: { Asked: { date: { start: isoDate } } } });

// Command line.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("uncaughtException", (e) => { console.error(`Review stopped: ${e.cause?.message ?? e.message}`); process.exit(1); });
  const [command] = process.argv.slice(2);
  const dir = path.resolve(process.env.CAPTURE_BATCH_DIR ?? ".batch");
  if (command === "list") {
    if (!weeklyDue()) {
      console.log("The review runs on Saturdays. Nothing to do today.");
    } else {
      const data = await listReview(dir);
      console.log(`${data.collections.length} collection(s), ${data.unsorted.length} older unsorted item(s), ${data.likelyDuplicates.length} likely duplicate(s). Read ${path.join(dir, "review.json")}, then write ${path.join(dir, "review-updates.json")}.`);
    }
  } else if (command === "apply") {
    const report = await applyReview(dir);
    for (const r of report) console.log(r.ok ? r.what : `Not added: ${r.what} (${r.reason})`);
  } else {
    console.log("Usage: node tools/capture/src/suggest.mjs list [--now]|apply");
    process.exitCode = 2;
  }
}
