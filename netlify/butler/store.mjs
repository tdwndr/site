// Storage on Netlify Blobs. Each item is one JSON blob; a compact index per month
// (index/YYYY-MM) makes listing and searching one read per month. Index writes are
// conditional on the etag, so two saves arriving together can't overwrite each other.
import { getStore } from "@netlify/blobs";
import { randomBytes } from "node:crypto";

let override = null;
export function setStoreForTests(store) { override = store; }
export function store() {
  return override ?? getStore({ name: "butler", consistency: "strong" });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function newId(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}
const monthOf = (id) => `${id.slice(0, 4)}-${id.slice(4, 6)}`;

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

// What the list and search need, without the heavy parts of an item.
export function indexEntry(item) {
  const r = item.receipt;
  return {
    id: item.id,
    createdAt: item.createdAt,
    status: item.status,
    state: item.state,
    kind: item.kind ?? null,
    title: item.title || item.input?.title || item.input?.url || (item.input?.text || "").slice(0, 80) || item.file?.name || "Untitled",
    summary: (item.summary ?? "").slice(0, 280),
    why: item.why ?? null,
    tags: item.tags ?? [],
    due: item.due ?? null,
    host: hostOf(item.link?.url ?? item.input?.url),
    url: item.link?.url ?? item.input?.url ?? null,
    file: item.file ? { mime: item.file.mime } : null,
    amount: r?.total ?? null,
    currency: r?.currency ?? null,
    merchant: r?.merchant ?? null,
    source: item.source,
    leaseUntil: item.leaseUntil ?? null,
  };
}

async function updateIndex(month, change) {
  const s = store();
  const key = `index/${month}`;
  for (let attempt = 0; attempt < 10; attempt++) {
    const cur = await s.getWithMetadata(key, { type: "json" });
    const next = change(cur?.data ?? []);
    const res = await s.setJSON(key, next, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (res.modified) return;
    await sleep(40 * 2 ** attempt + Math.random() * 60);
  }
  throw new Error(`Couldn't update ${key} after several tries.`);
}

const upsert = (entry) => (list) => {
  const out = list.filter((e) => e.id !== entry.id);
  out.push(entry);
  out.sort((a, b) => (a.id < b.id ? 1 : -1));
  return out;
};

export async function getItem(id) {
  if (!/^\d{14}-[0-9a-f]{6}$/.test(id)) return null;
  return store().get(`items/${id}`, { type: "json" });
}

export async function createItem(fields) {
  const now = new Date();
  const item = {
    id: newId(now), createdAt: now.toISOString(), updatedAt: now.toISOString(),
    status: "pending", state: "open", notes: [], tags: [], ...fields,
  };
  await store().setJSON(`items/${item.id}`, item);
  await updateIndex(monthOf(item.id), upsert(indexEntry(item)));
  return item;
}

// Read-modify-write on one item. `change` may return false to skip the write.
export async function updateItem(id, change) {
  const s = store();
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await s.getWithMetadata(`items/${id}`, { type: "json" });
    if (!cur) return null;
    const item = structuredClone(cur.data);
    if ((await change(item)) === false) return null;
    item.updatedAt = new Date().toISOString();
    const res = await s.setJSON(`items/${id}`, item, { onlyIfMatch: cur.etag });
    if (res.modified) {
      await updateIndex(monthOf(id), upsert(indexEntry(item)));
      return item;
    }
    await sleep(30 * 2 ** attempt + Math.random() * 50);
  }
  throw new Error(`Couldn't update item ${id}.`);
}

export async function deleteItem(id) {
  const item = await getItem(id);
  if (!item) return false;
  const s = store();
  if (item.file) await s.delete(`files/${id}`);
  await s.delete(`items/${id}`);
  await updateIndex(monthOf(id), (list) => list.filter((e) => e.id !== id));
  return true;
}

export async function listEntries() {
  const s = store();
  const { blobs } = await s.list({ prefix: "index/" });
  const months = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return months.flat().filter(Boolean).sort((a, b) => (a.id < b.id ? 1 : -1));
}

export async function putFile(id, bytes, meta) {
  await store().set(`files/${id}`, bytes, { metadata: meta });
}
export async function getFile(id) {
  const r = await store().getWithMetadata(`files/${id}`, { type: "arrayBuffer" });
  return r ? { bytes: new Uint8Array(r.data), meta: r.metadata } : null;
}

// Small key/value helpers (Telegram message links, de-duplication).
export async function remember(key, value) { await store().setJSON(`kv/${key}`, value); }
export async function recall(key) { return store().get(`kv/${key}`, { type: "json" }); }
// True the first time a key is seen; false after that.
export async function firstTime(key) {
  const res = await store().setJSON(`seen/${key}`, { at: Date.now() }, { onlyIfNew: true });
  return res.modified;
}

// Safety net, run by the sweep: puts back any item missing from its month's index
// and drops index entries whose item has gone.
export async function reconcileIndex() {
  const s = store();
  const itemIds = new Set();
  for await (const page of s.list({ prefix: "items/", paginate: true })) {
    for (const b of page.blobs) itemIds.add(b.key.slice("items/".length));
  }
  const { blobs } = await s.list({ prefix: "index/" });
  const indexed = new Set();
  let removed = 0;
  for (const b of blobs) {
    const list = (await s.get(b.key, { type: "json" })) ?? [];
    const stale = list.filter((e) => !itemIds.has(e.id));
    for (const e of list) if (itemIds.has(e.id)) indexed.add(e.id);
    if (stale.length) {
      removed += stale.length;
      await updateIndex(b.key.slice("index/".length), (cur) => cur.filter((e) => itemIds.has(e.id)));
    }
  }
  const missing = [...itemIds].filter((id) => !indexed.has(id));
  for (const id of missing) {
    const item = await getItem(id);
    if (item) await updateIndex(monthOf(id), upsert(indexEntry(item)));
  }
  // Entries still marked as waiting are cheap to check against their item.
  let refreshed = 0;
  for (const e of (await listEntries()).filter((x) => x.status === "pending" || x.status === "working")) {
    const item = await getItem(e.id);
    if (item && item.status !== e.status) { await updateIndex(monthOf(e.id), upsert(indexEntry(item))); refreshed++; }
  }
  return { added: missing.length, removed, refreshed };
}
