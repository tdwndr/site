// Finding things again from Telegram: "?font", "/find lamp sophie". A plain word
// search over what's been saved, ranked by how well each item matches. No Claude
// needed, so it answers straight away.
import { KIND_LABELS, localDate } from "./config.mjs";
import { findCollections, findItems, STATUS } from "./notion.mjs";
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

// ---------- dates ----------

const DAY = 864e5;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_OF = Object.fromEntries(MONTHS.flatMap((m, i) => [[m, i], [m.slice(0, 3), i], ...(m === "september" ? [["sept", i]] : [])]));
// Words that are also ordinary words, so only count as months next to "in", "since" or a year.
const SHY = new Set(["may", "march", "mar", "jun", "dec"]);
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const iso = (d) => d.toISOString().slice(0, 10);
const at = (s) => new Date(`${s}T12:00:00Z`);
const plus = (s, n) => iso(new Date(+at(s) + n * DAY));
const monthStart = (y, m) => iso(new Date(Date.UTC(y, m, 1, 12)));
const monthEnd = (y, m) => iso(new Date(Date.UTC(y, m + 1, 0, 12)));
const short = (s) => at(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const span = (from, to) => (from === to ? short(from) : `${short(from)} to ${short(to)}`);

// A time a search mentions ("last month", "in November", "since October", "on
// Friday", "last 10 days"), as dates from and to (inclusive, YYYY-MM-DD), with the
// positions of the words it used. Null if there's none.
export function dateRange(words, today) {
  const t = at(today);
  const year = t.getUTCFullYear();
  const dow = t.getUTCDay();
  const w = (i) => words[i] ?? "";
  for (let i = 0; i < words.length; i++) {
    const a = w(i), b = w(i + 1), c = w(i + 2);
    if (a === "today") return { from: today, to: today, label: "today", used: [i] };
    if (a === "yesterday") { const d = plus(today, -1); return { from: d, to: d, label: "yesterday", used: [i] }; }
    if ((a === "this" || a === "last" || a === "past") && /^(week|month|year)$/.test(b)) {
      const last = a !== "this";
      if (b === "week") {
        const monday = plus(today, -((dow + 6) % 7));
        return last ? { from: plus(monday, -7), to: plus(monday, -1), label: `last week (${span(plus(monday, -7), plus(monday, -1))})`, used: [i, i + 1] }
          : { from: monday, to: today, label: `this week (${span(monday, today)})`, used: [i, i + 1] };
      }
      if (b === "month") {
        const m = t.getUTCMonth() - (last ? 1 : 0);
        const from = monthStart(year, m), to = last ? monthEnd(year, m) : today;
        return { from, to, label: `${last ? "last" : "this"} month (${span(from, to)})`, used: [i, i + 1] };
      }
      const y = year - (last ? 1 : 0);
      return { from: `${y}-01-01`, to: last ? `${y}-12-31` : today, label: last ? String(y) : "this year", used: [i, i + 1] };
    }
    if ((a === "last" || a === "past") && /^\d{1,3}$/.test(b) && /^(days?|weeks?|months?)$/.test(c)) {
      const n = Number(b) * (c.startsWith("week") ? 7 : c.startsWith("month") ? 30 : 1);
      const from = plus(today, -(n - 1));
      return { from, to: today, label: `in the last ${b} ${c}`, used: [i, i + 1, i + 2] };
    }
    const lead = a === "in" || a === "since" || a === "from" || a === "on" || a === "last";
    const word = lead ? b : a;
    const j = lead ? i + 1 : i;
    const yearAfter = /^20\d\d$/.test(w(j + 1)) ? Number(w(j + 1)) : null;
    if (word in MONTH_OF && (!SHY.has(word) || lead || yearAfter)) {
      const m = MONTH_OF[word];
      const y = yearAfter ?? (m > t.getUTCMonth() ? year - 1 : year);
      const used = [...(lead ? [i] : []), j, ...(yearAfter ? [j + 1] : [])];
      const from = monthStart(y, m);
      if (a === "since") return { from, to: today, label: `since ${short(from)} ${y}`, used };
      const to = monthEnd(y, m) > today ? today : monthEnd(y, m);
      return { from, to, label: `in ${MONTHS[m][0].toUpperCase()}${MONTHS[m].slice(1)} ${y}`, used };
    }
    const day = WEEKDAYS.indexOf(word.replace(/s$/, ""));
    if (day >= 0 && lead) {
      const back = (dow - day + 7) % 7 || (a === "last" ? 7 : 0);
      const d = plus(today, -back);
      return { from: d, to: d, label: `on ${at(d).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" })}`, used: [...(lead ? [i] : []), j] };
    }
    if (a === "in" && /^20\d\d$/.test(b)) return { from: `${b}-01-01`, to: `${b}-12-31` < today ? `${b}-12-31` : today, label: `in ${b}`, used: [i, i + 1] };
  }
  return null;
}

// The words worth searching for, a kind if one was named, and a time if one was.
export function parseQuery(q, today = localDate().iso) {
  const all = q.toLowerCase().replace(/[“”"'’?]/g, "").split(/[^\p{L}\p{N}&+-]+/u).filter(Boolean);
  const range = dateRange(all, today);
  const words = all.filter((_, i) => !range?.used.includes(i));
  let category = null;
  const kept = [];
  for (const w of words) {
    if (KIND_OF[w] && !category) { category = KIND_OF[w]; continue; }
    if (STOP.has(w) || w.length < 2 || /^20\d\d$/.test(w)) continue;
    kept.push(w);
  }
  return { words: [...new Set(kept)].slice(0, 6), category, range: range ? { from: range.from, to: range.to, label: range.label } : null };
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

export async function search(q, { limit = 6, today } = {}) {
  const { words, category, range } = parseQuery(q, today);
  if (!words.length && !category && !range) return { words, category, range, items: [], collections: [] };
  const [items, collections] = await Promise.all([findItems(words, { category, range }), range ? [] : findCollections(words)]);
  const ranked = words.length
    ? items.map((i) => ({ i, s: score(i, words) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.i)
    : items;
  if (!words.length) limit = Math.max(limit, 10);
  return { words, category, range, items: ranked.slice(0, limit), more: Math.max(0, ranked.length - limit), collections: collections.slice(0, 3) };
}

export function searchReply(q, { items, collections, more = 0, words, category, range = null }) {
  if (!words.length && !category && !range) return "Add some words to search for, for example <code>?font</code>, <code>/find lamp</code> or <code>?recipes last month</code>.";
  if (!items.length && !collections.length) return range ? `Nothing saved ${esc(range.label)} matches “${esc(q)}”.` : `Nothing saved matches “${esc(q)}”.`;
  const lines = range ? [`Saved ${esc(range.label)}:`] : [];
  for (const c of collections) lines.push(`• Collection: <a href="${esc(c.url)}">${esc(c.name)}</a>`);
  for (const i of items) {
    const bits = [i.category, i.sent ? niceDate(i.sent.slice(0, 10)) : null, i.status === STATUS.archived ? "archived" : null].filter(Boolean).join(", ");
    const original = i.link ? ` · <a href="${esc(i.link)}">${esc(i.source || "link")}</a>` : "";
    lines.push(`• <a href="${esc(i.url)}">${esc(i.title || "Untitled")}</a>${bits ? ` (${esc(bits)})` : ""}${original}`);
  }
  if (more) lines.push(`and ${more} more`);
  return lines.join("\n");
}
