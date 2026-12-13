// Files one item with Claude: decides what it is, which part of life it belongs to and
// which collection it goes in, writes a title and summary, and pulls out the useful
// specifics (receipt totals, places, dates).
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config, KINDS, KIND_LABELS, localDate } from "./config.mjs";

export const Filing = z.object({
  kind: z.enum(KINDS),
  area: z.enum(["personal", "work"]),
  collection: z.object({
    choice: z.enum(["existing", "new", "none"]),
    id: z.string().nullable(),
    name: z.string().nullable(),
    summary: z.string().nullable(),
  }),
  alsoBelong: z.array(z.string()),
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

const SYSTEM = `This files things one person saves during the day: links, screenshots, photos, receipts, notes to self, forwarded messages. It works as an extension of their own memory, not as an assistant, so write about the item, never about yourself, and never address the person. They don't want to organise anything themselves. File each item so they can find it again and act on it.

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
  todo: "tasks, reminders, things they have to do",
  idea: "ideas, inspiration, design references, quotes worth keeping",
  reference: "useful information to look up later: instructions, codes, addresses, documents, screenshots of facts",
  note: "anything else",
}[k]}`).join("\n")}

Choose the area:
- work: clearly about their job, colleagues, clients or professional projects.
- personal: everything else, including when unsure.

Collections group items around a lasting theme: a project, a trip, someone they're buying for, an ongoing interest, a home renovation. The existing collections are listed in the message.
- collection.choice "existing" with its id when the item clearly belongs to one.
- collection.choice "new" with a name only when the theme will last and either their own words point to it (for example "for the Lisbon trip") or at least one of the recent unsorted items shares it. A single passing item is not a collection. Never make catch-alls such as "Misc", "Links", "Articles", "Things to buy" or anything that just repeats a kind.
- collection.choice "none" otherwise. Most items have no collection, and that is fine.
- Names are short and specific, in sentence case: "Lisbon trip", "Kitchen renovation", "Gifts for Sam", "Type design".
- collection.summary: for "existing" or "new", one or two sentences describing what the collection holds now, including this item. Otherwise null.
- alsoBelong: only with "new", the ids of recent unsorted items that belong in the new collection. Otherwise an empty list.
- Items sent in the same session were sent together, minutes apart. They often share a purpose, so use them as context, but don't force them into the same collection.

Write in plain British English, calm and specific. No emoji, no hype.
- title: what it is, at most 70 characters. Prefer the real name of the article, product, place or merchant over a description.
- summary: one or two sentences saying what it is and what is useful about it. For articles, the main point. For screenshots, what the screenshot shows.
- why: if their own words (caption or note) say why it was saved, restate that in a few words, for example "Gift idea for Sam". Otherwise null. Never guess a reason.
- tags: one to four short lowercase tags that help find it again (topics, people, projects). No tag that just repeats the kind.
- due: a date as YYYY-MM-DD only when they asked to be reminded or the item has a clear deadline or event date. Resolve words like "Friday" against today's date. Otherwise null.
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
export function buildContent({ item, page, file, today, context = {} }) {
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
  if (i.sent) lines.push(`Sent: ${i.sent}`);
  if (i.text) lines.push(`\nTheir message:\n"""${i.text}"""`);
  if (i.forwardedFrom) lines.push(`Forwarded from: ${i.forwardedFrom}`);
  if (i.title) lines.push(`Title given when shared: ${i.title}`);
  if (i.location) lines.push(`A location was shared: ${JSON.stringify(i.location)}`);
  if (item.notes?.length) lines.push(`\nNotes added later:\n${item.notes.map((n) => `- ${n.text}`).join("\n")}`);
  if (page) {
    lines.push(`\nLink: ${page.url}`);
    if (page.error) lines.push(`The page couldn't be read (${page.error}). File it from the address and their words.`);
    for (const [k, label] of [["siteName", "Site"], ["title", "Page title"], ["description", "Description"], ["type", "Page type"], ["published", "Published"]]) {
      if (page[k]) lines.push(`${label}: ${page[k]}`);
    }
    if (page.price) lines.push(`Price: ${page.price} ${page.priceCurrency ?? ""}`);
    if (page.jsonLd) lines.push(`Structured data:\n${page.jsonLd}`);
    if (page.text) lines.push(`Page text:\n"""${page.text}"""`);
  }
  const { session = [], collections = [], unsorted = [] } = context;
  if (session.length) lines.push(`\nSent in the same session:\n${session.map((s) => `- ${s.title}${s.summary ? `: ${s.summary}` : ""}`).join("\n")}`);
  lines.push(collections.length
    ? `\nExisting collections:\n${collections.map((c) => `- id ${c.id}: ${c.name} (${c.area}${c.count != null ? `, ${c.count} items` : ""})${c.summary ? `. ${c.summary}` : ""}`).join("\n")}`
    : "\nThere are no collections yet.");
  if (unsorted.length) lines.push(`\nRecent unsorted items:\n${unsorted.map((u) => `- id ${u.id}: ${u.title}${u.category ? ` [${u.category}]` : ""}${u.summary ? `. ${u.summary.slice(0, 160)}` : ""}`).join("\n")}`);
  content.push({ type: "text", text: lines.join("\n") });
  return content;
}

export async function fileItem({ item, page, file, context }) {
  const today = localDate();
  const model = config.model;
  const params = {
    model,
    max_tokens: 4000,
    system: SYSTEM,
    output_config: { effort: config.effort, format: betaZodOutputFormat(Filing) },
    messages: [{ role: "user", content: buildContent({ item, page, file, today, context }) }],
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
