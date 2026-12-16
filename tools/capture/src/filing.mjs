// Saves what was shared into Notion straight away, then files it: what it is, which part
// of life it belongs to, and which collection it goes in. Instant filing asks the Claude
// API; batch filing prepares the item and leaves the judgement to a scheduled Claude
// Code task (see batch.mjs).
import { fileItem as realFileItem } from "./ai.mjs";
import { cleanUrl, coordsFromUrl, extractUrls, fetchLink as realFetchLink, rawUrls } from "./link.mjs";
import {
  addComment, addNote, archiveItem, corrections, findItems, isClosed, createCollection, createEntry, fileEntry, findByLink, hasMedia, itemsFromMessages, linkSiblings, linksWithoutCover, noteResent, recordFiledAs,
  listCollections, markFailed, prepareEntry, readEntry, sessionFor, sessionItems, setCollection, setCover, STATUS,
  telegramRef, trash, unfinished, unsortedItems, updateCollection, upload, uploadBlock,
} from "./notion.mjs";
import { collectionGallery as realCollectionGallery } from "./views.mjs";
import { parseQuery, score } from "./search.mjs";
import { AREAS, config, KIND_LABELS, sessionLabel } from "./config.mjs";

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

// Where an item came from, in a word or two: the website, who forwarded it, or what
// kind of thing was sent.
export function sourceFor({ url = null, file = null, location = null, from = null }) {
  if (from) return `Forwarded: ${from.split(",")[0]}`;
  if (url) { try { return new URL(url).hostname.replace(/^(www|m)\./, ""); } catch {} }
  if (file) {
    const m = file.mime;
    return m.startsWith("image/") ? "Photo" : m === "application/pdf" ? "PDF" : /voice/.test(file.name ?? "") ? "Voice note" : m.startsWith("audio/") ? "Audio" : m.startsWith("video/") ? "Video" : "File";
  }
  if (location) return "Location";
  return "Note";
}

const working = (text, url, file) => (url ? url : text ? text.slice(0, 80) : file ? (file.mime.startsWith("image/") ? "Photo" : file.name || "File") : "Untitled");
const best = (p, what) => p.catch((e) => { console.warn(`${what} failed:`, e.message); return null; });

// Saves a message. Returns the Notion entries created, each with what's needed to file
// it. `sentAt` is when it was sent; `from` says who it was forwarded from; `messageId`
// is the Telegram message it came in.
export async function save({ text = "", file = null, location = null, from = null, sentAt = new Date(), messageId = null }) {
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
  const telegram = messageId ? telegramRef(messageId, sentAt) : null;
  // A few at a time: Notion allows about three requests a second.
  for (let i = 0; i < parts.length; i += 3) {
    entries.push(...(await Promise.all(parts.slice(i, i + 3).map(async (p) => {
      // The same link sent again is noted on the item that has it, not saved twice.
      const before = p.url && !file ? await best(findByLink(p.url), "Duplicate check") : null;
      if (before) {
        const words = p.text && p.text !== p.url ? p.text : null;
        await noteResent(before.id, { sentAt, text: words, telegram, reopen: isClosed(before.status) });
        return { id: before.id, url: before.url, duplicate: true, session, input: { text: p.text || null, url: p.url } };
      }
      const page = await createEntry({ title: working(p.text, p.url, file), text: p.text, url: p.url, fileBlock, from, sentAt, session, telegram, source: sourceFor({ url: p.url, file, location, from }) });
      return { ...page, session, place, input: { text: p.text || null, url: p.url, forwardedFrom: from, sent: sessionLabel(sentAt) }, file };
    }))));
  }
  return entries;
}

// Links entries that came in one share, and returns what else was sent in the same
// session, which filing gets as loose context (it's often unrelated).
export async function connectSession(all) {
  const entries = all.filter((e) => !e.duplicate);
  if (!entries.length) return [];
  if (entries.length > 1) await best(linkSiblings(entries.map((e) => e.id)), "Linking a share");
  return await best(sessionItems(entries[0].session, { exclude: entries.map((e) => e.id) }), "Session lookup") ?? [];
}

// ---------- comments ----------

// Sharing a link or photo to Telegram with a comment sends two messages, one straight
// after the other: the share and the comment. So a comment is a text-only message next
// to a share (adjacent message IDs, sent within a few seconds), and it belongs to that
// share rather than being an item of its own.
const COMMENT_WINDOW_MS = 10_000;
const near = (a, b) => a && b && Math.abs(+a - +b) <= COMMENT_WINDOW_MS;
const neighbours = (messageId, sentAt) => itemsFromMessages([messageId - 1, messageId + 1])
  .then((found) => found.filter((x) => near(x.sentAt, sentAt)));

// A message that could be a comment: text only, written by the person, no link.
export const couldBeComment = ({ text = "", file, location, from }) => Boolean(text.trim()) && !file && !location && !from && rawUrls(text).length === 0;

