// Settings, read from Netlify environment variables.
import { createHmac, timingSafeEqual } from "node:crypto";

export function env(key, fallback = undefined) {
  const v = globalThis.Netlify?.env?.get?.(key) ?? process.env[key];
  return v === undefined || v === "" ? fallback : v;
}

export const KINDS = [
  "read", "watch", "listen", "wishlist", "receipt", "place",
  "recipe", "event", "todo", "idea", "reference", "note",
];

export const KIND_LABELS = {
  read: "Read later", watch: "Watch", listen: "Listen", wishlist: "Wish list",
  receipt: "Receipts", place: "Places", recipe: "Recipes", event: "Events",
  todo: "To-do", idea: "Ideas", reference: "Reference", note: "Notes",
};

export const config = {
  // Instant filing. Sonnet is plenty for sorting one item; Opus is kept for the weekly
  // profile and review, which the scheduled task runs (see BATCH.md).
  get model() { return env("CAPTURE_MODEL", "claude-sonnet-5-5"); },
  get effort() { return env("CAPTURE_EFFORT", "low"); },
  get timezone() { return env("CAPTURE_TIMEZONE", "Europe/London"); },
  get telegramToken() { return env("TELEGRAM_BOT_TOKEN"); },
  get ownerId() { return env("TELEGRAM_OWNER_ID"); },
  // How long a text-only message waits for the share it may be a comment on.
  get commentWaitMs() { return Number(env("CAPTURE_COMMENT_WAIT_MS", "4000")); },
  get notionToken() { return env("NOTION_TOKEN"); },
  // "instant" files each item with the Claude API as it arrives. "batch" saves items
  // and leaves them for a scheduled Claude Code task (see BATCH.md). Without an
  // ANTHROPIC_API_KEY, batch is the only option.
  get filing() {
    const chosen = env("CAPTURE_FILING");
    if (chosen === "batch" || !env("ANTHROPIC_API_KEY")) return "batch";
    return chosen === "instant" || !chosen ? "instant" : "batch";
  },
  // Accepts a bare ID or a pasted Notion link.
  get notionPageId() {
    const raw = env("NOTION_PAGE_ID", "");
    const hex = raw.replace(/-/g, "").match(/[0-9a-f]{32}(?=[^0-9a-f]*$)/i)?.[0];
    return hex ?? null;
  },
};

function secret() {
  const s = env("CAPTURE_SECRET");
  if (!s || s.length < 24) throw new Error("CAPTURE_SECRET is missing or shorter than 24 characters.");
  return s;
}

export function isSecret(given) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(secret());
  return a.length === b.length && timingSafeEqual(a, b);
}

// Telegram sends this back with every message, so only Telegram can call the webhook.
export const webhookSecret = () => createHmac("sha256", secret()).update("telegram-webhook").digest("hex").slice(0, 48);

// Today's date (YYYY-MM-DD) and weekday in the owner's time zone.
export function localDate(date = new Date(), tz = config.timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { iso: `${get("year")}-${get("month")}-${get("day")}`, weekday: get("weekday") };
}

// Local wall-clock time, as Notion takes it alongside a time zone: 2026-12-13T14:05:00.
export function localIso(date = new Date(), tz = config.timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

// A readable label for a sending session: "Sun 13 Dec 2026, 14:05".
export function sessionLabel(date = new Date(), tz = config.timezone) {
  const d = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(date).replace(/,/g, "");
  const t = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  return `${d}, ${t}`;
}

export const AREAS = { personal: "Personal", work: "Work" };

// The profile and the review run once a week, on Saturdays, so the more expensive
// model they use runs once a week too. "--now" runs them on any day.
export const weeklyDue = (argv = process.argv, date = new Date()) => argv.includes("--now") || localDate(date).weekday === "Saturday";
