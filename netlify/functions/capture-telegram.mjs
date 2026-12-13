// Telegram webhook: every message to the bot arrives here.
import { webhookSecret } from "../../tools/capture/src/config.mjs";
import { handleUpdate } from "../../tools/capture/src/bot.mjs";

export default async (req, context) => {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return new Response("Not allowed", { status: 401 });
  }
  const update = await req.json().catch(() => null);
  if (!update) return new Response("ok");
  try {
    // Answer Telegram quickly and file in the background, so it doesn't send the message again.
    await handleUpdate(update, (work) => context.waitUntil(work.catch((e) => console.error("Filing failed", e))));
  } catch (e) {
    console.error("Telegram update failed", e);
  }
  return new Response("ok");
};

export const config = { path: "/tools/capture/telegram", method: "POST" };
