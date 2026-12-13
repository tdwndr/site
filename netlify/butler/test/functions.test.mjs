// Drives the Netlify function handlers the way Netlify would.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStore, fakeTelegram, fakeFiling, fakeLink } from "./helpers.mjs";
import { setWorkerDepsForTests } from "../worker.mjs";
import { keys } from "../config.mjs";
import { listEntries, getItem } from "../store.mjs";
import telegram from "../../functions/butler-telegram.mjs";
import captureFn from "../../functions/butler-capture.mjs";
import api from "../../functions/butler-api.mjs";
import login from "../../functions/butler-login.mjs";

let stop, tgFake;
const pending = [];
const context = { waitUntil: (p) => pending.push(p) };
const settle = async () => { while (pending.length) await pending.shift(); };
let updateId = 1;

before(async () => {
  stop = await startStore();
  tgFake = fakeTelegram();
  setWorkerDepsForTests({ fileItem: fakeFiling(), fetchLink: fakeLink });
});
after(async () => { tgFake.restore(); await stop(); });

const hook = (update, secret = keys.telegramWebhook) => telegram(new Request("https://example.test/api/butler/telegram", {
  method: "POST", headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" },
  body: JSON.stringify({ update_id: updateId++, ...update }),
}), context);
const msg = (fields, from = 42) => ({ message: { message_id: updateId * 10, chat: { id: from }, from: { id: from }, ...fields } });
const callsOf = (method) => tgFake.calls.filter((c) => c.method === method);

test("rejects webhook calls without the secret", async () => {
  assert.equal((await hook(msg({ text: "hi" }), "wrong")).status, 401);
});

test("a shared link is saved, filed and the reply is edited with the result", async () => {
  tgFake.calls.length = 0;
  await hook(msg({ text: "https://news.example/story" }));
  await settle();
  assert.equal(callsOf("sendMessage")[0].body.text, "Got it. Filing…");
  const edit = callsOf("editMessageText").at(-1);
  assert.match(edit.body.text, /Filed under <b>Read later<\/b>/);
  assert.match(edit.body.text, /Page at news\.example/);
  assert.ok(edit.body.reply_markup.inline_keyboard[0].some((b) => b.text === "Mark done"));
});

test("the same update delivered twice is handled once", async () => {
  const before = (await listEntries()).length;
  const body = JSON.stringify({ update_id: 999999, ...msg({ text: "only once" }) });
  const req = () => new Request("https://example.test/api/butler/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": keys.telegramWebhook }, body });
  await telegram(req(), context);
  await telegram(req(), context);
  await settle();
  assert.equal((await listEntries()).length, before + 1);
});

test("a tab dump becomes separate items with one summary reply", async () => {
  tgFake.calls.length = 0;
  const before = (await listEntries()).length;
  await hook(msg({ text: "https://a.example/1\nhttps://b.example/2\nhttps://c.example/3\nhttps://d.example/4" }));
  await settle();
  assert.equal((await listEntries()).length, before + 4);
  assert.match(callsOf("editMessageText")[0].body.text, /Saved 4 links/);
  assert.equal(callsOf("editMessageText").length, 1, "no per-link edits for a batch");
});

test("photos are downloaded and filed as receipts", async () => {
  tgFake.calls.length = 0;
  await hook(msg({ photo: [{ file_id: "small", file_size: 10 }, { file_id: "big", file_size: 100 }], caption: "lunch" }));
  await settle();
  assert.equal(callsOf("getFile")[0].body.file_id, "big");
  assert.match(callsOf("editMessageText").at(-1).body.text, /£4\.50 at Pret/);
});

test("replying to the butler adds a note and re-files", async () => {
  tgFake.calls.length = 0;
  await hook(msg({ text: "https://shop.example/lamp" }));
  await settle();
  const item = (await listEntries()).find((e) => e.url === "https://shop.example/lamp");
  const full = await getItem(item.id);
  await hook(msg({ text: "for Sam", reply_to_message: { message_id: full.telegram.replyId } }));
  await settle();
  const after = await getItem(item.id);
  assert.equal(after.notes[0].text, "for Sam");
  assert.equal(after.status, "ready");
});

test("buttons mark done, move and delete", async () => {
  const item = (await listEntries()).find((e) => e.url === "https://shop.example/lamp");
  const press = (data) => hook({ callback_query: { id: "q", from: { id: 42 }, data, message: { message_id: 5, chat: { id: 42 } } } });
  await press(`d:${item.id}`);
  assert.equal((await getItem(item.id)).state, "done");
  await press(`k:${item.id}:buy`);
  const moved = await getItem(item.id);
  assert.equal(moved.kind, "buy");
  assert.ok(moved.kindLocked);
  await press(`x:${item.id}`);
  assert.equal(await getItem(item.id), null);
});

