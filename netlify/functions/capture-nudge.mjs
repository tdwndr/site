// Every morning at 6:30 UK time: archives events that have passed, clears offers that
// have ended, rebuilds the briefing in Notion, and sends a short Telegram message if
// something saved is on offer or due within three days. Sends nothing when there's
// nothing to say.
import { config as settings, localDate, localIso } from "../../tools/capture/src/config.mjs";
import { refreshBriefing, sendNudges } from "../../tools/capture/src/digest.mjs";
import { archivePassedEvents } from "../../tools/capture/src/notion.mjs";
import { clearEndedOffers } from "../../tools/capture/src/prices.mjs";

// Runs at 05:30 and 06:30 UTC, and only goes ahead at 6:30 UK time, so it's 6:30 all
// year round.
export const isMorning = (now = new Date()) => localIso(now).slice(11, 13) === "06";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId || !isMorning()) return;
  // Events that have been and gone are archived, so they aren't brought up again.
  const passed = await archivePassedEvents(localDate().iso).catch((e) => { console.warn("Couldn't archive past events:", e.message); return []; });
  if (passed.length) console.log(`Archived ${passed.length} past event(s).`);
  // So do offers that have ended.
  const ended = await clearEndedOffers(localDate().iso).catch((e) => { console.warn("Couldn't clear ended offers:", e.message); return []; });
  if (ended.length) console.log(`Cleared ${ended.length} ended offer(s).`);
  // The briefing on the Notion page is rebuilt every morning, so its dates stay right.
  await refreshBriefing().catch((e) => console.warn("Couldn't update the briefing:", e.message));
  if (!settings.ownerId || !settings.telegramToken) return;
  const n = await sendNudges();
  if (n) console.log(`Nudged about ${n} item(s).`);
};

export const config = { schedule: "30 5,6 * * *" };
