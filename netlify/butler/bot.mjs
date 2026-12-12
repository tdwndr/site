// Handles everything the owner sends the Telegram bot.
import { config, KIND_LABELS, KINDS, localDate } from "./config.mjs";
import { capture } from "./ingest.mjs";
import { deleteItem, getItem, listEntries, recall, remember, updateItem } from "./store.mjs";
import { downloadFile, esc, send, tg } from "./telegram.mjs";
import { archiveLink, entryLine, filedMessage, itemButtons, moveButtons } from "./format.mjs";
import { weeklyMessage } from "./digest.mjs";
import { search } from "./search.mjs";

const HELP = `Send me anything and I’ll file it: links, screenshots, photos, receipts, PDFs, voice notes, locations, or a quick note to self. Add a caption to say why you saved it.

Paste a list of links (say, every tab in a Safari tab group) and I’ll file each one separately.

Reply to any of my messages to add a note to that item.

/find <words> searches everything
/recent shows the last ten things
/todo lists what’s due and still to do
/week sends this week’s round-up
/archive opens the web archive`;

function forwardedName(m) {
  const o = m.forward_origin;
  if (!o) return null;
  return o.sender_user ? [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(" ")
    : o.sender_user_name ?? o.chat?.title ?? o.sender_chat?.title ?? "someone";
}

// URLs hidden behind link text (text_link entities) don't appear in the plain text.
function hiddenUrls(m) {
  return (m.entities ?? m.caption_entities ?? []).filter((e) => e.type === "text_link").map((e) => e.url);
}

function pickFile(m) {
  if (m.photo?.length) { const p = m.photo[m.photo.length - 1]; return { id: p.file_id, mime: "image/jpeg", name: "photo.jpg", size: p.file_size }; }
  const d = m.document ?? m.video ?? m.audio ?? m.voice ?? m.video_note ?? m.animation;
  if (d) return { id: d.file_id, mime: d.mime_type || "application/octet-stream", name: d.file_name ?? (m.voice ? "voice-note.ogg" : null), size: d.file_size };
  return null;
}

async function linkReply(chatId, botMsgId, itemId, userMsgId) {
  await remember(`tg/${chatId}/${botMsgId}`, itemId);
  if (userMsgId) await remember(`tg/${chatId}/${userMsgId}`, itemId);
}

async function command(chatId, text) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ");
  const name = cmd.toLowerCase().replace(/@.*$/, "");
  if (name === "/start" || name === "/help") return send(chatId, esc(HELP));
  if (name === "/archive") {
    const link = archiveLink();
    return send(chatId, link ? `<a href="${link}">Open the archive</a>` : "Set the site address first (BUTLER_URL).");
  }
  const entries = await listEntries();
  if (name === "/find" || name === "/search") {
    if (!arg) return send(chatId, "Add some words after /find, for example: /find ramen");
    const hits = search(entries, arg).slice(0, 10);
    return send(chatId, hits.length ? [`<b>${hits.length === 10 ? "Top 10 matches" : `${hits.length} match${hits.length === 1 ? "" : "es"}`}</b>`, ...hits.map(entryLine)].join("\n") : `Nothing matches “${esc(arg)}”.`);
  }
  if (name === "/recent") {
    return send(chatId, entries.length ? ["<b>Recently saved</b>", ...entries.slice(0, 10).map(entryLine)].join("\n") : "Nothing saved yet.");
  }
  if (name === "/todo") {
    const todo = entries.filter((e) => e.state !== "done" && (e.kind === "todo" || e.due));
    todo.sort((a, b) => (a.due ?? "9") < (b.due ?? "9") ? -1 : 1);
    return send(chatId, todo.length ? ["<b>To do</b>", ...todo.slice(0, 20).map(entryLine)].join("\n") : "Nothing to do.");
  }
  if (name === "/week" || name === "/digest") return send(chatId, weeklyMessage(entries));
  return send(chatId, "I don’t know that command. Send /help to see what I can do.");
}

