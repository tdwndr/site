// Handles every message sent to the Telegram bot.
import { config } from "./config.mjs";
import { addNote, archiveItem, databaseUrl, itemsFromMessages } from "./notion.mjs";
import { downloadFile, esc, react, send, tg } from "./telegram.mjs";
import { absorbComment, attachComment, connectSession, couldBeComment, fileAll, save } from "./filing.mjs";
import { search, searchQuery, searchReply } from "./search.mjs";
import { decide } from "./suggest.mjs";

const HELP = `Anything sent here is filed in Notion: links, screenshots, photos, receipts, PDFs, voice notes, locations or a quick note. A comment saying why helps, and a comment added when sharing is kept with the share.

A list of links (every tab in a Safari tab group, say) is filed as separate items. A link sent again is noted on the item that has it, not saved twice.

Saved messages get a thumbs-up reaction; nothing else is sent unless something goes wrong. Reply to something you sent to add a note to it; a reply such as “bought it” or “watched it” archives it. A message such as “bought the biscuit press” does the same for the item it’s about.

To find something again, start a message with a question mark: ?font, ?lamp sophie, ?recipes. /find works too.`;

// Who a forwarded message came from, and when they first sent it.
function forwardedFrom(m) {
  const o = m.forward_origin;
  if (!o) return null;
  const who = o.sender_user ? [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(" ")
    : o.sender_user_name ?? o.chat?.title ?? o.sender_chat?.title ?? "someone";
  if (!o.date) return who;
  const when = new Date(o.date * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: config.timezone });
  return `${who}, ${when}`;
}

// URLs hidden behind link text don't appear in the plain text.
const hiddenUrls = (m) => (m.entities ?? m.caption_entities ?? []).filter((e) => e.type === "text_link").map((e) => e.url);

function pickFile(m) {
  if (m.photo?.length) { const p = m.photo[m.photo.length - 1]; return { id: p.file_id, mime: "image/jpeg", name: "photo.jpg", size: p.file_size }; }
  const d = m.document ?? m.video ?? m.audio ?? m.voice ?? m.video_note ?? m.animation;
  if (d) return { id: d.file_id, mime: d.mime_type || "application/octet-stream", name: d.file_name ?? (m.voice ? "voice-note.ogg" : null), size: d.file_size };
  return null;
}

