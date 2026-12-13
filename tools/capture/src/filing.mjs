// Saves what was shared into Notion straight away, then files it: what it is, which part
// of life it belongs to, and which collection it goes in. Instant filing asks the Claude
// API; batch filing prepares the item and leaves the judgement to a scheduled Claude
// Code task (see batch.mjs).
import { fileItem as realFileItem } from "./ai.mjs";
import { cleanUrl, coordsFromUrl, extractUrls, fetchLink as realFetchLink, rawUrls } from "./link.mjs";
import {
  createCollection, createEntry, fileEntry, linkSession, listCollections, markFailed, prepareEntry, readEntry,
  sessionFor, sessionItems, setCollection, unfinished, unsortedItems, updateCollection, upload, uploadBlock,
} from "./notion.mjs";
import { collectionGallery as realCollectionGallery } from "./views.mjs";
import { config, sessionLabel } from "./config.mjs";

let deps = {
  fileItem: realFileItem,
  fetchLink: realFetchLink,
  collectionGallery: realCollectionGallery,
  download: async (src) => new Uint8Array(await (await fetch(src, { signal: AbortSignal.timeout(15000) })).arrayBuffer()),
};
export function setFilingDepsForTests(d) { deps = { ...deps, ...d }; }

// A message that is mostly links becomes one item per link: every tab in a Safari tab
// group, or a share of several pages with their titles, each link on its own line. A
// link with a sentence around it stays as one item.
export function splitShare(text = "") {
  const raw = [...new Set(rawUrls(text))];
  if (raw.length <= 1) return [{ text: text.trim(), url: raw[0] ? cleanUrl(raw[0]) : null }];
  const lines = text.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const ownLine = raw.every((u) => lines.some((l) => l === u || l.replace(/[)\].,;:!?’”]+$/, "") === u));
  let rest = text;
  for (const u of raw) rest = rest.split(u).join(" ");
  rest = rest.replace(/\s+/g, " ").trim();
  if (!ownLine && rest.length > 60) return [{ text: text.trim(), url: cleanUrl(raw[0]) }];
  // One title per link, in order, when a share lists them that way.
  const words = lines.filter((l) => !raw.some((u) => l.startsWith(u)));
  const paired = ownLine && words.length === raw.length;
  return raw.map((u, i) => ({ text: paired ? words[i] : rest, url: cleanUrl(u) }));
}

const working = (text, url, file) => (url ? url : text ? text.slice(0, 80) : file ? (file.mime.startsWith("image/") ? "Photo" : file.name || "File") : "Untitled");
const best = (p, what) => p.catch((e) => { console.warn(`${what} failed:`, e.message); return null; });

// Saves a message. Returns the Notion entries created, each with what's needed to file
// it. `sentAt` is when it was sent; `from` says who it was forwarded from.
export async function save({ text = "", file = null, location = null, from = null, sentAt = new Date() }) {
  let place = null;
  if (location) {
    text = [text, location.name, location.address, `Location: ${location.lat}, ${location.lng}`].filter(Boolean).join("\n");
    place = { lat: location.lat, lon: location.lng, ...(location.name ? { name: location.name } : {}), ...(location.address ? { address: location.address } : {}) };
  }
  const parts = file ? [{ text: text.trim(), url: extractUrls(text)[0] ?? null }] : splitShare(text);
  if (!parts[0].text && !parts[0].url && !file) throw new Error("There was nothing to save.");
  let fileBlock = null;
  if (file) {
    // Notion limits uploads (5 MB a file on free workspaces). Keep the entry either way.
    fileBlock = await uploadBlock(file).catch((e) => {
      console.warn("Upload to Notion failed", e.message);
      return { type: "callout", callout: { rich_text: [{ type: "text", text: { content: `The ${file.mime.startsWith("image/") ? "image" : "file"} couldn’t be stored in Notion (${String(e.message).slice(0, 200)}). It’s still in the Telegram chat.` } }] } };
    });
  }
  const session = await sessionFor(sentAt).catch((e) => { console.warn("Session lookup failed", e.message); return sessionLabel(sentAt); });
  const entries = [];
  // A few at a time: Notion allows about three requests a second.
  for (let i = 0; i < parts.length; i += 3) {
    entries.push(...(await Promise.all(parts.slice(i, i + 3).map(async (p) => {
      const page = await createEntry({ title: working(p.text, p.url, file), text: p.text, url: p.url, fileBlock, from, sentAt, session });
      return { ...page, session, place, input: { text: p.text || null, url: p.url, forwardedFrom: from, sent: sessionLabel(sentAt) }, file };
    }))));
  }
  return entries;
}

