// Sunday evenings: a short round-up of the week, with what's worth acting on.
import { config as settings } from "../../tools/capture/src/config.mjs";
import { sendWeekly } from "../../tools/capture/src/digest.mjs";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId || !settings.ownerId || !settings.telegramToken) return;
  await sendWeekly();
};

// 18:00 UTC on Sundays: 6pm in winter, 7pm in summer, UK time.
export const config = { schedule: "0 18 * * 0" };
