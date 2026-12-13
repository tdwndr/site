// Telegram webhook: every message to the bot arrives here.
import { keys, useRequestOrigin } from "../butler/config.mjs";
import { handleUpdate } from "../butler/bot.mjs";
import { firstTime } from "../butler/store.mjs";
import { workThenChain } from "../butler/worker.mjs";

export default async (req, context) => {
  useRequestOrigin(req);
  if (req.headers.get("x-telegram-bot-api-secret-token") !== keys.telegramWebhook) {
    return new Response("Not allowed", { status: 401 });
  }
  const update = await req.json().catch(() => null);
  if (!update?.update_id) return new Response("ok");
  // Telegram re-sends an update if we were slow to answer; handle each one once.
  if (!(await firstTime(`tg-update-${update.update_id}`))) return new Response("ok");
  try {
    if (await handleUpdate(update)) context.waitUntil(workThenChain());
  } catch (e) {
    console.error("Telegram update failed", e);
  }
  return new Response("ok");
};

export const config = { path: "/api/butler/telegram", method: "POST" };
