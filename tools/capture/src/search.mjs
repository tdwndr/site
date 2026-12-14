// Finding things again from Telegram: "?font", "/find lamp sophie". A plain word
// search over what's been saved, ranked by how well each item matches. No Claude
// needed, so it answers straight away.
import { KIND_LABELS } from "./config.mjs";
import { findCollections, findItems } from "./notion.mjs";
import { esc } from "./telegram.mjs";
import { niceDate } from "./digest.mjs";

const STOP = new Set(("a an and any are about as at be but by can did do does for from get got had has have how i i'd i've in into is it its me my "
  + "need of on or our saved save sent shared show some something that the their them then there these thing things this those to "
  + "was were what whats what's when where which who why will with you your find search look looking remember again").split(" "));

// Words that mean a kind of thing rather than a topic: "recipes", "that podcast".
const KIND_WORDS = {
  read: ["article", "articles", "read", "reading", "essay", "essays"],
  watch: ["video", "videos", "film", "films", "movie", "movies", "watch", "show", "series"],
  listen: ["podcast", "podcasts", "album", "albums", "song", "songs", "listen"],
  wishlist: ["wishlist", "wish", "product", "products", "gift", "gifts", "present", "presents"],
  receipt: ["receipt", "receipts", "invoice", "invoices"],
  place: ["place", "places", "restaurant", "restaurants", "bar", "bars", "cafe", "cafes", "hotel", "hotels"],
  recipe: ["recipe", "recipes"],
  event: ["event", "events", "gig", "gigs", "ticket", "tickets"],
  todo: ["todo", "todos", "task", "tasks"],
  idea: ["idea", "ideas", "inspo", "inspiration"],
};
const KIND_OF = Object.fromEntries(Object.entries(KIND_WORDS).flatMap(([k, ws]) => ws.map((w) => [w, KIND_LABELS[k]])));

// A search typed into Telegram: "/find …", "/search …" or anything starting with "?".
export function searchQuery(text = "") {
  const t = text.trim();
  const m = t.match(/^\/(?:find|search)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (m) return (m[1] ?? "").trim();
  if (t.startsWith("?")) return t.slice(1).trim();
  return null;
}

// The words worth searching for, and a kind if one was named.
export function parseQuery(q) {
  const words = q.toLowerCase().replace(/[“”"'’]/g, "").split(/[^\p{L}\p{N}&+-]+/u).filter(Boolean);
  let category = null;
  const kept = [];
  for (const w of words) {
    if (KIND_OF[w] && !category) { category = KIND_OF[w]; continue; }
    if (STOP.has(w) || w.length < 2) continue;
    kept.push(w);
  }
  return { words: [...new Set(kept)].slice(0, 6), category };
}

// How well an item matches: every word counts, the title counts double, and the
// person's own words count more than the summary.
export function score(item, words) {
  const field = (s) => (s ?? "").toLowerCase();
  let total = 0;
  let found = 0;
  for (const w of words) {
    let s = 0;
    if (field(item.title).includes(w)) s += 3;
    if (item.tags?.some((t) => t.toLowerCase().includes(w))) s += 2;
    if (field(item.comment).includes(w) || field(item.why).includes(w) || field(item.message).includes(w)) s += 2;
    if (field(item.summary).includes(w) || field(item.source).includes(w)) s += 1;
    if (s) found++;
    total += s;
  }
  // Items matching every word come first.
  return found === words.length ? total + 100 : total;
}

export async function search(q, { limit = 6 } = {}) {
  const { words, category } = parseQuery(q);
  if (!words.length && !category) return { words, category, items: [], collections: [] };
  const [items, collections] = await Promise.all([findItems(words, { category }), findCollections(words)]);
  const ranked = words.length
    ? items.map((i) => ({ i, s: score(i, words) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.i)
    : items;
  return { words, category, items: ranked.slice(0, limit), more: Math.max(0, ranked.length - limit), collections: collections.slice(0, 3) };
}

export function searchReply(q, { items, collections, more = 0, words, category }) {
  if (!words.length && !category) return "Add some words to search for, for example <code>?font</code> or <code>/find lamp</code>.";
  if (!items.length && !collections.length) return `Nothing saved matches “${esc(q)}”.`;
  const lines = [];
  for (const c of collections) lines.push(`• Collection: <a href="${esc(c.url)}">${esc(c.name)}</a>`);
  for (const i of items) {
    const bits = [i.category, i.sent ? niceDate(i.sent.slice(0, 10)) : null].filter(Boolean).join(", ");
    const original = i.link ? ` · <a href="${esc(i.link)}">${esc(i.source || "link")}</a>` : "";
    lines.push(`• <a href="${esc(i.url)}">${esc(i.title || "Untitled")}</a>${bits ? ` (${esc(bits)})` : ""}${original}`);
  }
  if (more) lines.push(`and ${more} more`);
  return lines.join("\n");
}
