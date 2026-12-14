// Every six hours: reads wish list product pages again, at most once a day each, and
// marks a price drop or a return to stock as an offer for the morning nudge.
import { config as settings } from "../../tools/capture/src/config.mjs";
import { checkPrices } from "../../tools/capture/src/prices.mjs";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId) return;
  const { checked, changes } = await checkPrices();
  if (checked) console.log(`Checked ${checked} price(s); ${changes.length} change(s).`);
};

export const config = { schedule: "23 */6 * * *" };
