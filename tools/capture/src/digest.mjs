// Messages that help use what's been saved: a nudge when something is on offer or due
// soon, and a short weekly round-up. Nothing is sent when there's nothing to say.
import { config, KIND_LABELS, localDate, sessionLabel } from "./config.mjs";
import { actionableItems, addedSince, correctionRates, databaseUrl, markReminded, markResurfaced, olderItems, STATUS, waitingItems, writeBriefing } from "./notion.mjs";
import { markAsked, markNoticed, waitingNotices, waitingSuggestions } from "./suggest.mjs";
import { esc, send } from "./telegram.mjs";

const DAY = 864e5;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const niceDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const when = (item, today) => {
  if (!item.due) return "";
  if (item.due === today) return "today";
  if (item.due === addDays(today, 1)) return "tomorrow";
  return niceDate(item.due);
};
const link = (item) => `<a href="${esc(item.url)}">${esc(item.title || "Untitled")}</a>`;

function line(item, today) {
  const bits = [];
  if (item.offer) bits.push(esc(item.offer));
  if (item.nextStep) bits.push(esc(item.nextStep));
  if (item.due) bits.push(`${item.offer ? "ends" : "due"} ${when(item, today)}`);
  return `• ${link(item)}${bits.length ? `: ${bits.join(", ")}` : ""}`;
}

// What today's nudge should mention: offers not mentioned before, and anything due in
// the next three days that hasn't been mentioned since it came within range.
export function pickNudges(items, today) {
  const soon = addDays(today, 3);
  return items.filter((i) => {
    if (i.status === STATUS.done) return false;
    const dueSoon = i.due && i.due >= today && i.due <= soon && (!i.reminded || i.reminded < addDays(i.due, -3));
    const newOffer = i.offer && !i.reminded && !(i.due && i.due < today);
    return dueSoon || newOffer;
  });
}

export function nudgeMessage(items, today) {
  const ending = items.filter((i) => i.due && i.due <= addDays(today, 3)).sort((a, b) => a.due.localeCompare(b.due));
  const rest = items.filter((i) => !ending.includes(i));
  const parts = [];
  if (ending.length) parts.push(`<b>Coming up soon</b>\n${ending.map((i) => line(i, today)).join("\n")}`);
  if (rest.length) parts.push(`<b>On offer</b>\n${rest.map((i) => line(i, today)).join("\n")}`);
  return parts.join("\n\n");
}

export async function sendNudges(now = new Date()) {
  const today = localDate(now).iso;
  const picked = pickNudges(await actionableItems(), today);
  if (!picked.length) return 0;
  await send(config.ownerId, nudgeMessage(picked, today));
  for (const i of picked) await markReminded(i.id, today).catch((e) => console.warn("Couldn't mark reminded", e.message));
  return picked.length;
}

// ---------- resurfacing ----------

// Kinds worth bringing back up: things meant for later. Receipts and notes aren't.
const LATER = new Set(["read", "watch", "listen", "idea", "recipe", "place", "wishlist", "reference"].map((k) => KIND_LABELS[k]));
const RESURFACE_AFTER_DAYS = 30;
const RESURFACE_GAP_DAYS = 90;
const hash = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

