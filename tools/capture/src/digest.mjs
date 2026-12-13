// Messages that help use what's been saved: a nudge when something is on offer or due
// soon, and a short weekly round-up. Nothing is sent when there's nothing to say.
import { config, localDate } from "./config.mjs";
import { actionableItems, addedSince, databaseUrl, markReminded, STATUS } from "./notion.mjs";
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

export function weeklyMessage({ added, collections, actionable }, today, itemsLink = null) {
  const open = actionable.filter((i) => i.status !== STATUS.done && !(i.due && i.due < today));
  const byDue = (a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999");
  const todo = open.filter((i) => i.nextStep).sort(byDue).slice(0, 8);
  const offers = open.filter((i) => i.offer && !i.nextStep).sort(byDue).slice(0, 8);
  const coming = open.filter((i) => i.due && !i.nextStep && !i.offer && i.due <= addDays(today, 14)).sort(byDue).slice(0, 8);
  if (!added.length && !todo.length && !offers.length && !coming.length) return null;
  const parts = [`<b>This week</b>\n${added.length} saved${collections.length ? `, ${collections.length} new collection${collections.length === 1 ? "" : "s"}: ${collections.map((c) => `<a href="${esc(c.url)}">${esc(c.name)}</a>`).join(", ")}` : ""}.`];
  if (todo.length) parts.push(`<b>To do</b>\n${todo.map((i) => line(i, today)).join("\n")}`);
  if (offers.length) parts.push(`<b>On offer</b>\n${offers.map((i) => line(i, today)).join("\n")}`);
  if (coming.length) parts.push(`<b>Coming up</b>\n${coming.map((i) => line(i, today)).join("\n")}`);
  if (itemsLink) parts.push(`<a href="${esc(itemsLink)}">Open Items in Notion</a>`);
  return parts.join("\n\n");
}

export async function sendWeekly(now = new Date()) {
  const since = new Date(+now - 7 * DAY).toISOString();
  const [{ items: added, collections }, actionable, itemsLink] = await Promise.all([addedSince(since), actionableItems(), databaseUrl().catch(() => null)]);
  const text = weeklyMessage({ added, collections, actionable }, localDate(now).iso, itemsLink);
  if (text) await send(config.ownerId, text);
  return Boolean(text);
}