// Adds a comment to the share next to it. Returns the items it was added to (none if
// it wasn't sent with a share).
export async function attachComment(comment, { messageId, sentAt }) {
  if (!messageId) return [];
  const found = [];
  for (const x of await neighbours(messageId, sentAt)) {
    if (x.link || x.from || await hasMedia(x.id)) found.push(x);
  }
  // A share of several links is several items from one message: the comment is about all of them.
  const shareId = found.find((x) => x.messageId === messageId - 1)?.messageId ?? found[0]?.messageId;
  const targets = found.filter((x) => x.messageId === shareId);
  for (const t of targets) await addComment(t.id, comment.trim());
  return targets;
}

// The other order: the comment was saved as a note before its share arrived. Moves it
// onto the share's entries and removes the note.
export async function absorbComment(entries, { messageId, sentAt }) {
  if (!messageId || !entries.length) return null;
  for (const x of await neighbours(messageId, sentAt)) {
    const isNote = !x.link && !x.from && x.message && couldBeComment({ text: x.message }) && !isClosed(x.status);
    if (!isNote || await hasMedia(x.id)) continue;
    for (const e of entries) await addComment(e.id, x.message.trim());
    await trash(x.id);
    return x.message;
  }
  return null;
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

const filedWhat = (filed, collection) => ({ category: KIND_LABELS[filed.kind] ?? KIND_LABELS.note, area: AREAS[filed.area] ?? AREAS.personal, collection: collection?.name ?? null });

// A first guess at the kind of thing, from the page's own structured data, its site or
// the file type, so an item looks sorted before the batch files it properly. Null when
// there's no clear sign.
const JSONLD_KINDS = [
  [/"@type"\s*:\s*"Recipe"/, "recipe"], [/"@type"\s*:\s*"(Product|ProductGroup)"/, "wishlist"],
  [/"@type"\s*:\s*"(\w*Event)"/, "event"], [/"@type"\s*:\s*"(Restaurant|FoodEstablishment|LocalBusiness|Hotel|BarOrPub|CafeOrCoffeeShop|TouristAttraction)"/, "place"],
  [/"@type"\s*:\s*"(VideoObject|Movie|TVSeries)"/, "watch"], [/"@type"\s*:\s*"(PodcastEpisode|PodcastSeries|MusicAlbum|MusicRecording)"/, "listen"],
  [/"@type"\s*:\s*"(NewsArticle|Article|BlogPosting|Report)"/, "read"],
];
const HOST_KINDS = [
  [/(^|\.)(youtube\.com|youtu\.be|vimeo\.com|netflix\.com|tiktok\.com)$/, "watch"],
  [/(^|\.)(spotify\.com|podcasts\.apple\.com|music\.apple\.com|soundcloud\.com|bandcamp\.com|overcast\.fm|pca\.st)$/, "listen"],
  [/(^|\.)(substack\.com|medium\.com|nytimes\.com|theguardian\.com|bbc\.co\.uk|ft\.com|newyorker\.com|theatlantic\.com)$/, "read"],
  [/(^|\.)(maps\.apple\.com|opentable\.co\.uk|opentable\.com|resy\.com)$/, "place"],
  [/(^|\.)(eventbrite\.co\.uk|eventbrite\.com|dice\.fm|ra\.co|ticketmaster\.co\.uk|seetickets\.com)$/, "event"],
];
export function quickKind({ page = null, file = null, url = null }) {
  if (url && coordsFromUrl(url)) return "place";
  let host = "";
  try { host = new URL(page?.url ?? url ?? "").hostname.replace(/^www\./, ""); } catch {}
  if (/(^|\.)google\.[a-z.]+$/.test(host) && /\/maps/.test(page?.url ?? url ?? "")) return "place";
  for (const [re, kind] of HOST_KINDS) if (re.test(host)) return kind;
  for (const [re, kind] of JSONLD_KINDS) if (page?.jsonLd && re.test(page.jsonLd)) return kind;
  if (page?.price || /product/i.test(page?.type ?? "") || /\/products?\//.test(page?.url ?? url ?? "")) return "wishlist";
  if (/^(article|blog)/i.test(page?.type ?? "")) return "read";
  if (/video/i.test(page?.type ?? "")) return "watch";
  if (/music|podcast/i.test(page?.type ?? "")) return "listen";
  if (file?.mime === "application/pdf" && /receipt|invoice|order/i.test(file.name ?? "")) return "receipt";
  return null;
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
    const [collections, unsorted, matches] = await Promise.all([
      best(listCollections(), "Listing collections").then((x) => x ?? []),
      best(unsortedItems({ exclude: [entry.id] }), "Listing unsorted items").then((x) => x ?? []),
      best(possibleMatches({ id: entry.id, text: entry.input.text, link: entry.input.url, file: fileData }), "Looking for earlier items").then((x) => x ?? []),
    ]);
    const filed = await deps.fileItem({
      item: { source: "telegram", input: entry.input, notes: [] },
      page, file: fileData,
      context: { session, collections, unsorted, matches, corrections: await best(corrections(20), "Reading corrections") ?? [] },
    });
    if (await applyUpdate(entry, filed, matches)) return { ok: true, filed, update: true };
    const place = placeFor(entry, page);
    const cover = await coverFor(page, fileData);
    await fileEntry(entry.id, filed, {
      link: page?.url && page.url !== entry.input.url ? page.url : null,
      cover,
      place: place ? { name: filed.place?.name ?? place.name ?? null, address: filed.place?.address ?? place.address ?? null, lat: place.lat, lon: place.lon } : null,
    });
    const collection = await best(placeInCollection(entry, filed, collections, { page, file: fileData, cover }), "Collection");
    await best(recordFiledAs(entry.id, filedWhat(filed, collection)), "Recording the filing");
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
  if (page.titleFromAddress) lines.push("The page couldn’t be read, so the title below comes from the address, not the page.");
  if (page.archived) lines.push(`Read from the Internet Archive’s copy of ${page.archived}; prices and offers may have changed.`);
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
    const guess = quickKind({ page, file: fileData, url: entry.input.url });
    await prepareEntry(entry.id, {
      title: page?.title ?? null,
      category: guess ? KIND_LABELS[guess] : null,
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

// Words that say how something turned out rather than what it is about.
const UPDATE_WORDS = new Set(("bought buy ordered order purchased booked went been watched read listened finished done sorted cancelled "
  + "already just now got gotten picked up no longer don't dont not needed want anymore any more archive it one").split(" "));

// Earlier open items a short note might be about: "bought the biscuit press" is about
// the biscuit press saved last month. Only for plain text with no link or file.
export async function possibleMatches({ id, text, link, file }, { limit = 5 } = {}) {
  if (link || file || !text || text.length > 200) return [];
  const words = parseQuery(text).words.filter((w) => !UPDATE_WORDS.has(w));
  if (!words.length) return [];
  const found = (await findItems(words)).filter((i) => i.id !== id && i.status === STATUS.inbox);
  return found.map((i) => ({ i, s: score(i, words) })).filter((x) => x.s >= 3).sort((a, b) => b.s - a.s).slice(0, limit)
    .map(({ i }) => ({ id: i.id, title: i.title, category: i.category, summary: i.summary?.slice(0, 160) ?? null, sent: i.sent?.slice(0, 10) ?? null }));
}

// A message that's an update on something saved earlier ("bought it", "went on Saturday")
// is added to that item as a note, the item is archived if the update says it's done
// with, and the message itself is archived so it doesn't sit in the inbox. Returns
// whether the filing was an update.
export async function applyUpdate(entry, filed, matches) {
  const about = filed.about;
  if (!about) return false;
  const target = matches.find((m) => m.id === about.id.replace(/-/g, ""));
  if (!target) return false;
  const note = entry.input?.text ?? filed.summary;
  await addNote(target.id, note, { why: false });
  if (about.archive) await archiveItem(target.id, about.reason || note);
  await fileEntry(entry.id, filed);
  await archiveItem(entry.id, `Update to “${target.title}”`);
  return { target, archived: about.archive };
}

// Batch filing: writes a filing Claude made elsewhere onto the item. `file` is the
// item's image, if any, for a new collection's cover. `matches` are the earlier items
// it was allowed to call itself an update to.
export async function applyFiling(entry, filed, { collections, cover = null, file = null, matches = [] } = {}) {
  const update = await applyUpdate(entry, filed, matches);
  if (update) return { ok: true, filed, update };
  await fileEntry(entry.id, filed);
  const page = cover?.type === "external" ? { image: cover.external.url } : null;
  const collection = await best(placeInCollection(entry, filed, collections, { page, file, cover: cover ? (page ? cover : { type: "file" }) : null }), "Collection");
  await best(recordFiledAs(entry.id, filedWhat(filed, collection)), "Recording the filing");
  return { ok: true, filed, collection };
}

// Files several entries, stopping before the function's time limit. Anything left is
// picked up by the sweep.
export async function fileAll(entries, { budgetMs = 22_000, concurrency = 3, session = [] } = {}) {
  const started = Date.now();
  const queue = entries.filter((e) => !e.duplicate);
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

// Finds preview images for linked items that have none, for example ones saved before
// http images were upgraded. Stops before the time limit.
export async function fillMissingCovers({ budgetMs = 15_000 } = {}) {
  const started = Date.now();
  let checked = 0, added = 0;
  for (const { id, link } of await linksWithoutCover()) {
    if (Date.now() - started > budgetMs) break;
    checked++;
    const page = await best(deps.fetchLink(link), "Reading a link");
    const cover = page && !page.error ? await coverFor(page, null) : null;
    if (cover && await best(setCover(id, cover), "Setting a cover") !== null) added++;
  }
  return { checked, added };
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
    const entry = { id, session: saved.session, place: loc ? { lat: Number(loc[1]), lon: Number(loc[2]) } : null, input: { text: saved.text, url: saved.url, forwardedFrom: saved.from, comment: saved.comment }, file: f };
    if (batch) await prepare(entry);
    else await file(entry, { session });
    done++;
  }
  return done;
}
