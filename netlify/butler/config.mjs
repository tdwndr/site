// Settings for the butler, read from Netlify environment variables.
import { createHmac, timingSafeEqual } from "node:crypto";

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

export const config = {
  get model() { return env("BUTLER_MODEL", "claude-opus-5-5"); },
  get effort() { return env("BUTLER_EFFORT", "low"); },
  get timezone() { return env("BUTLER_TIMEZONE", "Europe/London"); },
  get telegramToken() { return env("TELEGRAM_BOT_TOKEN"); },
  get ownerId() { return env("TELEGRAM_OWNER_ID"); },
  get notionToken() { return env("NOTION_TOKEN"); },
  // Accepts a bare ID or a pasted Notion link.
  get notionPageId() {
    const raw = env("NOTION_PAGE_ID", "");
    const hex = raw.replace(/-/g, "").match(/[0-9a-f]{32}(?=[^0-9a-f]*$)/i)?.[0];
    return hex ?? null;
  },
};

function secret() {
  const s = env("BUTLER_SECRET");
  if (!s || s.length < 24) throw new Error("BUTLER_SECRET is missing or shorter than 24 characters.");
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
