// Files one item with Claude: decides what it is, which part of life it belongs to and
// which collection it goes in, writes a title and summary, and pulls out the useful
// specifics (receipt totals, places, dates).
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { config, KIND_LABELS, localDate } from "./config.mjs";
import { Filing, FILING_RULES } from "./rules.mjs";

export { Filing };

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
  if (i.comment) lines.push(`\nTheir comment, sent with it:\n"""${i.comment}"""`);
  if (i.forwardedFrom) lines.push(`Forwarded from: ${i.forwardedFrom}`);
  if (i.title) lines.push(`Title given when shared: ${i.title}`);
  if (i.location) lines.push(`A location was shared: ${JSON.stringify(i.location)}`);
  if (item.notes?.length) lines.push(`\nNotes added later:\n${item.notes.map((n) => `- ${n.text}`).join("\n")}`);
  if (page) {
    lines.push(`\nLink: ${page.url}`);
    if (page.error) lines.push(`The page couldn't be read (${page.error}). File it from the address and their words.${page.titleFromAddress ? " The title below was made from the address." : ""}`);
    if (page.archived) lines.push(`Read from the Internet Archive's copy of ${page.archived}; prices and offers may have changed since.`);
    for (const [k, label] of [["siteName", "Site"], ["title", "Page title"], ["description", "Description"], ["type", "Page type"], ["published", "Published"]]) {
      if (page[k]) lines.push(`${label}: ${page[k]}`);
    }
    if (page.price) lines.push(`Price: ${page.price} ${page.priceCurrency ?? ""}`);
    if (page.jsonLd) lines.push(`Structured data:\n${page.jsonLd}`);
    if (page.text) lines.push(`Page text:\n"""${page.text}"""`);
  }
  const { session = [], collections = [], unsorted = [], corrections = [], matches = [] } = context;
  if (matches.length) lines.push(`\nPossible matches: earlier items this message may be an update on:\n${matches.map((m) => `- id ${m.id}: ${m.title}${m.category ? ` [${m.category}]` : ""}${m.sent ? `, saved ${m.sent}` : ""}${m.summary ? `. ${m.summary}` : ""}`).join("\n")}`);
  if (corrections.length) lines.push(`\nCorrections they made by hand (newest first):\n${corrections.map((c) => `- ${c.title}${c.source ? ` (${c.source})` : ""}: filed as ${[c.filedAs.category, c.filedAs.area, c.filedAs.collection ?? "no collection"].join(", ")}; they changed it to ${[c.changedTo.category, c.changedTo.area, c.changedTo.collection ?? "no collection"].join(", ")}`).join("\n")}`);
  if (session.length) lines.push(`\nSent in the same session (minutes apart, often unrelated):\n${session.map((s) => `- ${s.title}${s.summary ? `: ${s.summary}` : ""}`).join("\n")}`);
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
    system: FILING_RULES,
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
