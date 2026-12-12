// Hourly, but only speaks at 8am in the owner's time zone: what's due today, and on
// Sundays the weekly round-up.
import { config as settings, localDate } from "../butler/config.mjs";
import { dailyMessage, weeklyMessage } from "../butler/digest.mjs";
import { firstTime, listEntries } from "../butler/store.mjs";
import { send } from "../butler/telegram.mjs";

export default async () => {
  if (!settings.ownerId || !settings.telegramToken) return;
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: settings.timezone, hour: "2-digit", hourCycle: "h23" }).format(now));
  if (hour !== 8) return;
  const { iso, weekday } = localDate(now);
  if (!(await firstTime(`checkin-${iso}`))) return;
  const entries = await listEntries();
  const message = weekday === "Sunday" ? weeklyMessage(entries, now) : dailyMessage(entries, now);
  if (message) await send(settings.ownerId, message);
};

export const config = { schedule: "0 * * * *" };
