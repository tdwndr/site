// How filed entries read back in Telegram.
import { AREAS, KIND_LABELS } from "./config.mjs";
import { esc } from "./telegram.mjs";

export function money(amount, currency) {
  if (amount == null) return "";
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency || "GBP" }).format(amount).replace("-", "−");
  } catch { return `${amount} ${currency ?? ""}`.trim(); }
}

export function niceDate(iso) {
  if (!iso) return "";
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(+d)) return iso;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

export function filedMessage(f, collection = null) {
  const head = [`Filed under <b>${esc(KIND_LABELS[f.kind] ?? "Notes")}</b>`, esc(AREAS[f.area] ?? AREAS.personal)];
  if (collection) head.push(`${collection.url ? `<a href="${esc(collection.url)}">${esc(collection.name)}</a>` : esc(collection.name)}${collection.created ? " (new collection)" : ""}`);
  const lines = [head.join(" · "), "", `<b>${esc(f.title)}</b>`];
  if (f.summary) lines.push(esc(f.summary));
  const bits = [];
  if (f.receipt?.total != null) bits.push(`${money(f.receipt.total, f.receipt.currency)}${f.receipt.merchant ? ` at ${esc(f.receipt.merchant)}` : ""}`);
  if (f.product?.price != null) bits.push(money(f.product.price, f.product.currency));
  if (f.event?.date) bits.push(`${niceDate(f.event.date)}${f.event.time ? `, ${esc(f.event.time)}` : ""}`);
  if (f.place?.area) bits.push(esc(f.place.area));
  if (f.due) bits.push(`Due ${niceDate(f.due)}`);
  if (f.why) bits.push(`<i>${esc(f.why)}</i>`);
  if (bits.length) lines.push(bits.join(" · "));
  if (f.keyText) lines.push(`<code>${esc(f.keyText.slice(0, 300))}</code>`);
  if (f.tags?.length) lines.push(f.tags.map((t) => `#${esc(t.replace(/[^\p{L}\p{N}_]/gu, "_"))}`).join(" "));
  lines.push("", "<i>Reply to add a note.</i>");
  return lines.join("\n");
}

// Notion page IDs go in the button data (32 characters, inside Telegram's 64-byte limit).
const short = (id) => id.replace(/-/g, "");
export function entryButtons(entry, { done = false } = {}) {
  return { inline_keyboard: [
    [
      { text: done ? "Reopen" : "Mark done", callback_data: `${done ? "o" : "d"}:${short(entry.id)}` },
      { text: "Delete", callback_data: `x:${short(entry.id)}` },
    ],
    [{ text: "Open in Notion", url: entry.url }],
  ] };
}

// The entry a Telegram message is about, read from its buttons.
export function entryFromMessage(message) {
  for (const row of message?.reply_markup?.inline_keyboard ?? []) {
    for (const b of row) {
      const m = b.callback_data?.match(/^[dox]:([0-9a-f]{32})$/);
      if (m) return { id: m[1], url: message.reply_markup.inline_keyboard.flat().find((x) => x.url)?.url ?? null };
    }
  }
  return null;
}