test("strangers are turned away and nothing is saved", async () => {
  const before = (await listEntries()).length;
  tgFake.calls.length = 0;
  await hook(msg({ text: "https://spam.example" }, 7));
  assert.equal((await listEntries()).length, before);
  assert.match(callsOf("sendMessage")[0].body.text, /private butler/);
});

test("commands answer from the archive", async () => {
  tgFake.calls.length = 0;
  await hook(msg({ text: "/find story" }));
  assert.match(callsOf("sendMessage")[0].body.text, /Page at news\.example/);
  await hook(msg({ text: "/week" }));
  assert.match(callsOf("sendMessage")[1].body.text, /this week/);
});

test("the share endpoint takes JSON with the token and files with a form", async () => {
  const noAuth = await captureFn(new Request("https://example.test/api/butler/capture", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) }), context);
  assert.equal(noAuth.status, 401);

  const res = await captureFn(new Request("https://example.test/api/butler/capture", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${keys.capture}` },
    body: JSON.stringify({ text: "Remember to book the MOT" }),
  }), context);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).saved, 1);

  const form = new FormData();
  form.set("file", new File([new Uint8Array([0xff, 0xd8, 0xff])], "IMG_0001.jpeg", { type: "image/jpeg" }));
  form.set("text", "IMG_0001.jpeg");
  form.set("token", keys.capture);
  const res2 = await captureFn(new Request("https://example.test/api/butler/capture?source=shortcut", { method: "POST", body: form }), context);
  const out = await res2.json();
  await settle();
  const saved = await getItem(out.ids[0]);
  assert.equal(saved.file.mime, "image/jpeg");
  assert.equal(saved.input.text, null, "the file name isn't kept as a note");
  assert.equal(saved.source, "shortcut");

  const form2 = new FormData();
  form2.set("item", new File(["https://shared.example/page"], "link.txt", { type: "text/plain" }));
  form2.set("token", keys.capture);
  const res3 = await captureFn(new Request("https://example.test/api/butler/capture", { method: "POST", body: form2 }), context);
  const saved3 = await getItem((await res3.json()).ids[0]);
  assert.equal(saved3.input.url, "https://shared.example/page");
  await settle();
});

test("web sign-in, list, edit and file download", async () => {
  const bad = await login(new Request("https://example.test/api/butler/login", { method: "POST", body: JSON.stringify({ password: "nope" }) }));
  assert.equal(bad.status, 401);
  const ok = await login(new Request("https://example.test/api/butler/login", { method: "POST", body: JSON.stringify({ password: "open sesame" }) }));
  const cookie = ok.headers.get("set-cookie").split(";")[0];
  const call = (path, init = {}) => api(new Request(`https://example.test${path}`, { ...init, headers: { cookie, origin: "https://example.test", ...(init.headers ?? {}) } }), context);

  assert.equal((await api(new Request("https://example.test/api/butler/items"), context)).status, 401);
  const { items } = await (await call("/api/butler/items")).json();
  assert.ok(items.length > 5);
  const receipt = items.find((e) => e.file?.mime === "image/jpeg");
  const patched = await (await call(`/api/butler/items/${receipt.id}`, { method: "PATCH", body: JSON.stringify({ kind: "reference", state: "done", tags: ["Car"] }) })).json();
  assert.equal(patched.item.kind, "reference");
  assert.deepEqual(patched.item.tags, ["car"]);
  const file = await call(`/api/butler/files/${receipt.id}`);
  assert.equal(file.headers.get("content-type"), "image/jpeg");
  assert.match(file.headers.get("content-security-policy"), /sandbox/);
  const cross = await call(`/api/butler/items/${receipt.id}`, { method: "DELETE", headers: { origin: "https://evil.example" } });
  assert.equal(cross.status, 403);
  const me = await (await call("/api/butler/me")).json();
  assert.equal(me.token, keys.capture);
  const connect = await (await call("/api/butler/connect-telegram", { method: "POST" })).json();
  assert.equal(connect.username, "test_butler_bot");
  const hookCall = tgFake.calls.find((c) => c.method === "setWebhook");
  assert.equal(hookCall.body.url, "https://example.test/api/butler/telegram");
  assert.equal(hookCall.body.secret_token, keys.telegramWebhook);
});

test("a deploy preview points Telegram and links at itself, not the live site", async () => {
  const ok = await login(new Request("https://example.test/api/butler/login", { method: "POST", body: JSON.stringify({ password: "open sesame" }) }));
  const cookie = ok.headers.get("set-cookie").split(";")[0];
  const preview = "https://deploy-preview-30--site.netlify.app";
  tgFake.calls.length = 0;
  await api(new Request(`${preview}/api/butler/connect-telegram`, { method: "POST", headers: { cookie, origin: preview } }), context);
  assert.equal(tgFake.calls.find((c) => c.method === "setWebhook").body.url, `${preview}/api/butler/telegram`);
  const me = await (await api(new Request(`${preview}/api/butler/me`, { headers: { cookie } }), context)).json();
  assert.equal(me.captureUrl, `${preview}/api/butler/capture`);
});
