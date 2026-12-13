// Saves anything posted from an iOS Shortcut, the Android share sheet, a bookmarklet
// or the archive's own Add box. Accepts JSON, a normal form or a file upload.
import { useRequestOrigin } from "../butler/config.mjs";
import { authorised, sameOrigin } from "../butler/auth.mjs";
import { capture } from "../butler/ingest.mjs";
import { extractUrls } from "../butler/link.mjs";
import { workThenChain } from "../butler/worker.mjs";

const TEXTY = /^(text\/|application\/(json|x-url|xml))/;

async function readInput(req) {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const j = await req.json();
    return { text: j.text ?? "", url: j.url ?? null, title: j.title ?? null, token: j.token ?? null, file: null };
  }
  const form = await req.formData();
  const get = (k) => (typeof form.get(k) === "string" ? form.get(k) : null);
  let text = [get("text"), get("note")].filter(Boolean).join("\n");
  let file = null;
  for (const key of ["file", "item", "media"]) {
    const f = form.get(key);
    if (f && typeof f !== "string" && f.size > 0) {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const mime = (f.type || "application/octet-stream").split(";")[0];
      if (TEXTY.test(mime) && bytes.length < 200_000) {
        // Shortcuts sometimes sends shared text or links as a little text file.
        const asText = new TextDecoder().decode(bytes);
        if (!text.includes(asText.trim())) text = [text, asText.trim()].filter(Boolean).join("\n");
      } else {
        file = { bytes, mime, name: f.name || null };
        // When a photo is shared, Shortcuts' text version of it is just its file name.
        if (!extractUrls(text).length && /^[^\s/]+\.\w{2,5}$/.test(text.trim())) text = "";
      }
      break;
    }
  }
  return { text, url: get("url"), title: get("title"), token: get("token"), file };
}

export default async (req, context) => {
  useRequestOrigin(req);
  let input;
  try { input = await readInput(req); } catch { return Response.json({ error: "Couldn't read what was sent." }, { status: 400 }); }
  if (!authorised(req, { allowToken: true, formToken: input.token })) return Response.json({ error: "Not signed in." }, { status: 401 });
  if (!req.headers.get("authorization") && !req.headers.get("x-butler-token") && !input.token && !sameOrigin(req)) {
    return Response.json({ error: "Not allowed." }, { status: 403 });
  }
  const wantsPage = (req.headers.get("accept") ?? "").includes("text/html");
  try {
    const items = await capture({ source: new URL(req.url).searchParams.get("source") ?? "share", ...input });
    context.waitUntil(workThenChain());
    if (wantsPage) return Response.redirect(new URL(`/butler/?saved=${items.length}`, req.url), 303);
    return Response.json({ saved: items.length, ids: items.map((i) => i.id), message: items.length > 1 ? `Saved ${items.length} links` : "Saved" });
  } catch (e) {
    if (wantsPage) return Response.redirect(new URL(`/butler/?error=${encodeURIComponent(e.message)}`, req.url), 303);
    return Response.json({ error: e.message }, { status: 400 });
  }
};

export const config = { path: "/api/butler/capture", method: "POST" };
