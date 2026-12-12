// How filed items read back in Telegram.
import { KIND_LABELS, config } from "./config.mjs";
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

export function archiveLink(id) {
  return config.siteUrl ? `${config.siteUrl}/butler/${id ? `#${id}` : ""}` : null;
}

export function filedMessage(item) {
  const lines = [`Filed under <b>${esc(KIND_LABELS[item.kind] ?? "Notes")}</b>`, "", `<b>${esc(item.title)}</b>`];
  if (item.summary) lines.push(esc(item.summary));
  const facts = [];
  if (item.receipt?.total != null) facts.push(`${money(item.receipt.total, item.receipt.currency)}${item.receipt.merchant ? ` at ${esc(item.receipt.merchant)}` : ""}`);
  if (item.product?.price != null) facts.push(money(item.product.price, item.product.currency));
  if (item.event?.date) facts.push(`${niceDate(item.event.date)}${item.event.time ? `, ${esc(item.event.time)}` : ""}`);
  if (item.place?.area) facts.push(esc(item.place.area));
  if (item.due) facts.push(`Reminder ${niceDate(item.due)}`);
  if (item.why) facts.push(`<i>${esc(item.why)}</i>`);
  if (facts.length) lines.push(facts.join(" · "));
  if (item.keyText) lines.push(`<code>${esc(item.keyText.slice(0, 300))}</code>`);
  if (item.tags?.length) lines.push(item.tags.map((t) => `#${esc(t.replace(/[^\p{L}\p{N}_]/gu, "_"))}`).join(" "));
  lines.push("", "<i>Reply to this message to add a note.</i>");
  return lines.join("\n");
}

export function itemButtons(item) {
  const row = [
    { text: item.state === "done" ? "Reopen" : "Mark done", callback_data: `${item.state === "done" ? "o" : "d"}:${item.id}` },
    { text: "Move", callback_data: `m:${item.id}` },
    { text: "Delete", callback_data: `x:${item.id}` },
  ];
  const rows = [row];
  const link = archiveLink(item.id);
  if (link && link.startsWith("https://")) rows.push([{ text: "Open in archive", url: link }]);
  return { inline_keyboard: rows };
}

export function moveButtons(id) {
  const kinds = Object.entries(KIND_LABELS);
  const rows = [];
  for (let i = 0; i < kinds.length; i += 3) {
    rows.push(kinds.slice(i, i + 3).map(([k, label]) => ({ text: label, callback_data: `k:${id}:${k}` })));
  }
  rows.push([{ text: "Cancel", callback_data: `c:${id}` }]);
  return { inline_keyboard: rows };
}

export function entryLine(e) {
  const bits = [`<b>${esc(e.title)}</b>`];
  if (e.amount != null) bits.push(money(e.amount, e.currency));
  if (e.due) bits.push(niceDate(e.due));
  const link = archiveLink(e.id);
  return `• ${bits.join(" · ")}${e.url ? ` <a href="${esc(e.url)}">open</a>` : link ? ` <a href="${esc(link)}">open</a>` : ""}`;
}
