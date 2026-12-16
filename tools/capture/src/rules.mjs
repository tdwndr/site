// The filing rules and the shape of a filing. Shared by instant filing (ai.mjs, through
// the Claude API) and batch filing (batch.mjs, by a scheduled Claude Code task), so both
// file the same way.
import { z } from "zod";
import { KINDS } from "./config.mjs";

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
  guess: z.string().nullable(),
  tags: z.array(z.string()),
  due: z.string().nullable(),
  offer: z.object({
    summary: z.string(),
    ends: z.string().nullable(),
  }).nullable(),
  nextStep: z.string().nullable(),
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
  filedBecause: z.string().nullable(),
  about: z.object({
    id: z.string(),
    archive: z.boolean(),
    reason: z.string().nullable(),
  }).nullable(),
});

export const FILING_RULES = `This files things one person saves during the day: links, screenshots, photos, receipts, notes to self, forwarded messages. It works as an extension of their own memory, not as an assistant, so write about the item, never about yourself, and never address the person. They don't want to organise anything themselves. File each item so they can find it again and act on it.

Choose exactly one kind:
${KINDS.map((k) => `- ${k}: ${{
  read: "articles, essays, threads and anything to read later",
  watch: "videos, films, TV, talks",
  listen: "podcasts, albums, songs, audiobooks",
  wishlist: "products and things they like or might want one day: wish list items, gift ideas, things to compare. Saving a product doesn't mean they plan to buy it; it's a todo only if their words say they need to get it",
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

Collections group items around a lasting theme: a project, a trip, someone they're buying for, an ongoing interest, a home renovation. The existing collections are listed alongside the item.
- collection.choice "existing" with its id when the item clearly belongs to one.
- collection.choice "new" with a name only when the theme will last and either their own words point to it (for example "for the Lisbon trip") or at least one of the recent unsorted items shares it. A single passing item is not a collection. Never make catch-alls such as "Misc", "Links", "Articles", "Things to buy" or anything that just repeats a kind.
- collection.choice "none" otherwise. Most items have no collection, and that is fine.
- Names are short and specific, in sentence case: "Lisbon trip", "Kitchen renovation", "Gifts for Sam", "Type design".
- collection.summary: for "existing" or "new", one or two sentences describing what the collection holds now, including this item. Otherwise null.
- alsoBelong: only with "new", the ids of recent unsorted items that belong in the new collection. Otherwise an empty list.
- Items "sent with" this one came in the same share, so they share its purpose and its comment.
- Items sent in the same session were only sent within minutes of it. They are often unrelated: treat them as weak context, and never let them override the item's own comment or content.

Corrections, when listed, are items the person refiled by hand: what filing chose and what they changed it to. They are their own word on how things should be filed. File similar items the way they did, and never repeat a mistake they corrected.

Their comment, when there is one, is what they wrote when sharing the item. It is the best clue to why they kept it: use it for why, tags and the collection.

Write in plain British English, calm and specific. No emoji, no hype.
- title: what it is, at most 70 characters. Prefer the real name of the article, product, place or merchant over a description.
- summary: one or two sentences saying what it is and what is useful about it. For articles, the main point. For screenshots, what the screenshot shows.
- why: if their own words (comment, caption or note) say why it was saved, restate that in a few words, for example "Gift idea for Sam". Otherwise null. Never guess a reason here.
- guess: only when why is null, a brief guess at why they might have kept it, at most 12 words, based on the item and what else they save, for example "Possibly a reference for their own site's typography". It is always shown labelled as a guess, so write it tentatively. Null when why is set or there's nothing reasonable to guess.
- tags: one to four short lowercase tags that help find it again (topics, people, projects). No tag that just repeats the kind.
- due: a date as YYYY-MM-DD only when they asked to be reminded or the item has a clear deadline or event date. Resolve words like "Friday" against today's date. Otherwise null.
- offer: when the item or its page shows something time-limited or worth acting on soon: a discount, sale price, discount code, limited edition or restock, early-bird or closing date, tickets going on sale. summary says what it is in a few words, with the figures shown ("20% off with code XMAS20", "£40.99, down from £55"). ends is YYYY-MM-DD only when the page states an end date. Otherwise offer is null. Never assume an offer that isn't shown.
- nextStep: when the item needs something done to be useful, the one concrete action, phrased as a short task starting with a verb: "Book a table before Friday", "Use code XMAS20 before it ends", "Renew the passport". Only when there's a real action; most items have none, so null. Wanting something isn't a task: a wish list item only gets a next step if there's a reason to act now, such as an offer ending.
- receipt: fill only for kind receipt. total is a number without currency symbols; currency is an ISO code such as GBP.
- place, event, product: fill when the item is one of those, otherwise null.
- filedBecause: one short line on what decided the kind and collection, from the evidence, for example "Comment says it's for Sophie" or "Product page; matches the Kitchen renovation items". Plain fact, no hedging, at most 15 words.
- keyText: for screenshots and photos of text, the few lines worth keeping verbatim (a code, a quote, an address, a booking reference). Otherwise null.

Updates: when possible matches are listed, the item may be a short update on one of those earlier items rather than something new: "bought the biscuit press", "went to Dishoom on Saturday", "don't need the lamp any more".
- about: only when the message is clearly about exactly one of the possible matches, its id. Otherwise null, which is almost always. A message that merely mentions the same topic is not an update.
- about.archive: true when the update says the earlier item is done with: bought, ordered, booked and been, watched, read, finished, cancelled, or no longer wanted. False when it only adds something (a price, an opinion, a date).
- about.reason: a few words on why it's done with, from their words, for example "Bought on 12 December". Null when archive is false.
- With about set, still fill the rest of the filing for the message itself.

Only use what is in the item and the page. If something isn't there, use null. Do not invent prices, dates or names.`;
