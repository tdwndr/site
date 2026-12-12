// Turns whatever was shared into saved items, ready to be filed.
import { createItem, putFile } from "./store.mjs";
import { extractUrls } from "./link.mjs";

const MAX_FILE = 20_000_000;

// A message that is mostly links (say, every tab from a Safari tab group) becomes one
// item per link. A link with a sentence around it stays as one item.
export function splitShare({ text = "", url = null }) {
  const urls = [...new Set([...(url ? [url] : []), ...extractUrls(text)])];
  if (urls.length <= 1) return [{ text: text.trim(), url: urls[0] ?? null, batch: false }];
  let rest = text;
  for (const u of urls) rest = rest.split(u).join(" ");
  rest = rest.replace(/\s+/g, " ").trim();
  if (rest.length > 60) return [{ text: text.trim(), url: urls[0], batch: false }];
  return urls.map((u) => ({ text: rest, url: u, batch: true }));
}

export async function capture({ source, text = "", url = null, title = null, file = null, telegram = null, forwardedFrom = null, location = null }) {
  if (file && file.bytes.length > MAX_FILE) throw new Error("That file is over 20 MB, which is more than I can keep.");
  const parts = file || location ? [{ text: text.trim(), url: url ?? extractUrls(text)[0] ?? null, batch: false }] : splitShare({ text, url });
  if (!parts[0].text && !parts[0].url && !file && !location) throw new Error("There was nothing to save.");
  const items = [];
  for (const p of parts) {
    const item = await createItem({
      source,
      input: { text: p.text || null, url: p.url, title, forwardedFrom, location },
      file: file ? { mime: file.mime, name: file.name ?? null, size: file.bytes.length } : null,
      telegram: telegram ? { ...telegram, batch: p.batch } : null,
    });
    if (file) await putFile(item.id, file.bytes, { mime: file.mime, name: file.name ?? "" });
    items.push(item);
  }
  return items;
}
