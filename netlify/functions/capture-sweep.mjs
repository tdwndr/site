// Every five minutes: file anything that was saved to Notion but never filed, for
// example the end of a long list of links, or if Claude was briefly unavailable.
import { config as settings } from "../capture/config.mjs";
import { fileLeftovers } from "../capture/filing.mjs";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId) return;
  const done = await fileLeftovers();
  if (done) console.log(`Sweep filed ${done}.`);
};

export const config = { schedule: "*/5 * * * *" };
