// Saves what was shared into Notion straight away, then files it with Claude.
import { fileItem as realFileItem } from "./ai.mjs";
import { extractUrls, fetchLink as realFetchLink } from "./link.mjs";
import { createEntry, fileEntry, markFailed, readEntry, unfinished, uploadBlock } from "./notion.mjs";

let deps = { fileItem: realFileItem, fetchLink: realFetchLink, download: async (src) => new Uint8Array(await (await fetch(src, { signal: AbortSignal.timeout(15000) })).arrayBuffer()) };
export function setFilingDepsForTests(d) { deps = { ...deps, ...d }; }

// A message that is mostly links (every tab in a Safari tab group, say) becomes one
// entry per link. A link with a sentence around it stays as one entry.
export function splitShare(text = "") {
  const urls = [...new Set(extractUrls(text))];
  if (urls.length <= 1) return [{ text: text.trim(), url: urls[0] ?? null }];
  let rest = text;
  for (const u of urls) rest = rest.split(u).join(" ");
  rest = rest.replace(/\s+/g, " ").trim();
  if (rest.length > 60) return [{ text: text.trim(), url: urls[0] }];
  return urls.map((u) => ({ text: rest, url: u }));
}

const working = (text, url, file) => (url ? url : text ? text.slice(0, 80) : file ? (file.mime.startsWith("image/") ? "Photo" : file.name || "File") : "Untitled");

// Returns the Notion entries created, each with what's needed to file it.
export async function save({ text = "", file = null, location = null, forwardedFrom = null }) {
  if (location) text = [text, location.name, location.address, `Location: ${location.lat}, ${location.lng}`].filter(Boolean).join("\n");
  const parts = file ? [{ text: text.trim(), url: extractUrls(text)[0] ?? null }] : splitShare(text);
  if (!parts[0].text && !parts[0].url && !file) throw new Error("There was nothing to save.");
  let fileBlock = null;
  if (file) {
    // Notion limits uploads (5 MB a file on free workspaces). Keep the entry either way.
    fileBlock = await uploadBlock(file).catch((e) => {
      console.warn("Upload to Notion failed", e.message);
      return { type: "callout", callout: { rich_text: [{ type: "text", text: { content: `The ${file.mime.startsWith("image/") ? "image" : "file"} couldn’t be stored in Notion (${String(e.message).slice(0, 200)}). It’s still in your Telegram chat.` } }] } };
    });
  }
  const entries = [];
  // A few at a time: Notion allows about three requests a second.
  for (let i = 0; i < parts.length; i += 3) {
    entries.push(...(await Promise.all(parts.slice(i, i + 3).map(async (p) => {
      const page = await createEntry({ title: working(p.text, p.url, file), text: p.text, url: p.url, fileBlock, forwardedFrom });
      return { ...page, input: { text: p.text || null, url: p.url, forwardedFrom }, file };
    }))));
  }
  return entries;
}

// Reads the link or file, asks Claude, and writes the result to Notion.
export async function file(entry) {
  try {
    let page = null;
    let fileData = entry.file;
    if (entry.input.url) {
      page = await deps.fetchLink(entry.input.url);
      if (page.binary && !fileData) { fileData = { ...page.binary, name: entry.input.url }; page = { url: page.url }; }
    }
    const filed = await deps.fileItem({ item: { source: "telegram", input: entry.input, notes: [] }, page, file: fileData });
    await fileEntry(entry.id, filed, { link: page?.url && page.url !== entry.input.url ? page.url : null });
    return { ok: true, filed };
  } catch (e) {
    console.error(`Filing ${entry.id} failed:`, e);
    const reason = e?.status ? `the filing service answered ${e.status}` : (e?.message || "something went wrong");
    await markFailed(entry.id, reason).catch(() => {});
    return { ok: false, reason };
  }
}

// Files several entries, stopping before the function's time limit. Anything left is
// picked up by the sweep.
export async function fileAll(entries, { budgetMs = 22_000, concurrency = 3 } = {}) {
  const started = Date.now();
  const queue = [...entries];
  const results = new Map();
  const run = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const e = queue.shift();
      results.set(e.id, await file(e));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, run));
  return results;
}

// For the sweep: rebuilds an entry from Notion and files it.
export async function fileLeftovers({ budgetMs = 22_000 } = {}) {
  const started = Date.now();
  let done = 0;
  for (const { id, createdTime } of await unfinished()) {
    if (Date.now() - started > budgetMs) break;
    if (Date.now() - new Date(createdTime) > 864e5) { await markFailed(id, "it waited more than a day"); continue; }
    const saved = await readEntry(id);
    let f = null;
    if (saved.file) f = { bytes: await deps.download(saved.file.src), mime: saved.file.mime, name: saved.file.name };
    await file({ id, input: { text: saved.text, url: saved.url, forwardedFrom: null }, file: f });
    done++;
  }
  return done;
}
