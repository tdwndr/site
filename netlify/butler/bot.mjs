// Handles everything the owner sends the Telegram bot.
import { config } from "./config.mjs";
import { addNote, databaseUrl, setStatus, STATUS, trash } from "./notion.mjs";
import { downloadFile, esc, send, tg } from "./telegram.mjs";
import { entryButtons, entryFromMessage, filedMessage } from "./format.mjs";
import { fileAll, save } from "./filing.mjs";

const HELP = `Send me anything and I’ll file it in Notion: links, screenshots, photos, receipts, PDFs, voice notes, locations or a quick note to self. Add a caption to say why you saved it.

Paste a list of links (say, every tab in a Safari tab group) and I’ll file each one separately.

Reply to any of my messages to add a note to that entry.`;

function forwardedName(m) {
  const o = m.forward_origin;
  if (!o) return null;
  return o.sender_user ? [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(" ")
    : o.sender_user_name ?? o.chat?.title ?? o.sender_chat?.title ?? "someone";
}

// URLs hidden behind link text don't appear in the plain text.
const hiddenUrls = (m) => (m.entities ?? m.caption_entities ?? []).filter((e) => e.type === "text_link").map((e) => e.url);

function pickFile(m) {
  if (m.photo?.length) { const p = m.photo[m.photo.length - 1]; return { id: p.file_id, mime: "image/jpeg", name: "photo.jpg", size: p.file_size }; }
  const d = m.document ?? m.video ?? m.audio ?? m.voice ?? m.video_note ?? m.animation;
  if (d) return { id: d.file_id, mime: d.mime_type || "application/octet-stream", name: d.file_name ?? (m.voice ? "voice-note.ogg" : null), size: d.file_size };
  return null;
}

async function onButton(q) {
  const chatId = q.message?.chat?.id;
  const messageId = q.message?.message_id;
  const [action, id] = (q.data ?? "").split(":");
  const entry = entryFromMessage(q.message) ?? { id, url: null };
  const answer = (text) => tg("answerCallbackQuery", { callback_query_id: q.id, text }).catch(() => {});
  if (action === "x") {
    await trash(id);
    await tg("editMessageText", { chat_id: chatId, message_id: messageId, text: "Deleted. It’s in Notion’s trash for 30 days if you change your mind." });
    return answer("Deleted");
  }
  const done = action === "d";
  await setStatus(id, done ? STATUS.done : STATUS.inbox);
  if (entry.url) await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: entryButtons(entry, { done }) }).catch(() => {});
  return answer(done ? "Marked done" : "Back in your inbox");
}

// Saves and files a message. `later` receives the filing work, so the webhook can
// answer Telegram straight away and keep working in the background.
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
    await send(chatId, `Hello. I’m nearly set up. Your Telegram ID is <code>${esc(fromId)}</code>: add it to Netlify as <code>TELEGRAM_OWNER_ID</code>, redeploy, then send /start.`);
    return;
  }
  if (fromId !== String(config.ownerId)) { await send(chatId, "Sorry, I’m a private butler."); return; }

  if (m.text?.startsWith("/")) {
    const link = await databaseUrl().catch(() => null);
    await send(chatId, esc(HELP) + (link ? `\n\n<a href="${esc(link)}">Open your Butler database in Notion</a>` : ""));
    return;
  }

  // A reply to one of the butler's messages adds a note to that entry.
  if (m.reply_to_message && m.text) {
    const entry = entryFromMessage(m.reply_to_message);
    if (entry) {
      await addNote(entry.id, m.text);
      await send(chatId, "Added your note.", { reply_parameters: { message_id: m.message_id } });
      return;
    }
  }

  const f = pickFile(m);
  const location = m.venue
    ? { name: m.venue.title, address: m.venue.address, lat: m.venue.location.latitude, lng: m.venue.location.longitude }
    : m.location ? { lat: m.location.latitude, lng: m.location.longitude } : null;
  const text = [m.text ?? m.caption ?? "", ...hiddenUrls(m)].filter(Boolean).join("\n");
  if (!text && !f && !location) { await send(chatId, "I can’t keep that kind of message yet. Try a link, a photo, a file or some text."); return; }

  const ack = await send(chatId, "Got it. Filing…", { reply_parameters: { message_id: m.message_id } });
  const edit = (body) => tg("editMessageText", { chat_id: chatId, message_id: ack.message_id, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...body }).catch((e) => console.warn("Edit failed", e.message));

  await later((async () => {
    let entries;
    try {
      let file = null;
      if (f) {
        if (f.size && f.size > 20_000_000) throw new Error("Telegram only lets me fetch files up to 20 MB.");
        file = { bytes: await downloadFile(f.id), mime: f.mime, name: f.name };
      }
      entries = await save({ text, file, location, forwardedFrom: forwardedName(m) });
    } catch (e) {
      console.error("Saving failed", e);
      await edit({ text: `Couldn’t save that to Notion. ${esc(e.message)} Try sending it again.` });
      return;
    }

    if (entries.length > 1) {
      const link = await databaseUrl().catch(() => null);
      await edit({ text: `Saved ${entries.length} links to Notion. Filing them now.`, ...(link ? { reply_markup: { inline_keyboard: [[{ text: "Open in Notion", url: link }]] } } : {}) });
      await fileAll(entries);
      return;
    }
    const [entry] = entries;
    const [result] = (await fileAll(entries)).values();
    if (result?.ok) await edit({ text: filedMessage(result.filed), reply_markup: entryButtons(entry) });
    else await edit({ text: result ? `Saved to Notion, but I couldn’t file it: ${esc(result.reason)}.` : "Saved to Notion. Filing is taking a while; it’ll be done within a few minutes.", reply_markup: entryButtons(entry) });
  })());
}
