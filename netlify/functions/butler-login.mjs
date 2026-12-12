// Web archive sign-in. Rate limited, so the password can't be guessed quickly.
import { checkPassword, clearCookie, sessionCookie } from "../butler/auth.mjs";

export default async (req) => {
  if (new URL(req.url).pathname.endsWith("/logout")) {
    return new Response(null, { status: 204, headers: { "set-cookie": clearCookie } });
  }
  const body = await req.json().catch(() => ({}));
  if (!checkPassword(body.password)) {
    await new Promise((r) => setTimeout(r, 600));
    return Response.json({ error: "That password isn’t right." }, { status: 401 });
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json", "set-cookie": sessionCookie() },
  });
};

export const config = {
  path: ["/api/butler/login", "/api/butler/logout"],
  method: "POST",
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