// A reply saying something is done with: "bought it", "watched it", "don't need it".
export const FINISHED = /^\s*(?:(?:i'?ve|i have|i|we'?ve|we have|we|just|already|now)\s+)*(?:bought|got it|got one|ordered|purchased|booked|been|went|watched|read it|listened|finished|done|sorted|cancell?ed|returned|don'?t need|do not need|no longer (?:need|want)|not needed|not interested|archive)\b/i;

// "Do it" and "No thanks" under a suggestion in the weekly message. The row for that
// suggestion goes once it's answered.
async function onSuggestion(q, approve, id) {
  const { ok, message } = await decide(id, approve).catch((e) => ({ ok: false, message: `Couldn’t do that: ${e.message}` }));
  const rows = (q.message?.reply_markup?.inline_keyboard ?? []).filter((row) => !row.some((b) => (b.callback_data ?? "").endsWith(id)));
  await tg("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: rows } }).catch(() => {});
  return tg("answerCallbackQuery", { callback_query_id: q.id, text: message.slice(0, 190), show_alert: !ok }).catch(() => {});
}

// The only buttons are under suggestions: s:y:<id> or s:n:<id>.
async function onButton(q) {
  const [action, answer, id] = (q.data ?? "").split(":");
  if (action === "s" && id) return onSuggestion(q, answer === "y", id);
  return tg("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
}

// Saves and files a message. `later` receives the work, so the webhook can answer
// Telegram straight away and keep working in the background. Nothing is sent back when
// it works, apart from a reaction on the message; a message only says what went wrong.
export async function handleUpdate(update, later = (p) => p) {
  if (update.callback_query) {
    if (String(update.callback_query.from?.id) === String(config.ownerId)) await onButton(update.callback_query);
    return;
  }
  const m = update.message;
  if (!m) return;
  const chatId = m.chat.id;
  const fromId = String(m.from?.id ?? "");

  if (!config.ownerId) {
    await send(chatId, `Not set up yet. Your Telegram ID is <code>${esc(fromId)}</code>: add it to Netlify as <code>TELEGRAM_OWNER_ID</code>, redeploy, then send /start.`);
    return;
  }
  if (fromId !== String(config.ownerId)) { await send(chatId, "This bot is private."); return; }

  const saved = () => react(chatId, m.message_id).catch((e) => console.warn("Reaction failed", e.message));
  const problem = (html) => send(chatId, html, { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } }).catch((e) => console.warn("Reply failed", e.message));

  const query = m.text ? searchQuery(m.text) : null;
  if (query !== null) {
    try {
      const found = await search(query);
      await send(chatId, searchReply(query, found), { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } });
    } catch (e) {
      await problem(`Couldn’t search just now: ${esc(e.message)}`);
    }
    return;
  }

  if (m.text?.startsWith("/")) {
    const link = await databaseUrl().catch(() => null);
    await send(chatId, esc(HELP) + (link ? `\n\n<a href="${esc(link)}">Open Items in Notion</a>` : ""));
    return;
  }


  // A reply to something already saved adds a note to it, and archives it if the note
  // says it's done with.
  if (m.reply_to_message && m.text) {
    const ids = (await itemsFromMessages([m.reply_to_message.message_id]).catch(() => [])).map((x) => x.id);
    if (ids.length) {
      const finished = FINISHED.test(m.text.replace(/[’‘]/g, "'"));
      for (const id of ids) {
        await addNote(id, m.text, { why: !finished });
        if (finished) await archiveItem(id, m.text.trim().slice(0, 200));
      }
      await saved();
      return;
    }
  }

  const f = pickFile(m);
  const location = m.venue
    ? { name: m.venue.title, address: m.venue.address, lat: m.venue.location.latitude, lng: m.venue.location.longitude }
    : m.location ? { lat: m.location.latitude, lng: m.location.longitude } : null;
  const text = [m.text ?? m.caption ?? "", ...hiddenUrls(m)].filter(Boolean).join("\n");
  if (!text && !f && !location) { await problem("This kind of message can’t be kept yet. Try a link, a photo, a file or some text."); return; }
  const from = forwardedFrom(m);
  const sentAt = new Date((m.date ?? Date.now() / 1000) * 1000);
  const where = { messageId: m.message_id, sentAt };

  await later((async () => {
    // A comment sent with a share joins it, without a reaction of its own. The share
    // may still be on its way, so wait a moment before looking.
    if (couldBeComment({ text, file: f, location, from })) {
      if (config.commentWaitMs) await new Promise((r) => setTimeout(r, config.commentWaitMs));
      const joined = await attachComment(text, where).catch((e) => { console.warn("Comment lookup failed", e.message); return []; });
      if (joined.length) return;
    }

    let entries;
    try {
      let file = null;
      if (f) {
        if (f.size && f.size > 20_000_000) throw new Error("Telegram only allows files up to 20 MB to be fetched.");
        file = { bytes: await downloadFile(f.id), mime: f.mime, name: f.name };
      }
      entries = await save({ text, file, location, from, sentAt, messageId: m.message_id });
    } catch (e) {
      console.error("Saving failed", e);
      await problem(`Couldn’t save that to Notion. ${esc(e.message)} Try sending it again.`);
      return;
    }
    await saved();

    // The other order: a comment that arrived first and was saved as a note.
    if (!couldBeComment({ text, file: f, location, from })) {
      const comment = await absorbComment(entries, where).catch((e) => { console.warn("Comment lookup failed", e.message); return null; });
      if (comment) for (const e of entries) e.input.comment = comment.trim();
    }

    if (entries.every((e) => e.duplicate)) return;
    const session = await connectSession(entries);
    const results = await fileAll(entries, { session });
    const failed = [...results.values()].filter((r) => r && !r.ok);
    if (failed.length && config.filing !== "batch") {
      await problem(`Saved to Notion, but couldn’t file ${entries.length > 1 ? `${failed.length} of them` : "it"}: ${esc(failed[0].reason)}.`);
    }
  })());
}
