// Batch filing, run by a scheduled Claude Code task (see BATCH.md).
//
//   npm run batch:list    writes .batch/batch.json: the items waiting to be filed, the
//                         filing rules, the collections, and each item's image or PDF
//   npm run batch:apply   reads .batch/filings.json (written by Claude) and files each
//                         item in Notion
//
// The judgement happens in between, in the Claude Code session. Everything that talks
// to Notion is the same code the bot uses.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AREAS, KIND_LABELS, localDate, sessionLabel } from "./config.mjs";
import { Filing, FILING_RULES } from "./rules.mjs";
import { corrections, itemsFromMessages, listCollections, logRun, readEntry, sessionItems, STATUS, unsortedItems, waitingItems } from "./notion.mjs";
import { applyFiling, possibleMatches } from "./filing.mjs";
import { refreshBriefing } from "./digest.mjs";
import { profileForFiling } from "./profile.mjs";

const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf" };
let download = async (src) => new Uint8Array(await (await fetch(src, { signal: AbortSignal.timeout(30000) })).arrayBuffer());
export function setBatchDownloadForTests(fn) { download = fn; }

const weekday = (localIso) => (localIso ? new Date(`${localIso.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" }) : null);

const DETAILS_CHARS = 4000;

export const FilingsFile = z.object({
  filings: z.array(z.object({ id: z.string(), filing: z.unknown() })),
});

// Gathers everything Claude needs to file the waiting items.
export async function listBatch(dir, { limit = 25 } = {}) {
  await mkdir(path.join(dir, "files"), { recursive: true });
  const ids = await waitingItems(limit);
  const items = [];
  for (const id of ids) {
    const saved = await readEntry(id);
    let file = null;
    if (saved.file && EXT[saved.file.mime]) {
      const local = path.join(dir, "files", `${id}.${EXT[saved.file.mime]}`);
      try {
        await writeFile(local, await download(saved.file.src));
        file = { path: local, mime: saved.file.mime };
      } catch (e) {
        file = { error: `couldn't download: ${e.message}`, mime: saved.file.mime };
      }
    } else if (saved.file) {
      file = { mime: saved.file.mime, name: saved.file.name, note: "This kind of file can't be read; file it from its name and the message." };
    }
    const session = saved.session ? await sessionItems(saved.session, { exclude: [id] }).catch(() => []) : [];
    const siblings = saved.telegram ? new Set((await itemsFromMessages([saved.telegram.messageId]).catch(() => [])).map((x) => x.id)) : new Set();
    siblings.delete(id);
    items.push({
      id,
      sent: saved.sent,
      sentWeekday: weekday(saved.sent),
      message: saved.text,
      comment: saved.comment,
      link: saved.url,
      forwardedFrom: saved.from,
      notes: saved.notes,
      // Enough of the page to file it; the rest stays in Notion.
      pageDetails: saved.details ? saved.details.slice(0, DETAILS_CHARS) : null,
      place: saved.place,
      file,
      sentWith: session.filter((s) => siblings.has(s.id)).map((s) => ({ title: s.title, summary: s.summary })),
      sameSession: session.filter((s) => !siblings.has(s.id)).map((s) => ({ title: s.title, summary: s.summary })),
      // Earlier items a short note may be an update on; see "Updates" in the rules.
      possibleMatches: await possibleMatches({ id, text: saved.text, link: saved.url, file: saved.file }).catch(() => []),
    });
  }
  const batch = {
    today: localDate(),
    howTo: "File each item following `rules`, and write filings.json next to this file. Each filing must match `filingSchema`. Resolve relative dates (\"Friday\") against the item's own `sent` date, not today. `profile` is what's known about the person: use it for collections and guesses. `corrections` are items they refiled by hand: file similar items the way they did. An item with `possibleMatches` may be an update on one of them: set `about` only as the rules say. Their corrections and anything marked \"Confirmed by you\" or \"Wrong\" are their own word.",
    rules: FILING_RULES,
    filingSchema: z.toJSONSchema(Filing),
    collections: await listCollections(),
    profile: await profileForFiling().catch(() => []),
    corrections: await corrections(40).catch(() => []),
    recentUnsorted: (await unsortedItems({ limit: 30 })).map((u) => ({ ...u, summary: u.summary?.slice(0, 160) ?? null })),
    items,
  };
  await writeFile(path.join(dir, "batch.json"), JSON.stringify(batch, null, 2));
  return batch;
}