async function onCallback(q) {
  const chatId = q.message?.chat?.id;
  const msgId = q.message?.message_id;
  const [action, id, kind] = (q.data ?? "").split(":");
  const answer = (text) => tg("answerCallbackQuery", { callback_query_id: q.id, text }).catch(() => {});
  const item = await getItem(id);
  if (!item) { await answer("That item has gone."); return; }

  if (action === "x") {
    await deleteItem(id);
    await tg("editMessageText", { chat_id: chatId, message_id: msgId, text: `Deleted “${esc(item.title ?? "item")}”.`, parse_mode: "HTML" });
    return answer("Deleted");
  }
  if (action === "m") {
    await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: moveButtons(id) });
    return answer();
  }
  let updated = item;
  if (action === "d" || action === "o") updated = await updateItem(id, (it) => { it.state = action === "d" ? "done" : "open"; });
  if (action === "k" && KINDS.includes(kind)) updated = await updateItem(id, (it) => { it.kind = kind; it.kindLocked = true; });
  if (updated.status === "ready") {
    await tg("editMessageText", { chat_id: chatId, message_id: msgId, text: filedMessage(updated), parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: itemButtons(updated) });
  }
  return answer(action === "d" ? "Marked done" : action === "o" ? "Reopened" : action === "k" ? `Moved to ${KIND_LABELS[kind]}` : undefined);
}

// Returns true when new work was queued for the worker.
export async function handleUpdate(update) {
  if (update.callback_query) {
    if (String(update.callback_query.from?.id) !== String(config.ownerId)) return false;
    await onCallback(update.callback_query);
    return false;
  }
  const m = update.message ?? update.channel_post;
  if (!m) return false;
  const chatId = m.chat.id;
  const fromId = String(m.from?.id ?? "");

  if (!config.ownerId) {
    await send(chatId, `Hello. I’m not set up yet. Your Telegram ID is <code>${esc(fromId)}</code>: add it to Netlify as <code>TELEGRAM_OWNER_ID</code>, redeploy, then send /start.`);
    return false;
  }
  if (fromId !== String(config.ownerId)) {
    await send(chatId, "Sorry, I’m a private butler.");
    return false;
  }

  const text = m.text ?? m.caption ?? "";
  if (m.text && m.text.startsWith("/")) { await command(chatId, m.text); return false; }

  // A reply to one of the butler's messages adds a note to that item and re-files it.
  if (m.reply_to_message && m.text) {
    const itemId = await recall(`tg/${chatId}/${m.reply_to_message.message_id}`);
    if (itemId) {
      const updated = await updateItem(itemId, (it) => {
        it.notes = [...(it.notes ?? []), { text: m.text, at: new Date().toISOString() }];
        it.status = "pending";
        it.attempts = 0;
      });
      if (updated) {
        const r = await send(chatId, `Added your note to “${esc(updated.title ?? "that item")}”. Re-filing it now.`, { reply_parameters: { message_id: m.message_id } });
        await updateItem(itemId, (it) => { it.telegram = { ...(it.telegram ?? {}), chatId, replyId: r.message_id, batch: false }; });
        await linkReply(chatId, r.message_id, itemId);
        return true;
      }
    }
  }

  const f = pickFile(m);
  const location = m.venue
    ? { name: m.venue.title, address: m.venue.address, lat: m.venue.location.latitude, lng: m.venue.location.longitude }
    : m.location ? { lat: m.location.latitude, lng: m.location.longitude } : null;
  const fullText = [text, ...hiddenUrls(m)].filter(Boolean).join("\n");

  if (!fullText && !f && !location) {
    await send(chatId, "I can’t keep that kind of message yet. Try a link, a photo, a file or some text.");
    return false;
  }

  const ack = await send(chatId, "Got it. Filing…", { reply_parameters: { message_id: m.message_id } });
  try {
    let file = null;
    if (f) {
      if (f.size && f.size > 20_000_000) throw new Error("Telegram only lets me fetch files up to 20 MB.");
      file = { bytes: await downloadFile(f.id), mime: f.mime, name: f.name };
    }
    const items = await capture({
      source: "telegram", text: fullText, file, location,
      forwardedFrom: forwardedName(m),
      telegram: { chatId, messageId: m.message_id, replyId: ack.message_id },
    });
    if (items.length > 1) {
      await tg("editMessageText", { chat_id: chatId, message_id: ack.message_id, parse_mode: "HTML", text: `Saved ${items.length} links. I’ll file them over the next few minutes; send /recent to see them.` });
    } else {
      await linkReply(chatId, ack.message_id, items[0].id, m.message_id);
    }
    return true;
  } catch (e) {
    console.error("Capture failed", e);
    await tg("editMessageText", { chat_id: chatId, message_id: ack.message_id, text: `Couldn’t save that. ${e.message} Try sending it again.` }).catch(() => {});
    return false;
  }
}
