// Formatting for Telegram.

// The entry one of the bot's earlier replies is about, read from its buttons. Replies
// no longer carry buttons, but older ones are still in the chat.
export function entryFromMessage(message) {
  for (const row of message?.reply_markup?.inline_keyboard ?? []) {
    for (const b of row) {
      const m = b.callback_data?.match(/^[dox]:([0-9a-f]{32})$/);
      if (m) return { id: m[1], url: message.reply_markup.inline_keyboard.flat().find((x) => x.url)?.url ?? null };
    }
  }
  return null;
}