// Cross-links the new entries with what else was sent in the same session, and returns
// those earlier items so filing can use them as context.
export async function connectSession(entries) {
  if (!entries.length) return [];
  const earlier = await best(sessionItems(entries[0].session, { exclude: entries.map((e) => e.id) }), "Session lookup") ?? [];
  if (earlier.length || entries.length > 1) await best(linkSession(entries.map((e) => e.id), earlier), "Session links");
  return earlier;
}

// Collections are created one at a time, so two items filed at once can't both make
// "Lisbon trip".
let collectionLock = Promise.resolve();
const exclusive = (fn) => {
  const run = collectionLock.then(fn, fn);
  collectionLock = run.catch(() => {});
  return run;
};
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// The cover for an item: the link's preview image, or the photo itself.
async function coverFor(page, file) {
  if (page?.image && /^https:\/\//.test(page.image)) return { type: "external", external: { url: page.image } };
  if (file && file.mime.startsWith("image/") && file.bytes.length <= 5_000_000) {
    const id = await best(upload({ ...file, name: file.name || "cover.jpg" }), "Cover upload");
    if (id) return { type: "file_upload", file_upload: { id } };
  }
  return null;
}

// Puts the item into the collection Claude chose, making it if it's new.
async function placeInCollection(entry, filed, collections, { page, file, cover }) {
  const c = filed.collection;
  if (!c || c.choice === "none") return null;
  return exclusive(async () => {
    let target = null;
    let created = false;
    if (c.choice === "existing") target = collections.find((x) => x.id === c.id?.replace(/-/g, "")) ?? null;
    if (!target && c.name) {
      const fresh = await listCollections();
      target = fresh.find((x) => sameName(x.name, c.name)) ?? null;
      if (!target && c.choice === "new") {
        target = await createCollection({ name: c.name.trim().slice(0, 80), area: filed.area, summary: c.summary });
        created = true;
        await best(deps.collectionGallery(target.id), "Collection gallery");
      }
    }
    if (!target) return null;
    await setCollection(entry.id, target.id);
    if (created) {
      for (const id of (filed.alsoBelong ?? []).slice(0, 20)) await best(setCollection(id, target.id), "Regrouping");
    }
    // A collection takes its cover from its first item with a picture. An uploaded
    // photo can only be attached once, so the collection gets its own copy.
    let collectionCover = null;
    if (!target.hasCover && cover) {
      collectionCover = cover.type === "external" ? cover : await coverFor(page, file);
    }
    await best(updateCollection(target.id, { summary: !created ? c.summary : null, cover: collectionCover }), "Collection update");
    return { ...target, created };
  });
}

// Reads the shared link: its page details, or the file it points to.
async function gather(entry) {
  let page = null;
  let fileData = entry.file;
  if (entry.input.url) {
    page = await deps.fetchLink(entry.input.url);
    if (page.binary && !fileData) { fileData = { ...page.binary, name: entry.input.url }; page = { url: page.url }; }
  }
  return { page, fileData };
}

const placeFor = (entry, page) => entry.place ?? coordsFromUrl(entry.input.url ?? "") ?? (page?.url ? coordsFromUrl(page.url) : null);

// Reads the link or file, asks Claude, and writes the result to Notion.
export async function file(entry, { session = [] } = {}) {
  try {
    const { page, fileData } = await gather(entry);
    const [collections, unsorted] = await Promise.all([
      best(listCollections(), "Listing collections").then((x) => x ?? []),
      best(unsortedItems({ exclude: [entry.id] }), "Listing unsorted items").then((x) => x ?? []),
    ]);
    const filed = await deps.fileItem({
      item: { source: "telegram", input: entry.input, notes: [] },
      page, file: fileData,
      context: { session, collections, unsorted },
    });
    const place = placeFor(entry, page);
    const cover = await coverFor(page, fileData);
    await fileEntry(entry.id, filed, {
      link: page?.url && page.url !== entry.input.url ? page.url : null,
      cover,
      place: place ? { name: filed.place?.name ?? place.name ?? null, address: filed.place?.address ?? place.address ?? null, lat: place.lat, lon: place.lon } : null,
    });
    const collection = await best(placeInCollection(entry, filed, collections, { page, file: fileData, cover }), "Collection");
    return { ok: true, filed, collection };
  } catch (e) {
    console.error(`Filing ${entry.id} failed:`, e);
    const reason = e?.status ? `the filing service answered ${e.status}` : (e?.message || "something went wrong");
    await markFailed(entry.id, reason).catch(() => {});
    return { ok: false, reason };
  }
}

// The page details kept on an item for batch filing: what Claude would otherwise read
// from the web. Notion takes 2,000 characters a paragraph, so long text is split.
export function pageDetails(page) {
  if (!page) return [];
  const lines = [];
  for (const [k, label] of [["siteName", "Site"], ["title", "Page title"], ["description", "Description"], ["type", "Page type"], ["published", "Published"]]) {
    if (page[k]) lines.push(`${label}: ${page[k]}`);
  }
  if (page.price) lines.push(`Price: ${page.price} ${page.priceCurrency ?? ""}`.trim());
  if (page.error) lines.push(`The page couldn’t be read: ${page.error}`);
  const chunks = (label, value, max) => {
    const s = String(value).slice(0, max);
    for (let i = 0; i < s.length; i += 1900) lines.push(`${i ? "" : `${label}: `}${s.slice(i, i + 1900)}`);
  };
  if (page.jsonLd) chunks("Structured data", page.jsonLd, 3800);
  if (page.text) chunks("Page text", page.text, 9500);
  return lines;
}

// Batch filing: does everything that doesn't need Claude straight away, so the item
// looks right in Notion until the scheduled task files it.
export async function prepare(entry) {
  try {
    const { page, fileData } = await gather(entry).catch((e) => ({ page: { url: entry.input.url, error: e.message }, fileData: entry.file }));
    const place = placeFor(entry, page);
    await prepareEntry(entry.id, {
      title: page?.title ?? null,
      link: page?.url && page.url !== entry.input.url ? page.url : null,
      cover: await coverFor(page, fileData),
      place: place ? { lat: place.lat, lon: place.lon, name: place.name ?? null, address: place.address ?? null } : null,
      details: pageDetails(page),
    });
    return { ok: true, waiting: true, title: page?.title ?? null };
  } catch (e) {
    console.error(`Preparing ${entry.id} failed:`, e);
    return { ok: false, reason: e?.message || "something went wrong" };
  }
}

// Batch filing: writes a filing Claude made elsewhere onto the item. `file` is the
// item's image, if any, for a new collection's cover.
export async function applyFiling(entry, filed, { collections, cover = null, file = null } = {}) {
  await fileEntry(entry.id, filed);
  const page = cover?.type === "external" ? { image: cover.external.url } : null;
  const collection = await best(placeInCollection(entry, filed, collections, { page, file, cover: cover ? (page ? cover : { type: "file" }) : null }), "Collection");
  return { ok: true, filed, collection };
}

// Files several entries, stopping before the function's time limit. Anything left is
// picked up by the sweep.
export async function fileAll(entries, { budgetMs = 22_000, concurrency = 3, session = [] } = {}) {
  const started = Date.now();
  const queue = [...entries];
  const results = new Map();
  const run = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const e = queue.shift();
      results.set(e.id, config.filing === "batch" ? await prepare(e) : await file(e, { session }));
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
    const batch = config.filing === "batch";
    if (!batch && Date.now() - new Date(createdTime) > 864e5) { await markFailed(id, "it waited more than a day"); continue; }
    const saved = await readEntry(id);
    let f = null;
    if (saved.file) f = { bytes: await deps.download(saved.file.src), mime: saved.file.mime, name: saved.file.name };
    const session = saved.session ? await best(sessionItems(saved.session, { exclude: [id] }), "Session lookup") ?? [] : [];
    const loc = saved.text?.match(/Location: (-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?)/);
    const entry = { id, session: saved.session, place: loc ? { lat: Number(loc[1]), lon: Number(loc[2]) } : null, input: { text: saved.text, url: saved.url, forwardedFrom: saved.from }, file: f };
    if (batch) await prepare(entry);
    else await file(entry, { session });
    done++;
  }
  return done;
}