// Older things worth another look: ones that share tags with what's being saved now
// come first, then a changing pick of the rest. Nothing brought up in the last three
// months is brought up again.
export function pickResurface(older, { recentTags = [], today, n = 2 } = {}) {
  const tags = new Map(recentTags.map((t) => [t, (recentTags.filter((x) => x === t).length)]));
  return older
    .filter((i) => LATER.has(i.category) && (!i.resurfaced || i.resurfaced < addDays(today, -RESURFACE_GAP_DAYS)))
    .map((i) => ({ i, s: (i.tags ?? []).reduce((sum, t) => sum + (tags.get(t) ?? 0) * 10, 0) + (hash(i.id + today) % 10) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map(({ i }) => i);
}

export function olderCutoff(now) {
  return new Date(+now - RESURFACE_AFTER_DAYS * DAY).toISOString();
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (ym) => MONTHS[Number(ym.slice(5, 7)) - 1];
const percent = (m) => Math.round((m.changed / m.filed) * 100);
const MIN_FOR_RATE = 5;

// In the first week of a month, how much of last month's filing was changed by hand,
// against the month before. Says nothing when there's too little to go on.
export function filingLine(rates, today) {
  if (Number(today.slice(8, 10)) > 7) return null;
  const d = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
  const ym = (n) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() - n); return x.toISOString().slice(0, 7); };
  const last = rates.find((r) => r.month === ym(1));
  if (!last || last.filed < MIN_FOR_RATE) return null;
  const before = rates.find((r) => r.month === ym(2));
  const was = before && before.filed >= MIN_FOR_RATE ? percent(before) : null;
  const now = percent(last);
  const trend = was == null ? "" : now < was ? `, down from ${was}% in ${monthName(before.month)}` : now > was ? `, up from ${was}% in ${monthName(before.month)}` : `, the same as ${monthName(before.month)}`;
  return `Of ${last.filed} things filed in ${monthName(last.month)}, ${last.changed} ${last.changed === 1 ? "was" : "were"} changed by hand (${now}%${trend}).`;
}

export function weeklyMessage({ added, collections, actionable, resurface = [], suggestions = [], notices = [], filing = null }, today, itemsLink = null) {
  const open = actionable.filter((i) => i.status !== STATUS.done && !(i.due && i.due < today));
  const byDue = (a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999");
  const todo = open.filter((i) => i.nextStep).sort(byDue).slice(0, 8);
  const offers = open.filter((i) => i.offer && !i.nextStep).sort(byDue).slice(0, 8);
  const coming = open.filter((i) => i.due && !i.nextStep && !i.offer && i.due <= addDays(today, 14)).sort(byDue).slice(0, 8);
  if (!added.length && !todo.length && !offers.length && !coming.length && !resurface.length && !suggestions.length && !notices.length) return null;
  const parts = [`<b>This week</b>\n${added.length} saved${collections.length ? `, ${collections.length} new collection${collections.length === 1 ? "" : "s"}: ${collections.map((c) => `<a href="${esc(c.url)}">${esc(c.name)}</a>`).join(", ")}` : ""}.`];
  if (todo.length) parts.push(`<b>To do</b>\n${todo.map((i) => line(i, today)).join("\n")}`);
  if (offers.length) parts.push(`<b>On offer</b>\n${offers.map((i) => line(i, today)).join("\n")}`);
  if (coming.length) parts.push(`<b>Coming up</b>\n${coming.map((i) => line(i, today)).join("\n")}`);
  if (notices.length) parts.push(`<b>Noticed</b>\n${notices.map(noticeLine).join("\n")}`);
  if (filing) parts.push(`<b>Filing</b>\n${esc(filing)}`);
  if (resurface.length) parts.push(`<b>From a while ago</b>\n${resurface.map((i) => `• ${link(i)}${i.summary ? `: ${esc(i.summary.split(/(?<=\.)\s/)[0])}` : ""}`).join("\n")}`);
  if (suggestions.length) parts.push(`<b>Suggested tidying</b>\n${suggestions.map((s, n) => `${n + 1}. ${esc(s.title)}${s.reason ? `. <i>${esc(s.reason)}</i>` : ""}`).join("\n")}`);
  if (itemsLink) parts.push(`<a href="${esc(itemsLink)}">Open Items in Notion</a>`);
  return parts.join("\n\n");
}

const noticeLine = (s) => {
  const items = (s.action.items ?? []).map((id, n) => ({ id, title: s.action.titles?.[n] })).filter((i) => i.title);
  return `• ${esc(s.title)}${items.length ? `\n  ${items.map((i) => `<a href="https://www.notion.so/${esc(i.id)}">${esc(i.title)}</a>`).join(" · ")}` : ""}`;
};

// One row of buttons per suggestion, numbered to match the message.
export const suggestionButtons = (suggestions) => suggestions.map((s, n) => [
  { text: `${n + 1}: Do it`, callback_data: `s:y:${s.id}` },
  { text: `${n + 1}: No thanks`, callback_data: `s:n:${s.id}` },
]);

// `test` sends the message without marking anything as mentioned.
export async function sendWeekly(now = new Date(), { test = false } = {}) {
  const today = localDate(now).iso;
  const since = new Date(+now - 7 * DAY).toISOString();
  const twoMonths = new Date(+now - 70 * DAY).toISOString();
  const [{ items: added, collections }, actionable, itemsLink, older, waiting, notices, rates] = await Promise.all([
    addedSince(since), actionableItems(), databaseUrl().catch(() => null),
    olderItems(olderCutoff(now)).catch(() => []), waitingSuggestions().catch(() => []), waitingNotices().catch(() => []),
    correctionRates(twoMonths).catch(() => []),
  ]);
  const resurface = pickResurface(older, { recentTags: added.flatMap((i) => i.tags ?? []), today });
  const suggestions = waiting.slice(0, 5);
  const filing = filingLine(rates, today);
  const text = weeklyMessage({ added, collections, actionable, resurface, suggestions, notices, filing }, today, itemsLink);
  if (!text) return false;
  await send(config.ownerId, text, suggestions.length ? { reply_markup: { inline_keyboard: suggestionButtons(suggestions) } } : {});
  if (!test) {
    for (const i of resurface) await markResurfaced(i.id, today).catch((e) => console.warn("Couldn't mark resurfaced", e.message));
    for (const s of suggestions) await markAsked(s.id, today).catch((e) => console.warn("Couldn't mark asked", e.message));
    for (const s of notices) await markNoticed(s.id, today).catch((e) => console.warn("Couldn't mark noticed", e.message));
  }
  return true;
}

// ---------- the briefing at the top of the Notion page ----------

const t = (content, annotations) => ({ type: "text", text: { content }, ...(annotations ? { annotations } : {}) });
const label = (s) => ({ type: "paragraph", paragraph: { rich_text: [t(s, { bold: true })] } });
const bullet = (rich) => ({ type: "bulleted_list_item", bulleted_list_item: { rich_text: rich } });
const pageLink = (item) => ({ type: "mention", mention: { type: "page", page: { id: item.id } } });

function itemLine(item, today) {
  const bits = [];
  if (item.nextStep) bits.push(item.nextStep);
  else if (item.offer) bits.push(item.offer);
  if (item.due) bits.push(`${item.offer && !item.nextStep ? "ends" : "due"} ${when(item, today)}`);
  return bullet([pageLink(item), ...(bits.length ? [t(`  ${bits.join(", ")}`)] : [])]);
}

// The most useful things to know on opening the page: what needs doing soon, what's on
// offer, what's coming up, and what's new. Short, and nothing that isn't there.
export function briefingBlocks({ actionable, added, collections, waiting, another = null, suggestions = [] }, today) {
  const open = actionable.filter((i) => i.status !== STATUS.done && !(i.due && i.due < today));
  const byDue = (a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999");
  const urgent = open.filter((i) => i.due && i.due <= addDays(today, 3)).sort(byDue);
  const todo = open.filter((i) => i.nextStep && !urgent.includes(i)).sort(byDue);
  const offers = open.filter((i) => i.offer && !urgent.includes(i) && !todo.includes(i)).sort(byDue);
  const coming = open.filter((i) => i.due && !urgent.includes(i) && !todo.includes(i) && !offers.includes(i) && i.due <= addDays(today, 14)).sort(byDue);
  const blocks = [];
  const section = (name, list, max = 5) => {
    if (!list.length) return;
    blocks.push(label(name), ...list.slice(0, max).map((i) => itemLine(i, today)));
    if (list.length > max) blocks.push(bullet([t(`and ${list.length - max} more`, { color: "gray" })]));
  };
  section("Act now", urgent);
  section("To do", todo);
  section("On offer", offers);
  section("Coming up", coming);
  if (suggestions.length) {
    blocks.push(label("Suggested tidying"), ...suggestions.slice(0, 5).map((s) => bullet([pageLink(s), ...(s.reason ? [t(`  ${s.reason}`, { color: "gray" })] : [])])));
    blocks.push({ type: "paragraph", paragraph: { rich_text: [t("Set a suggestion’s Status to Approved to make the change, or Declined to leave things as they are. Sunday’s message has buttons for them too.", { color: "gray" })] } });
  }
  if (another) blocks.push(label("Worth another look"), bullet([pageLink(another), ...(another.summary ? [t(`  ${another.summary.split(/(?<=\.)\s/)[0]}`, { color: "gray" })] : [])]));
  if (!blocks.length) blocks.push({ type: "paragraph", paragraph: { rich_text: [t("Nothing needs attention right now.")] } });
  const week = [`${added.length} saved in the last 7 days`];
  if (collections.length) week.push(`new collection${collections.length === 1 ? "" : "s"}: ${collections.map((c) => c.name).join(", ")}`);
  if (waiting) week.push(`${waiting} waiting to be filed`);
  blocks.push({ type: "paragraph", paragraph: { rich_text: [t(week.join(" · "), { color: "gray" })] } });
  return blocks;
}

// Rebuilds the briefing. Run after each batch and every morning, so "tomorrow" stays true.
export async function refreshBriefing(now = new Date()) {
  const since = new Date(+now - 7 * DAY).toISOString();
  const today = localDate(now).iso;
  const [{ items: added, collections }, actionable, waiting, older, suggestions] = await Promise.all([
    addedSince(since), actionableItems(), waitingItems(100), olderItems(olderCutoff(now)).catch(() => []), waitingSuggestions().catch(() => []),
  ]);
  // A different older item each day, without marking it: the weekly message does that.
  const [another] = pickResurface(older, { recentTags: added.flatMap((i) => i.tags ?? []), today, n: 1 });
  await writeBriefing(`updated ${sessionLabel(now)}`, briefingBlocks({ actionable, added, collections, waiting: waiting.length, another, suggestions }, today));
}
