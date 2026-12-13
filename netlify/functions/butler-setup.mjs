// One-time set-up. Open /api/butler/setup?key=<BUTLER_SECRET> in a browser: it checks
// the settings, creates the Butler database in Notion and connects the Telegram bot.
import { config as settings, env, isSecret, webhookSecret } from "../butler/config.mjs";
import { databaseUrl } from "../butler/notion.mjs";
import { tg } from "../butler/telegram.mjs";

const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function page(rows, ok) {
  const items = rows.map(([good, label, detail]) =>
    `<li><span class="${good ? "ok" : "no"}">${good ? "Ready" : "Not yet"}</span><span><b>${esc(label)}</b>${detail ? `<br>${detail}` : ""}</span></li>`).join("");
  return new Response(`<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Butler set-up</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#FAF8F3;color:#2A211B;max-width:38rem;margin:0 auto;padding:2rem 1.25rem}h1{font-weight:500;letter-spacing:-.02em}ul{list-style:none;padding:0}li{display:flex;gap:1rem;padding:.75rem 0;border-top:1px solid #DDDAD5}span.ok,span.no{font:13px/1.9 ui-monospace,monospace;min-width:4.5rem}.ok{color:#2F6B4F}.no{color:#A63D2F}a{color:#1A33F5}code{background:#E6E6F3;padding:.1em .3em;border-radius:4px}
@media (prefers-color-scheme:dark){body{background:#171410;color:#EDE8DE}li{border-color:#35322D}.ok{color:#7FC4A0}.no{color:#E58A7A}a{color:#8C9BFF}code{background:#222026}}</style></head>
<body><h1>${ok ? "Your butler is ready" : "Nearly there"}</h1><ul>${items}</ul>${ok ? "<p>Share something to your bot to try it. You can close this page.</p>" : "<p>Fix what’s marked “Not yet”, redeploy if you changed a setting, then reload this page.</p>"}</body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export default async (req) => {
  let allowed = false;
  try { allowed = isSecret(new URL(req.url).searchParams.get("key")); } catch { /* BUTLER_SECRET missing */ }
  if (!allowed) return new Response("Add ?key= followed by your BUTLER_SECRET to the address.", { status: 401 });

  const rows = [];
  rows.push([Boolean(env("ANTHROPIC_API_KEY")), "Claude", env("ANTHROPIC_API_KEY") ? `Filing with <code>${esc(settings.model)}</code>.` : "Add <code>ANTHROPIC_API_KEY</code> in Netlify."]);

  let notionOk = false;
  if (!settings.notionToken || !settings.notionPageId) {
    rows.push([false, "Notion", "Add <code>NOTION_TOKEN</code> and <code>NOTION_PAGE_ID</code> in Netlify."]);
  } else {
    try {
      const link = await databaseUrl();
      notionOk = true;
      rows.push([true, "Notion", `Your Butler database is ready: <a href="${esc(link)}">open it in Notion</a>.`]);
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
      await tg("setWebhook", { url: `${origin}/api/butler/telegram`, secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"], max_connections: 10 });
      await tg("setMyCommands", { commands: [{ command: "help", description: "What I can do" }] });
      const bot = await tg("getMe");
      botOk = true;
      rows.push([true, "Telegram bot", `Connected <a href="https://t.me/${esc(bot.username)}">@${esc(bot.username)}</a> to <code>${esc(origin)}</code>.`]);
    } catch (e) {
      rows.push([false, "Telegram bot", esc(e.message)]);
    }
  }
  rows.push([Boolean(settings.ownerId), "Your Telegram ID", settings.ownerId ? "Only you can use the bot." : "Send your bot any message. It replies with your ID: add it as <code>TELEGRAM_OWNER_ID</code> and redeploy."]);

  return page(rows, rows.every(([good]) => good) && notionOk && botOk);
};

export const config = { path: "/api/butler/setup", method: "GET" };
