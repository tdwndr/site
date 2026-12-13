// Settings for the butler, read from Netlify environment variables.
import { createHmac } from "node:crypto";

export function env(key, fallback = undefined) {
  const v = globalThis.Netlify?.env?.get?.(key) ?? process.env[key];
  return v === undefined || v === "" ? fallback : v;
}

export const KINDS = [
  "read", "watch", "listen", "buy", "receipt", "place",
  "recipe", "event", "todo", "idea", "reference", "note",
];

export const KIND_LABELS = {
  read: "Read later", watch: "Watch", listen: "Listen", buy: "Buy",
  receipt: "Receipts", place: "Places", recipe: "Recipes", event: "Events",
  todo: "To-do", idea: "Ideas", reference: "Reference", note: "Notes",
};

// The address of the deploy handling the current request, so a deploy preview links to
// itself (and points Telegram at itself) rather than at the live site.
let requestOrigin = null;
export function useRequestOrigin(req) {
  try {
    const u = new URL(req.url);
    if (u.protocol === "https:" || u.hostname === "localhost") requestOrigin = u.origin;
  } catch {}
}

export const config = {
  get model() { return env("BUTLER_MODEL", "claude-opus-5-5"); },
  get effort() { return env("BUTLER_EFFORT", "low"); },
  get timezone() { return env("BUTLER_TIMEZONE", "Europe/London"); },
  get telegramToken() { return env("TELEGRAM_BOT_TOKEN"); },
  get ownerId() { return env("TELEGRAM_OWNER_ID"); },
  get password() { return env("BUTLER_PASSWORD"); },
  get siteUrl() { return (requestOrigin || env("BUTLER_URL") || env("URL") || "").replace(/\/$/, ""); },
};

function secret() {
  const s = env("BUTLER_SECRET");
  if (!s || s.length < 24) throw new Error("BUTLER_SECRET is missing or shorter than 24 characters.");
  return s;
}

// Every key the butler hands out is derived from BUTLER_SECRET, so there is one secret to keep.
export function derive(purpose, length = 40) {
  return createHmac("sha256", secret()).update(purpose).digest("hex").slice(0, length);
}

export const keys = {
  get capture() { return "bt_" + derive("capture-token"); },
  get telegramWebhook() { return derive("telegram-webhook", 48); },
  get worker() { return derive("worker", 48); },
};

// Today's date (YYYY-MM-DD) and weekday in the owner's time zone.
export function localDate(date = new Date(), tz = config.timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { iso: `${get("year")}-${get("month")}-${get("day")}`, weekday: get("weekday") };
}