// Files each item with the filing Claude wrote. A filing that doesn't match the schema
// is reported and the item stays "To file" for the next batch.
export async function applyBatch(dir) {
  const batch = JSON.parse(await readFile(path.join(dir, "batch.json"), "utf8"));
  const { filings } = FilingsFile.parse(JSON.parse(await readFile(path.join(dir, "filings.json"), "utf8")));
  const files = new Map(batch.items.map((i) => [i.id, i.file]));
  const matches = new Map(batch.items.map((i) => [i.id, i.possibleMatches ?? []]));
  const report = [];
  for (const { id: rawId, filing } of filings) {
    const id = rawId.replace(/-/g, "");
    const parsed = Filing.safeParse(filing);
    if (!parsed.success) { report.push({ id, ok: false, reason: `filing doesn't match the schema: ${z.prettifyError(parsed.error)}` }); continue; }
    try {
      const saved = await readEntry(id);
      if (saved.status !== STATUS.toFile) { report.push({ id, ok: false, skipped: true, reason: `already handled: its status is now ${saved.status}` }); continue; }
      const f = files.get(id);
      const local = f?.path && f.mime.startsWith("image/") && existsSync(f.path) ? { bytes: new Uint8Array(await readFile(f.path)), mime: f.mime, name: path.basename(f.path) } : null;
      const result = await applyFiling({ id, input: { text: saved.text } }, parsed.data, { collections: await listCollections(), cover: saved.cover, file: local, matches: matches.get(id) ?? [] });
      if (result.update) { report.push({ id, ok: true, title: parsed.data.title, update: { id: result.update.target.id, title: result.update.target.title, archived: result.update.archived } }); continue; }
      report.push({ id, ok: true, title: parsed.data.title, category: KIND_LABELS[parsed.data.kind], area: AREAS[parsed.data.area], collection: result.collection ? `${result.collection.name}${result.collection.created ? " (new)" : ""}` : null });
    } catch (e) {
      report.push({ id, ok: false, reason: e.message });
    }
  }
  if (report.some((r) => !r.skipped)) await logRun(...recap(report)).catch((e) => console.warn("Couldn't write the filing log:", e.message));
  await refreshBriefing().catch((e) => console.warn("Couldn't update the briefing:", e.message));
  return report;
}

// A short recap of a run for the filing log: what each item became, and what wasn't filed.
export function recap(report, when = new Date()) {
  const filed = report.filter((r) => r.ok);
  const failed = report.filter((r) => !r.ok && !r.skipped);
  const heading = [sessionLabel(when), `${filed.length} filed`, ...(failed.length ? [`${failed.length} not filed`] : [])].join(" · ");
  const lines = [
    ...filed.map((r) => r.update
      ? [{ mention: r.id }, ` → noted on `, { mention: r.update.id }, ...(r.update.archived ? [", which is now archived"] : [])]
      : [{ mention: r.id }, ` → ${[r.category, r.area, r.collection].filter(Boolean).join(" · ")}`]),
    ...failed.map((r) => ["Not filed: ", { mention: r.id }, ` (${String(r.reason).split("\n")[0].slice(0, 160)})`]),
  ];
  return [heading, lines];
}

// Command line.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("uncaughtException", (e) => {
    console.error(`Batch filing stopped: ${e.cause?.message ?? e.message}`);
    if (/fetch failed|403|unauthorized|token/i.test(`${e.message} ${e.cause?.message ?? ""}`)) {
      console.error("Check that this cloud environment has the Notion network secret for api.notion.com, and that NOTION_PAGE_ID is set.");
    }
    process.exit(1);
  });
  const [command] = process.argv.slice(2);
  const dir = path.resolve(process.env.CAPTURE_BATCH_DIR ?? ".batch");
  if (command === "list") {
    const batch = await listBatch(dir);
    console.log(batch.items.length
      ? `${batch.items.length} item(s) waiting. Read ${path.join(dir, "batch.json")} (and any files it lists), then write ${path.join(dir, "filings.json")}.`
      : "Nothing waiting to be filed.");
  } else if (command === "apply") {
    const report = await applyBatch(dir);
    for (const r of report) console.log(r.ok ? (r.update ? `Update ${r.id}: noted on “${r.update.title}”${r.update.archived ? ", archived" : ""}` : `Filed ${r.id}: ${r.title}${r.collection ? ` → ${r.collection}` : ""}`) : `${r.skipped ? "Skipped" : "Not filed"} ${r.id}: ${r.reason}`);
    const failed = report.filter((r) => !r.ok && !r.skipped).length;
    console.log(`${report.filter((r) => r.ok).length} filed, ${failed} not filed, ${report.filter((r) => r.skipped).length} skipped.`);
    if (failed) process.exitCode = 1;
  } else {
    console.log("Usage: node tools/capture/src/batch.mjs list|apply");
    process.exitCode = 2;
  }
}
