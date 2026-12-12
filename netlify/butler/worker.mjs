// Turns saved-but-unfiled items into filed ones. Runs straight after a share (in the
// background of the same request), chains itself while there's more to do, and a
// scheduled sweep picks up anything left behind.
import { fileItem as realFileItem } from "./ai.mjs";
import { fetchLink as realFetchLink } from "./link.mjs";
import { config, keys } from "./config.mjs";
import { getFile, listEntries, updateItem } from "./store.mjs";
import { tg } from "./telegram.mjs";
import { filedMessage, itemButtons } from "./format.mjs";

const LEASE_MS = 90_000;
const MAX_ATTEMPTS = 3;
const FILED_FIELDS = ["title", "summary", "why", "tags", "due", "receipt", "place", "event", "product", "keyText"];

async function realNotify(item) {
  const t = item.telegram;
  if (!t?.chatId || !t.replyId || t.batch) return;
  const text = item.status === "failed"
    ? `Saved, but I couldn't file this one: ${item.error ?? "something went wrong"}. It's in the archive under Notes, and you can retry it there.`
    : filedMessage(item);
  await tg("editMessageText", {
    chat_id: t.chatId, message_id: t.replyId, text, parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: itemButtons(item),
  }).catch((e) => console.warn("Telegram edit failed", e.message));
}

let defaults = { fileItem: realFileItem, fetchLink: realFetchLink, notify: realNotify };
export function setWorkerDepsForTests(deps) { defaults = { ...defaults, ...deps }; }

export async function processItem(id, deps = {}) {
  const { fileItem, fetchLink, notify } = { ...defaults, ...deps };
  const now = Date.now();
  const claimed = await updateItem(id, (item) => {
    if (item.status === "ready" || item.status === "failed") return false;
    if (item.status === "working" && item.leaseUntil > now) return false;
    item.status = "working";
    item.leaseUntil = now + LEASE_MS;
    item.attempts = (item.attempts ?? 0) + 1;
  });
  if (!claimed) return null;

  try {
    let page = null;
    let file = null;
    if (claimed.input?.url) {
      page = await fetchLink(claimed.input.url);
      if (page.binary) { file = { ...page.binary, name: claimed.input.url }; page = { url: page.url }; }
    }
    if (claimed.file) {
      const stored = await getFile(id);
      if (stored) file = { bytes: stored.bytes, mime: claimed.file.mime, name: claimed.file.name };
    }
    const filed = await fileItem({ item: claimed, page, file });
    const saved = await updateItem(id, (item) => {
      for (const k of FILED_FIELDS) item[k] = filed[k] ?? null;
      if (!item.kindLocked) item.kind = filed.kind;
      item.tags = [...new Set((filed.tags ?? []).map((t) => t.toLowerCase().trim()).filter(Boolean))].slice(0, 6);
      if (page) {
        const { text, jsonLd, ...rest } = page;
        item.link = rest;
      }
      item.status = "ready";
      item.leaseUntil = null;
      item.error = null;
      item.filedBy = config.model;
    });
    await notify(saved);
    return saved;
  } catch (e) {
    console.error(`Filing ${id} failed:`, e);
    const message = e?.status ? `the filing service answered ${e.status}` : (e?.message || "something went wrong");
    const saved = await updateItem(id, (item) => {
      item.error = message;
      item.leaseUntil = null;
      if (item.attempts >= MAX_ATTEMPTS) {
        item.status = "failed";
        item.kind ??= "note";
      } else {
        item.status = "pending";
      }
    });
    if (saved?.status === "failed") await notify(saved);
    return saved;
  }
}

export async function pendingIds() {
  const now = Date.now();
  return (await listEntries())
    .filter((e) => e.status === "pending" || (e.status === "working" && (e.leaseUntil ?? 0) < now))
    .map((e) => e.id)
    .sort();
}

// Works through the queue until the time budget runs out. Returns how many are left.
export async function work({ budgetMs = 20_000, concurrency = 3, deps = {} } = {}) {
  const started = Date.now();
  const queue = await pendingIds();
  let done = 0;
  const run = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const id = queue.shift();
      if (await processItem(id, deps)) done++;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, run));
  return { done, remaining: queue.length };
}

// Starts another worker run in a fresh function invocation.
export async function kickWorker(depth = 0) {
  if (!config.siteUrl || depth > 30) return;
  await fetch(`${config.siteUrl}/api/butler/work`, {
    method: "POST",
    headers: { "x-butler-key": keys.worker, "x-butler-depth": String(depth + 1) },
    signal: AbortSignal.timeout(4000),
  }).catch(() => {});
}

// Process now, then hand over to a fresh invocation if there's more.
export async function workThenChain(depth = 0) {
  const { remaining } = await work({ budgetMs: 20_000 });
  if (remaining > 0) await kickWorker(depth);
}
