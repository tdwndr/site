// Every morning: rebuilds the briefing in Notion, and sends a short Telegram message if something saved is on offer or due within
// three days. Sends nothing when there's nothing to say.
import { config as settings } from "../../tools/capture/src/config.mjs";
import { refreshBriefing, sendNudges } from "../../tools/capture/src/digest.mjs";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId) return;
  // The briefing on the Notion page is rebuilt every morning, so its dates stay right.
  await refreshBriefing().catch((e) => console.warn("Couldn't update the briefing:", e.message));
  if (!settings.ownerId || !settings.telegramToken) return;
  const n = await sendNudges();
  if (n) console.log(`Nudged about ${n} item(s).`);
};

// 08:00 UTC: 8am in winter, 9am in summer, UK time.
export const config = { schedule: "0 8 * * *" };
