// Reads a web page well enough to file it: title, description, site, main text and
// any structured data (recipes, products, events). No headless browser, so pages
// that need JavaScript give less, and Claude works with what there is.

const MAX_BYTES = 2_500_000;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

// Links as written in a message, without trailing punctuation.
export function rawUrls(text = "") {
  const found = text.match(/\bhttps?:\/\/[^\s<>"'`]+/gi) ?? [];
  return found.map((u) => u.replace(/[)\].,;:!?’”]+$/, ""));
}

// Advertising and share-tracking parameters, which say nothing about the page.
const TRACKING = /^(utm_\w+|tw_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|twclid|ttclid|igshid|igsh|mc_cid|mc_eid|_ga|_gl|li_fat_id|srsltid|ad_?id|campaign_id|ref_src|si)$/i;

export function cleanUrl(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  const keep = [...u.searchParams].filter(([k]) => !TRACKING.test(k));
  if (keep.length === [...u.searchParams].length) return url;
  u.search = new URLSearchParams(keep).toString();
  return u.toString();
}

// Links in a message, cleaned of tracking parameters.
export const extractUrls = (text = "") => rawUrls(text).map(cleanUrl);

function isFetchable(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const h = u.hostname;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h) || h.includes(":")) return false;
  return true;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", pound: "£", euro: "€" };
export function decodeEntities(s = "") {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? "");
  }
  return out;
}

const clean = (s) => decodeEntities(s).replace(/\s+/g, " ").trim();

// The first image in JSON-LD: "image" can be a string, an object or a list of either.
function jsonLdImage(jsonLd) {
  const m = jsonLd.match(/"image"\s*:\s*(\[\s*)?("([^"]+)"|\{[^}]*?"(?:url|contentUrl)"\s*:\s*"([^"]+)")/);
  return m ? (m[3] ?? m[4]).replace(/\\\//g, "/") : null;
}

// The page's preview image, as an absolute https address. Shops on Shopify and sites
// on Squarespace give it as http or without a scheme, which Notion won't show, so the
// address is upgraded; nearly every image host serves https.
function previewImage(meta, imageSrc, jsonLd, pageUrl) {
  const candidates = [
    meta["og:image:secure_url"], meta["og:image"], meta["og:image:url"], meta["twitter:image"], meta["twitter:image:src"],
    meta.image, imageSrc, jsonLdImage(jsonLd),
  ];
  for (const c of candidates) {
    if (!c || /^data:/i.test(c)) continue;
    try {
      const u = new URL(decodeEntities(c.trim()), pageUrl);
      if (u.protocol === "http:") u.protocol = "https:";
      if (u.protocol === "https:") return u.href;
    } catch {}
  }
  return null;
}

// A product's price, currency and stock from its structured data: the first offer's.
const STOCK = { instock: "In stock", instoreonly: "In stock", onlineonly: "In stock", limitedavailability: "In stock", preorder: "Pre-order", presale: "Pre-order", backorder: "Back order", outofstock: "Out of stock", soldout: "Out of stock", discontinued: "Out of stock" };
export function availabilityFrom(s) {
  const key = String(s ?? "").toLowerCase().replace(/^.*[/#]/, "").replace(/[^a-z]/g, "");
  return STOCK[key] ?? null;
}
export function offerFrom(jsonLd = "") {
  const i = jsonLd.search(/"offers"\s*:/);
  const part = i >= 0 ? jsonLd.slice(i, i + 3000) : jsonLd;
  const price = part.match(/"(?:price|lowPrice)"\s*:\s*"?(\d[\d,]*(?:\.\d+)?)"?/)?.[1]?.replace(/,/g, "") ?? null;
  const currency = part.match(/"priceCurrency"\s*:\s*"([A-Za-z]{3})"/)?.[1]?.toUpperCase() ?? null;
  const availability = availabilityFrom(part.match(/"availability"\s*:\s*"([^"]+)"/)?.[1]);
  return { price, currency, availability };
}

export function parseHtml(html, url) {
  const meta = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const k = (a.property || a.name || a.itemprop || "").toLowerCase();
    if (k && a.content && !(k in meta)) meta[k] = a.content.trim();
  }
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const rel = (name) => links.find((a) => (a.rel || "").toLowerCase().split(/\s+/).includes(name))?.href;
  const canonical = rel("canonical");

  const fullJsonLd = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1].trim()).join("\n");
  const jsonLd = fullJsonLd.slice(0, 4000);
  const offer = offerFrom(fullJsonLd);

  let body = html
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const main = body.match(/<article[\s\S]*<\/article>/i)?.[0] ?? body.match(/<main[\s\S]*<\/main>/i)?.[0];
  if (main && main.length > 800) body = main;
  else body = body.replace(/<(nav|footer|header|aside|form)[\s\S]*?<\/\1>/gi, " ");
  const text = clean(body.replace(/<\/(p|div|li|h\d|tr|br)>/gi, "\n").replace(/<[^>]+>/g, " ")).slice(0, 7000);

  let absCanonical = null;
  try { absCanonical = canonical ? new URL(canonical, url).href : null; } catch {}

  return {
    url: absCanonical && absCanonical.startsWith("http") ? absCanonical : url,
    title: clean(meta["og:title"] || meta["twitter:title"] || titleTag || "") || null,
    description: clean(meta["og:description"] || meta.description || meta["twitter:description"] || "") || null,
    siteName: meta["og:site_name"] || null,
    type: meta["og:type"] || null,
    image: previewImage(meta, rel("image_src"), jsonLd, url),
    published: meta["article:published_time"] || null,
    price: meta["product:price:amount"] || meta["og:price:amount"] || offer.price || null,
    priceCurrency: meta["product:price:currency"] || meta["og:price:currency"] || offer.currency || null,
    availability: availabilityFrom(meta["product:availability"] || meta["og:availability"]) ?? offer.availability ?? null,
    jsonLd: jsonLd || null,
    text: text || null,
  };
}

async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(size, MAX_BYTES));
  let o = 0;
  for (const c of chunks) { out.set(c.subarray(0, out.length - o), o); o += c.length; if (o >= out.length) break; }
  return out;
}

