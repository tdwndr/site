// Thin Telegram Bot API client.
import { config } from "./config.mjs";

export async function tg(method, body = {}) {
  const token = config.telegramToken;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set.");
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method} failed: ${j.description ?? res.status}`);
  return j.result;
}

// Downloads a file the owner sent. The Bot API serves files up to 20 MB.
export async function downloadFile(fileId) {
  const f = await tg("getFile", { file_id: fileId });
  const res = await fetch(`https://api.telegram.org/file/bot${config.telegramToken}/${f.file_path}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Couldn't download the file (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

export const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function send(chatId, html, extra = {}) {
  return tg("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });
}

// A reaction on the person's message: the quiet way of saying it was saved.
export const react = (chatId, messageId, emoji = "👍") =>
  tg("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] });
