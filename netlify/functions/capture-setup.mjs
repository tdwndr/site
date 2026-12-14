// One-time set-up. Open /tools/capture/setup?key=<CAPTURE_SECRET> in a browser: it checks
// the settings, creates the Items and Collections databases and their views in Notion,
// connects the Telegram bot, and looks again for missing preview images. Safe to run again.
import { config as settings, env, isSecret, webhookSecret } from "../../tools/capture/src/config.mjs";
import { backfillFiledAs, databaseUrl, ensureDatabases } from "../../tools/capture/src/notion.mjs";
import { ensureViews } from "../../tools/capture/src/views.mjs";
import { tg } from "../../tools/capture/src/telegram.mjs";
import { fillMissingCovers } from "../../tools/capture/src/filing.mjs";
import { refreshBriefing, sendNudges, sendWeekly } from "../../tools/capture/src/digest.mjs";

const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function page(rows, ok) {
  const items = rows.map(([good, label, detail]) =>
    `<li><span class="${good ? "ok" : "no"}">${good ? "Ready" : "Not yet"}</span><span><b>${esc(label)}</b>${detail ? `<br>${detail}` : ""}</span></li>`).join("");
  return new Response(`<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Capture set-up</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#FAF8F3;color:#2A211B;max-width:38rem;margin:0 auto;padding:2rem 1.25rem}h1{font-weight:500;letter-spacing:-.02em}ul{list-style:none;padding:0}li{display:flex;gap:1rem;padding:.75rem 0;border-top:1px solid #DDDAD5}span.ok,span.no{font:13px/1.9 ui-monospace,monospace;min-width:4.5rem}.ok{color:#2F6B4F}.no{color:#A63D2F}a{color:#1A33F5}code{background:#E6E6F3;padding:.1em .3em;border-radius:4px}
@media (prefers-color-scheme:dark){body{background:#171410;color:#EDE8DE}li{border-color:#35322D}.ok{color:#7FC4A0}.no{color:#E58A7A}a{color:#8C9BFF}code{background:#222026}}</style></head>
<body><h1>${ok ? "Ready" : "Nearly there"}</h1><ul>${items}</ul>${ok ? "<p>Share something to the bot to try it. You can close this page.</p>" : "<p>Fix what’s marked “Not yet”, redeploy if you changed a setting, then reload this page.</p>"}</body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// "&try=weekly" or "&try=nudge" sends that message now, to check it works. A test
// weekly message doesn't count as having mentioned anything.
async function tryMessage(which) {
  const ok = (text) => new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  try {
    if (which === "weekly") return ok((await sendWeekly(new Date(), { test: true })) ? "Sent this week’s message to Telegram." : "Nothing to say this week, so nothing was sent.");
    if (which === "nudge") {
      await refreshBriefing();
      const n = await sendNudges();
      return ok(n ? `Sent a nudge about ${n} item${n === 1 ? "" : "s"}, and updated the briefing.` : "Nothing is on offer or due soon that hasn’t been mentioned, so nothing was sent. The briefing was updated.");
    }
    return ok("Use try=weekly or try=nudge.");
  } catch (e) {
    return new Response(`Couldn’t send it: ${e.message}`, { status: 500 });
  }
}

export default async (req) => {
  let allowed = false;
  const params = new URL(req.url).searchParams;
  try { allowed = isSecret(params.get("key")); } catch { /* CAPTURE_SECRET missing */ }
  if (!allowed) return new Response("Add ?key= followed by your CAPTURE_SECRET to the address.", { status: 401 });
  if (params.get("try")) return tryMessage(params.get("try"));

  const rows = [];
  if (settings.filing === "batch") {
    rows.push([true, "Filing", "Batch filing: items are saved straight away, then filed a few times a day by a scheduled Claude Code task. See <code>tools/capture/BATCH.md</code>."]);
  } else {
    rows.push([true, "Filing", `Instant filing with <code>${esc(settings.model)}</code>.`]);
  }

  let notionOk = false;
  let views = [];
  if (!settings.notionToken || !settings.notionPageId) {
    rows.push([false, "Notion", "Add <code>NOTION_TOKEN</code> and <code>NOTION_PAGE_ID</code> in Netlify."]);
  } else {
    try {
      const link = await databaseUrl();
      notionOk = true;
      const { notes } = await ensureDatabases();
      rows.push([true, "Notion", `Items, Collections, Profile and Suggestions are ready: <a href="${esc(link)}">open Items in Notion</a>.${notes.length ? `<br>${notes.map(esc).join("<br>")}` : ""}`]);
      views = await ensureViews().catch((e) => [[false, "Views", e.message]]);
      // Preview images missed earlier, found again. Nice to have, like the views.
      const covers = await fillMissingCovers({ budgetMs: 12_000 }).catch(() => null);
      // Items filed before corrections were tracked get a record of how they were filed.
      await backfillFiledAs().catch(() => 0);
      const briefed = await refreshBriefing().then(() => true, (e) => e.message);
      views.push([briefed === true, "Briefing", briefed === true ? "At the top of your page." : esc(briefed)]);
      if (covers?.added) views.push([true, "Covers", `Found ${covers.added} preview image${covers.added === 1 ? "" : "s"} that were missing.`]);
    } catch (e) {
      rows.push([false, "Notion", `Couldn’t reach your page: ${esc(e.message)}. Check the page is connected to your integration (••• menu → Connections).`]);
    }
  }

  let botOk = false;
  if (!settings.telegramToken) {
    rows.push([false, "Telegram bot", "Add <code>TELEGRAM_BOT_TOKEN</code> in Netlify."]);
  } else {
    const origin = new URL(req.url).origin;
    try {
      if (!origin.startsWith("https://")) throw new Error("Telegram needs an https address, so run set-up on your live site or a deploy preview");
      await tg("setWebhook", { url: `${origin}/tools/capture/telegram`, secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"], max_connections: 10 });
      await tg("setMyCommands", { commands: [{ command: "find", description: "Find something you saved" }, { command: "help", description: "How it works" }] });
      const bot = await tg("getMe");
      botOk = true;
      rows.push([true, "Telegram bot", `Connected <a href="https://t.me/${esc(bot.username)}">@${esc(bot.username)}</a> to <code>${esc(origin)}</code>.`]);
    } catch (e) {
      rows.push([false, "Telegram bot", esc(e.message)]);
    }
  }
  rows.push([Boolean(settings.ownerId), "Your Telegram ID", settings.ownerId ? "Only you can use the bot." : "Send your bot any message. It replies with your ID: add it as <code>TELEGRAM_OWNER_ID</code> and redeploy."]);

  // Views are nice to have: list them, but they don't block "Ready".
  const ready = rows.every(([good]) => good) && notionOk && botOk;
  return page([...rows, ...views.map(([good, label, detail]) => [good, label, good ? (detail ?? "Added.") : `${esc(detail)}. Capture still works; you can add this view by hand in Notion.`])], ready);
};

export const config = { path: "/tools/capture/setup", method: "GET" };
