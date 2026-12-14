// Every five minutes: file anything that was saved to Notion but never filed, for
// example the end of a long list of links, or if Claude was briefly unavailable. Also
// makes any suggested change approved in Notion.
import { config as settings } from "../../tools/capture/src/config.mjs";
import { fileLeftovers } from "../../tools/capture/src/filing.mjs";
import { applyApproved } from "../../tools/capture/src/suggest.mjs";

export default async () => {
  if (!settings.notionToken || !settings.notionPageId) return;
  const done = await fileLeftovers();
  if (done) console.log(`Sweep filed ${done}.`);
  // Suggestions approved in Notion are made here, within five minutes.
  const approved = await applyApproved().catch((e) => { console.warn("Applying suggestions failed", e.message); return 0; });
  if (approved) console.log(`Made ${approved} approved suggestion(s).`);
};

export const config = { schedule: "*/5 * * * *" };
