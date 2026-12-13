// The web archive's API. Everything here needs the signed-in cookie.
import { authorised, sameOrigin } from "../butler/auth.mjs";
import { config as settings, keys, KINDS, env, useRequestOrigin } from "../butler/config.mjs";
import { deleteItem, getFile, getItem, listEntries, updateItem } from "../butler/store.mjs";
import { tg } from "../butler/telegram.mjs";
import { workThenChain } from "../butler/worker.mjs";

const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const INLINE = /^(image\/(jpeg|png|gif|webp|heic|heif|avif)|application\/pdf|audio\/|video\/)/;

async function me() {
  return json({
    ai: Boolean(env("ANTHROPIC_API_KEY")),
    model: settings.model,
    telegram: { token: Boolean(settings.telegramToken), owner: Boolean(settings.ownerId) },
    siteUrl: settings.siteUrl,
    captureUrl: settings.siteUrl ? `${settings.siteUrl}/api/butler/capture` : null,
    token: keys.capture,
  });
}

async function connectTelegram() {
  if (!settings.telegramToken) return json({ error: "Add TELEGRAM_BOT_TOKEN in Netlify first, then redeploy." }, 400);
  if (!settings.siteUrl.startsWith("https://")) return json({ error: "Telegram needs an https address. Open this page on your live site or a deploy preview." }, 400);
  await tg("setWebhook", {
    url: `${settings.siteUrl}/api/butler/telegram`,
    secret_token: keys.telegramWebhook,
    allowed_updates: ["message", "callback_query"],
    max_connections: 10,
  });
  await tg("setMyCommands", {
    commands: [
      { command: "find", description: "Search everything you’ve saved" },
      { command: "recent", description: "The last ten things" },
      { command: "todo", description: "What’s due and still to do" },
      { command: "week", description: "This week’s round-up" },
      { command: "archive", description: "Open the web archive" },
      { command: "help", description: "What I can do" },
    ],
  });
  const bot = await tg("getMe");
  return json({ ok: true, username: bot.username, link: `https://t.me/${bot.username}` });
}

async function patchItem(id, body) {
  const updated = await updateItem(id, (it) => {
    if (body.state === "done" || body.state === "open") it.state = body.state;
    if (KINDS.includes(body.kind)) { it.kind = body.kind; it.kindLocked = true; }
    if (typeof body.title === "string" && body.title.trim()) it.title = body.title.trim().slice(0, 200);
    if (Array.isArray(body.tags)) it.tags = body.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 8);
    if (body.due === null || /^\d{4}-\d{2}-\d{2}$/.test(body.due ?? "")) it.due = body.due ?? null;
    if (typeof body.note === "string" && body.note.trim()) {
      it.notes = [...(it.notes ?? []), { text: body.note.trim().slice(0, 4000), at: new Date().toISOString() }];
      if (body.refile) { it.status = "pending"; it.attempts = 0; }
    }
  });
  return updated;
}

export default async (req, context) => {
  useRequestOrigin(req);
  if (!authorised(req)) return json({ error: "Not signed in." }, 401);
  if (req.method !== "GET" && !sameOrigin(req)) return json({ error: "Not allowed." }, 403);
  const path = new URL(req.url).pathname.replace(/^\/api\/butler\/?/, "").split("/").filter(Boolean);
  const [section, id, action] = path;

  try {
    if (section === "me") return me();
    if (section === "connect-telegram" && req.method === "POST") return connectTelegram();

    if (section === "items" && !id && req.method === "GET") return json({ items: await listEntries() });

    if (section === "items" && id) {
      if (req.method === "GET") {
        const item = await getItem(id);
        return item ? json({ item }) : json({ error: "Not found." }, 404);
      }
      if (req.method === "DELETE") return (await deleteItem(id)) ? json({ ok: true }) : json({ error: "Not found." }, 404);
      if (req.method === "POST" && action === "retry") {
        const item = await updateItem(id, (it) => { it.status = "pending"; it.attempts = 0; it.error = null; });
        if (!item) return json({ error: "Not found." }, 404);
        context.waitUntil(workThenChain());
        return json({ item });
      }
      if (req.method === "PATCH") {
        const body = await req.json().catch(() => ({}));
        const item = await patchItem(id, body);
        if (!item) return json({ error: "Not found." }, 404);
        if (item.status === "pending") context.waitUntil(workThenChain());
        return json({ item });
      }
    }

    if (section === "files" && id && req.method === "GET") {
      const f = await getFile(id);
      if (!f) return new Response("Not found", { status: 404 });
      const mime = f.meta?.mime || "application/octet-stream";
      const name = (f.meta?.name || id).replace(/["\\\r\n]/g, "");
      return new Response(f.bytes, {
        headers: {
          "content-type": mime,
          "content-disposition": `${INLINE.test(mime) ? "inline" : "attachment"}; filename="${name}"`,
          "cache-control": "private, max-age=86400",
          "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    }
    return json({ error: "Not found." }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: e.message || "Something went wrong." }, 500);
  }
};

export const config = {
  path: ["/api/butler/me", "/api/butler/connect-telegram", "/api/butler/items", "/api/butler/items/*", "/api/butler/files/*"],
};