async function youtube(url, fetchImpl, signal) {
  const res = await fetchImpl(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal });
  if (!res.ok) return null;
  const j = await res.json();
  return { url, title: j.title, description: `Video by ${j.author_name}`, siteName: "YouTube", type: "video", image: j.thumbnail_url, text: null };
}

// Signs that a site answered with a bot check instead of the page.
const BLOCKED_TITLE = /^(just a moment|attention required|access denied|are you a robot|robot check|pardon our interruption|verify you are (a )?human|security check|forbidden|403|request blocked|one more step|captcha)/i;
export function looksBlocked(page) {
  if (!page || page.binary) return false;
  if (page.error) return /answered (401|403|406|429|451|503)|took too long|Couldn't load/.test(page.error);
  if (page.title && BLOCKED_TITLE.test(page.title)) return true;
  if (/enable (javascript|cookies)( and cookies)? to continue|checking your browser/i.test(page.text ?? "")) return true;
  return !page.title && !page.description && !page.text;
}

// A readable title from the address itself, for when the page can't be read at all:
// /product/alpha-running-backpack/ gives "Alpha running backpack".
export function titleFromAddress(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const seg = u.pathname.split("/").filter(Boolean).reverse()
    .map((x) => decodeURIComponent(x).replace(/\.(html?|php|aspx?)$/i, ""))
    .find((x) => /[a-z]{3}/i.test(x) && !/^(p|dp|product|products|item|items|collections?|shop|en|en-gb|uk|gb|index)$/i.test(x));
  if (!seg) return null;
  const words = seg.replace(/[-_+]+/g, " ").replace(/\b[0-9a-f]{8,}\b/gi, "").replace(/\s+/g, " ").trim();
  return words.length >= 3 ? words[0].toUpperCase() + words.slice(1).toLowerCase() : null;
}

// Link-preview crawlers that many sites let through to their preview tags, because
// that's how links show up in messages.
const PREVIEW_AGENTS = ["facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", "Twitterbot/1.0"];

