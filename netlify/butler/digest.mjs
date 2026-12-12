// The butler's check-ins: what's due, and once a week, what came in.
import { KIND_LABELS, localDate } from "./config.mjs";
import { archiveLink, entryLine, money } from "./format.mjs";

const open = (e) => e.state !== "done" && e.status !== "pending" && e.status !== "working";

export function dueSoon(entries, today) {
  return entries.filter((e) => open(e) && e.due && e.due <= today).sort((a, b) => (a.due < b.due ? -1 : 1));
}

export function dailyMessage(entries, now = new Date()) {
  const today = localDate(now).iso;
  const due = dueSoon(entries, today);
  if (!due.length) return null;
  return [`<b>Due today${due.some((e) => e.due < today) ? " or overdue" : ""}</b>`, ...due.slice(0, 15).map(entryLine)].join("\n");
}

export function weeklyMessage(entries, now = new Date()) {
  const weekAgo = new Date(now - 7 * 864e5).toISOString();
  const week = entries.filter((e) => e.createdAt >= weekAgo);
  const today = localDate(now).iso;
  const lines = [];

  if (week.length) {
    const counts = {};
    for (const e of week) counts[e.kind ?? "note"] = (counts[e.kind ?? "note"] ?? 0) + 1;
    const parts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${KIND_LABELS[k]?.toLowerCase() ?? k}`);
    lines.push(`<b>You saved ${week.length} thing${week.length === 1 ? "" : "s"} this week</b>`, parts.join(", ") + ".");
  } else {
    lines.push("<b>A quiet week</b>", "Nothing new saved.");
  }

  const due = entries.filter((e) => open(e) && e.due && e.due >= today && e.due <= new Date(now.getTime() + 7 * 864e5).toISOString().slice(0, 10));
  if (due.length) lines.push("", "<b>Coming up</b>", ...due.slice(0, 8).map(entryLine));

  const todos = entries.filter((e) => open(e) && e.kind === "todo" && !e.due);
  if (todos.length) lines.push("", `<b>Still to do (${todos.length})</b>`, ...todos.slice(0, 5).map(entryLine));

  // Resurface the oldest unread things rather than the newest: those are the ones that get lost.
  const reading = entries.filter((e) => open(e) && ["read", "watch", "listen"].includes(e.kind));
  if (reading.length) {
    const oldest = [...reading].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, 3);
    lines.push("", `<b>From the reading pile (${reading.length} waiting)</b>`, ...oldest.map(entryLine));
  }

  const month = today.slice(0, 7);
  const receipts = entries.filter((e) => e.kind === "receipt" && e.amount != null && e.createdAt.slice(0, 7) === month);
  if (receipts.length) {
    const byCur = {};
    for (const r of receipts) byCur[r.currency || "GBP"] = (byCur[r.currency || "GBP"] ?? 0) + r.amount;
    lines.push("", `<b>Receipts this month</b>`, `${receipts.length} saved, ${Object.entries(byCur).map(([c, v]) => money(v, c)).join(" + ")} in total.`);
  }

  const link = archiveLink();
  if (link) lines.push("", `<a href="${link}">Open the archive</a>`);
  return lines.join("\n");
}
