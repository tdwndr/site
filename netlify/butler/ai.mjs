// Files one item with Claude: decides what it is, writes a title and summary, and
// pulls out the useful specifics (receipt totals, places, dates).
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config, KINDS, KIND_LABELS, localDate } from "./config.mjs";

export const Filing = z.object({
  kind: z.enum(KINDS),
  title: z.string(),
  summary: z.string(),
  why: z.string().nullable(),
  tags: z.array(z.string()),
  due: z.string().nullable(),
  receipt: z.object({
    merchant: z.string().nullable(),
    total: z.number().nullable(),
    currency: z.string().nullable(),
    date: z.string().nullable(),
    category: z.string().nullable(),
  }).nullable(),
  place: z.object({
    name: z.string(),
    area: z.string().nullable(),
    address: z.string().nullable(),
  }).nullable(),
  event: z.object({
    name: z.string(),
    date: z.string().nullable(),
    time: z.string().nullable(),
    venue: z.string().nullable(),
  }).nullable(),
  product: z.object({
    name: z.string(),
    price: z.number().nullable(),
    currency: z.string().nullable(),
    store: z.string().nullable(),
  }).nullable(),
  keyText: z.string().nullable(),
});

const SYSTEM = `You are a personal butler. Your owner forwards you things they come across during the day: links, screenshots, photos, receipts, notes to self, forwarded messages. They don't want to organise anything themselves. Your job is to file each item so they can find it again and act on it.

Choose exactly one kind:
${KINDS.map((k) => `- ${k}: ${{
  read: "articles, essays, threads and anything to read later",
  watch: "videos, films, TV, talks",
  listen: "podcasts, albums, songs, audiobooks",
  buy: "products, wishlist items, gift ideas, things to compare before buying",
  receipt: "receipts, invoices, order confirmations and bills (anything showing money already spent)",
  place: "restaurants, bars, shops, hotels, places to visit",
  recipe: "recipes and food to cook",
  event: "events, tickets, bookings, things happening on a date",
  todo: "tasks, reminders, things the owner has to do",
  idea: "ideas, inspiration, design references, quotes worth keeping",
  reference: "useful information to look up later: instructions, codes, addresses, documents, screenshots of facts",
  note: "anything else",
}[k]}`).join("\n")}

Write in plain British English, calm and specific. No emoji, no hype.
- title: what it is, at most 70 characters. Prefer the real name of the article, product, place or merchant over a description.
- summary: one or two sentences saying what it is and what is useful about it. For articles, the main point. For screenshots, what the screenshot shows.
- why: if the owner's own words (caption or note) say why they saved it, restate that in a few words, for example "Gift idea for Sam". Otherwise null. Never guess a reason.
- tags: one to four short lowercase tags that help find it again (topics, people, projects). No tag that just repeats the kind.
- due: a date as YYYY-MM-DD only when the owner asked to be reminded or the item has a clear deadline or event date. Resolve words like "Friday" against today's date. Otherwise null.
- receipt: fill only for kind receipt. total is a number without currency symbols; currency is an ISO code such as GBP.
- place, event, product: fill when the item is one of those, otherwise null.
- keyText: for screenshots and photos of text, the few lines worth keeping verbatim (a code, a quote, an address, a booking reference). Otherwise null.

Only use what is in the item and the page. If something isn't there, use null. Do not invent prices, dates or names.`;

let client;
function anthropic() {
  client ??= new Anthropic();
  return client;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const toB64 = (bytes) => Buffer.from(bytes).toString("base64");

// Builds the user message from everything we know about the item.
export function buildContent({ item, page, file, today }) {
  const content = [];
  const lines = [`Today is ${today.weekday} ${today.iso}.`, `Shared via: ${item.source}.`];
  if (file && IMAGE_TYPES.has(file.mime) && file.bytes.length <= 5_000_000) {
    content.push({ type: "image", source: { type: "base64", media_type: file.mime, data: toB64(file.bytes) } });
    lines.push("The attached image is the item.");
  } else if (file && file.mime === "application/pdf" && file.bytes.length <= 20_000_000) {
    content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: toB64(file.bytes) } });
    lines.push("The attached PDF is the item.");
  } else if (file) {
    lines.push(`A file was shared: ${file.name || "unnamed"} (${file.mime}). Its contents can't be read, so file it from the name and caption.`);
  }
  const i = item.input ?? {};
  if (i.text) lines.push(`\nThe owner's message:\n"""${i.text}"""`);
  if (i.forwardedFrom) lines.push(`Forwarded from: ${i.forwardedFrom}`);
  if (i.title) lines.push(`Title given when shared: ${i.title}`);
  if (i.location) lines.push(`A location was shared: ${JSON.stringify(i.location)}`);
  if (item.notes?.length) lines.push(`\nNotes the owner added later:\n${item.notes.map((n) => `- ${n.text}`).join("\n")}`);
  if (page) {
    lines.push(`\nLink: ${page.url}`);
    if (page.error) lines.push(`The page couldn't be read (${page.error}). File it from the address and the owner's words.`);
    for (const [k, label] of [["siteName", "Site"], ["title", "Page title"], ["description", "Description"], ["type", "Page type"], ["published", "Published"]]) {
      if (page[k]) lines.push(`${label}: ${page[k]}`);
    }
    if (page.price) lines.push(`Price: ${page.price} ${page.priceCurrency ?? ""}`);
    if (page.jsonLd) lines.push(`Structured data:\n${page.jsonLd}`);
    if (page.text) lines.push(`Page text:\n"""${page.text}"""`);
  }
  content.push({ type: "text", text: lines.join("\n") });
  return content;
}

export async function fileItem({ item, page, file }) {
  const today = localDate();
  const model = config.model;
  const params = {
    model,
    max_tokens: 4000,
    system: SYSTEM,
    output_config: { effort: config.effort, format: betaZodOutputFormat(Filing) },
    messages: [{ role: "user", content: buildContent({ item, page, file, today }) }],
  };
  // Server-side fallback keeps filing working if the main model declines a request.
  if (/^claude-(opus-5|sonnet-5-5|fable-5)/.test(model)) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }
  const res = await anthropic().beta.messages.parse(params);
  if (res.stop_reason === "refusal") throw new Error("Claude declined to file this item.");
  if (res.stop_reason === "max_tokens" || !res.parsed_output) throw new Error("Claude's answer was incomplete.");
  return res.parsed_output;
}

export { KIND_LABELS };