async function attempt(url, { fetchImpl, timeoutMs, ua = UA }) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: "follow", signal,
      headers: { "user-agent": ua, accept: "text/html,application/xhtml+xml,application/pdf,image/*;q=0.8,*/*;q=0.5", "accept-language": "en-GB,en;q=0.9" },
    });
    const finalUrl = res.url || url;
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (!res.ok) return { url: finalUrl, error: `The site answered ${res.status}` };
    if (type.includes("application/pdf")) return { url: finalUrl, binary: { mime: "application/pdf", bytes: await readCapped(res) } };
    if (type.startsWith("image/")) return { url: finalUrl, binary: { mime: type.split(";")[0], bytes: await readCapped(res) } };
    const bytes = await readCapped(res);
    const charset = type.match(/charset=([\w-]+)/)?.[1] ?? "utf-8";
    let html;
    try { html = new TextDecoder(charset).decode(bytes); } catch { html = new TextDecoder().decode(bytes); }
    if (!type.includes("html") && !/^\s*</.test(html)) return { url: finalUrl, text: html.slice(0, 7000) };
    return parseHtml(html, finalUrl);
  } catch (e) {
    return { url, error: e.name === "TimeoutError" ? "The page took too long to load" : "Couldn't load the page" };
  }
}

// The Internet Archive's latest copy of a page, if it has one. Only the address is
// sent, and only for pages the site itself wouldn't serve.
async function fromArchive(url, { fetchImpl, timeoutMs }) {
  const res = await fetchImpl(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return null;
  const snap = (await res.json())?.archived_snapshots?.closest;
  if (!snap?.available || !snap.timestamp) return null;
  const page = await attempt(`https://web.archive.org/web/${snap.timestamp}id_/${url}`, { fetchImpl, timeoutMs });
  if (looksBlocked(page) || page.binary) return null;
  const t = snap.timestamp;
  return { ...page, url, archived: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` };
}

const archiveAllowed = () => (globalThis.Netlify?.env?.get?.("CAPTURE_ARCHIVE_FALLBACK") ?? process.env.CAPTURE_ARCHIVE_FALLBACK ?? "on") !== "off";

// Reads a link. Sites that turn away ordinary requests are tried as a link-preview
// crawler, then from the Internet Archive; failing all of that, the address itself
// gives a title, marked as such.
// `archive: false` skips the Internet Archive, for checks where an old copy is no use.
export async function fetchLink(url, { fetchImpl = fetch, timeoutMs = 8000, fallbackMs = 5000, archive = true } = {}) {
  if (!isFetchable(url)) return { url, error: "Not a public web address" };
  try {
    const host = new URL(url).hostname.replace(/^www\.|^m\./, "");
    if (host === "youtube.com" || host === "youtu.be") {
      const y = await youtube(url, fetchImpl, AbortSignal.timeout(timeoutMs)).catch(() => null);
      if (y) return y;
    }
  } catch {}
  const first = await attempt(url, { fetchImpl, timeoutMs });
  if (!looksBlocked(first)) return first;
  for (const ua of PREVIEW_AGENTS) {
    const page = await attempt(url, { fetchImpl, timeoutMs: fallbackMs, ua });
    if (!looksBlocked(page) && (page.title || page.binary)) return { ...page, via: "preview" };
  }
  if (archive && archiveAllowed()) {
    const archived = await fromArchive(url, { fetchImpl, timeoutMs: fallbackMs }).catch(() => null);
    if (archived) return archived;
  }
  const title = titleFromAddress(url);
  const error = first.error ?? "The site showed a bot check instead of the page";
  return { url: first.url ?? url, error, ...(title ? { title, titleFromAddress: true } : {}) };
}

// Coordinates from a Google or Apple Maps link, so a place can go on the map. Only
// coordinates written in the link itself count: they're never guessed.
export function coordsFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const google = /(^|\.)google\.[a-z.]+$/.test(u.hostname) && (u.hostname.startsWith("maps.") || u.pathname.startsWith("/maps"));
  if (!google && u.hostname !== "maps.apple.com") return null;
  const s = decodeURIComponent(u.pathname + u.search);
  const pair = (lat, lon) => {
    const a = Number(lat), b = Number(lon);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0) ? { lat: a, lon: b } : null;
  };
  const num = "(-?\\d{1,3}\\.\\d+)";
  let m;
  if ((m = s.match(new RegExp(`!3d${num}!4d${num}`)))) return pair(m[1], m[2]);
  if ((m = s.match(new RegExp(`@${num},${num}`)))) return pair(m[1], m[2]);
  for (const key of ["ll", "q", "query", "sll", "daddr", "center"]) {
    const v = u.searchParams.get(key);
    if (v && (m = v.match(new RegExp(`^\\s*${num}\\s*,\\s*${num}\\s*$`)))) return pair(m[1], m[2]);
  }
  return null;
}
