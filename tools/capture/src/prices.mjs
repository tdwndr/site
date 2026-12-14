// Watching wish list prices: each product page is read again about once a day, and a
// price drop or a return to stock becomes an offer on the item. The morning nudge then
// mentions it, once, like any other offer. Plain code: no model is involved.
import { KIND_LABELS, localDate, sessionLabel } from "./config.mjs";
import { ensureDatabases, logRun, notion, plain, STATUS, text } from "./notion.mjs";
import { fetchLink as realFetchLink } from "./link.mjs";

let fetchLink = realFetchLink;
export function setPriceFetchForTests(fn) { fetchLink = fn; }

export const DROP = "Price down to ";
export const RESTOCK = "Back in stock";
const SYMBOL = { GBP: "£", EUR: "€", USD: "$" };
const money = (n, cur) => {
  const v = Number.isInteger(n) ? String(n) : n.toFixed(2);
  return SYMBOL[cur] ? `${SYMBOL[cur]}${v}` : `${v}${cur ? ` ${cur}` : ""}`;
};

// What a fresh look at the page means for the item. Small moves (under 3%, or under
// one unit of currency) are noise: shops round, add tax, change shipping.
export function compare(item, page) {
  const price = page.price != null ? Number(String(page.price).replace(/,/g, "")) : null;
  const cur = (page.priceCurrency || item.currency || null)?.toUpperCase() ?? null;
  const sameCurrency = !item.currency || !cur || item.currency === cur;
  const stock = page.availability ?? null;
  const out = { price: Number.isFinite(price) && price > 0 && sameCurrency ? price : null, currency: cur, stock, offer: undefined };
  // The first check only sets the starting point: the price filed may be another
  // size or colour than the one the page lists first.
  const was = item.checked ? item.amount : null;
  if (out.price != null && was != null) {
    if (was - out.price >= 1 && out.price <= was * 0.97) out.offer = `${DROP}${money(out.price, cur)} from ${money(was, cur)}`;
    // Back up again: an earlier drop is over.
    else if (out.price > was && item.offer?.startsWith(DROP)) out.offer = null;
  }
  if (out.offer === undefined && item.checked && stock === "in stock" && item.stock === "out of stock") {
    out.offer = out.price != null ? `${RESTOCK} at ${money(out.price, cur)}` : RESTOCK;
  }
  if (stock === "out of stock" && item.offer?.startsWith(RESTOCK)) out.offer = null;
  return out;
}

// Wish list items still open, with a link, least recently checked first.
export async function wishItems() {
  const { items } = await ensureDatabases();
  const out = [];
  let cursor;
  do {
    const res = await notion().dataSources.query({
      data_source_id: items.ds,
      filter: { and: [
        { property: "Category", select: { equals: KIND_LABELS.wishlist } },
        { property: "Status", select: { equals: STATUS.inbox } },
        { property: "Link", url: { is_not_empty: true } },
      ] },
      start_cursor: cursor, page_size: 100,
    });
    for (const p of res.results) {
      if (p.in_trash) continue;
      const P = p.properties;
      out.push({
        id: p.id.replace(/-/g, ""), title: plain(P.Name), link: P.Link.url,
        amount: P.Amount?.number ?? null, currency: P.Currency?.select?.name ?? null,
        stock: P.Stock?.select?.name ?? null, offer: plain(P.Offer) || null,
        checked: P["Price checked"]?.date?.start ?? null,
      });
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => (a.checked ?? "").localeCompare(b.checked ?? ""));
}

// Checks what hasn't been checked today, until the time runs out. Returns what changed.
export async function checkPrices({ now = new Date(), budgetMs = 20_000 } = {}) {
  const started = Date.now();
  const today = localDate(now).iso;
  const { items } = await ensureDatabases();
  const has = (name) => Boolean(items.properties[name]);
  const changes = [];
  let checked = 0;
  for (const item of await wishItems()) {
    if (Date.now() - started > budgetMs) break;
    if (item.checked && item.checked >= today) continue;
    const page = await fetchLink(item.link).catch((e) => ({ error: e.message }));
    checked++;
    const properties = has("Price checked") ? { "Price checked": { date: { start: today } } } : {};
    // A page that couldn't be read, or an archived copy, says nothing about today's price.
    const usable = page && !page.error && !page.archived && !page.binary;
    if (usable) {
      const r = compare(item, page);
      if (r.price != null) properties.Amount = { number: r.price };
      if (r.price != null && !item.currency && r.currency) properties.Currency = { select: { name: r.currency } };
      if (r.stock && has("Stock")) properties.Stock = { select: { name: r.stock } };
      if (r.offer !== undefined && has("Offer")) {
        properties.Offer = { rich_text: r.offer ? text(r.offer) : [] };
        // Cleared, so the next morning nudge mentions it once.
        if (r.offer) properties.Reminded = { date: null };
        changes.push({ id: item.id, title: item.title, offer: r.offer });
      }
    }
    if (Object.keys(properties).length) await notion().pages.update({ page_id: item.id, properties });
  }
  const news = changes.filter((c) => c.offer);
  if (news.length) {
    await logRun(`${sessionLabel(now)} · prices`, news.map((c) => [{ mention: c.id }, `: ${c.offer}`])).catch((e) => console.warn("Couldn't write the filing log:", e.message));
  }
  return { checked, changes };
}
