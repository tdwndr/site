// Sign-in for the web archive (a signed cookie) and the capture token for Shortcuts.
import { createHmac, timingSafeEqual } from "node:crypto";
import { config, derive, keys } from "./config.mjs";

const COOKIE = "butler_session";
const DAYS = 180;

function equal(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

const sign = (exp) => createHmac("sha256", derive("session-key", 64)).update(`v1.${exp}`).digest("base64url");

export function checkPassword(given) {
  return Boolean(config.password) && equal(given, config.password);
}

export function sessionCookie() {
  const exp = Date.now() + DAYS * 864e5;
  return `${COOKIE}=v1.${exp}.${sign(exp)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}
export const clearCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

function hasSession(req) {
  const raw = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [v, exp, sig] = raw.slice(COOKIE.length + 1).split(".");
  return v === "v1" && Number(exp) > Date.now() && equal(sig, sign(exp));
}

function hasToken(req, formToken) {
  const h = req.headers.get("authorization") ?? "";
  const given = h.startsWith("Bearer ") ? h.slice(7).trim() : (req.headers.get("x-butler-token") ?? formToken);
  return Boolean(given) && equal(given, keys.capture);
}

export function authorised(req, { allowToken = false, formToken = null } = {}) {
  return hasSession(req) || (allowToken && hasToken(req, formToken));
}

// Cookie-authenticated writes must come from this site, or from the browser itself
// (the Android share sheet posts with no initiating site: Sec-Fetch-Site "none").
export function sameOrigin(req) {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === new URL(req.url).host; } catch { return false; }
}
