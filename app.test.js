import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createStore } from "../store.js";
import { createBackup } from "../github.js";
import { createTwitch, checkNames, leaderboardMessage, fillMessage } from "../twitch.js";

const tmp = () => mkdtempSync(tmpdir() + "/att-");
const viewer = (n) => ({ userId: n, login: n, name: n });

test("one check-in per stream, totals and streaks", () => {
  const s = createStore(tmp());
  s.startSession("1");
  assert.equal(s.checkIn(viewer("a")), true);
  assert.equal(s.checkIn(viewer("a")), false);
  s.checkIn(viewer("b"));
  s.startSession("2");
  s.checkIn(viewer("a"));
  s.startSession("3");
  assert.deepEqual(s.stats().map((p) => [p.name, p.total, p.streak]), [["a", 2, 2], ["b", 1, 0]]);
});

test("only the check-in reward counts", async () => {
  const store = createStore(tmp());
  const t = createTwitch({ channel: "x", rewardName: "check-in", dir: tmp(), store });
  const redeem = (title, id) => t.handle("channel.channel_points_custom_reward_redemption.add",
    { reward: { title }, user_id: id, user_login: id, user_name: id, redeemed_at: new Date().toISOString() });
  await redeem("Hydrate", "1");
  await redeem("Check In", "2");
  assert.deepEqual(store.current().checkins.map((c) => c.userId), ["2"]);
});

test("backup uploads and restores into an empty server", async (t) => {
  let file, branch = false;
  const gh = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const reply = (code, json) => { res.writeHead(code); res.end(JSON.stringify(json)); };
    const path = req.url.replace("/repos/o/r", "").split("?")[0];
    if (path === "/git/ref/heads/data") return branch ? reply(200, {}) : reply(404, {});
    if (path === "") return reply(200, { default_branch: "main" });
    if (path === "/git/ref/heads/main") return reply(200, { object: { sha: "abc" } });
    if (path === "/git/refs") { branch = true; return reply(201, {}); }
    if (path === "/git/blobs/s1") return reply(200, { content: file });
    if (req.method === "PUT") { file = JSON.parse(body).content; return reply(200, { content: { sha: "s1" } }); }
    return file ? reply(200, { sha: "s1" }) : reply(404, {});
  }).listen(0);
  t.after(() => gh.close());
  const opts = { repo: "o/r", token: "t", branch: "data", api: `http://localhost:${gh.address().port}` };

  const first = createStore(tmp());
  first.checkIn(viewer("a"));
  const b1 = createBackup({ ...opts, store: first });
  await b1.flush();
  assert.equal(b1.status.error, null);

  const fresh = createStore(tmp());
  await createBackup({ ...opts, store: fresh }).restore();
  assert.deepEqual(fresh.data, first.data);
});

test("bad upload is rejected and keeps data", () => {
  const s = createStore(tmp());
  s.checkIn(viewer("a"));
  assert.throws(() => s.replace({ nope: 1 }));
  assert.equal(s.current().checkins.length, 1);
});

test("a late restore keeps both the backup and new check-ins", () => {
  const old = createStore(tmp());
  old.startSession("1", "2026-01-01T00:00:00Z");
  old.checkIn(viewer("a"));
  const local = createStore(tmp());
  local.startSession("2", "2026-02-01T00:00:00Z");
  local.checkIn(viewer("b"));
  local.merge(structuredClone(old.data));
  assert.deepEqual(local.data.sessions.map((s) => s.id), ["1", "2"]);
});

test("Twitch login, subscribe, redemption and chat reply", async (t) => {
  const calls = [];
  let ws;
  t.mock.method(globalThis, "fetch", async (url, o = {}) => {
    calls.push([String(url), o.body]);
    const data = String(url).includes("/users") ? [{ id: "9", login: "streamer" }]
      : String(url).includes("/streams") ? [{ id: "live1", started_at: "2026-01-01T00:00:00Z" }] : [];
    return Response.json({ access_token: "a", refresh_token: "r", data });
  });
  const Real = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor() { ws = this; } close() {} };
  t.after(() => { globalThis.WebSocket = Real; ws.onclose = null; });
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const store = createStore(tmp());
  const tw = createTwitch({ clientId: "i", clientSecret: "s", channel: "Streamer", rewardName: "check-in", chatReplies: true, dir: tmp(), store });
  await tw.login("code", "http://x/auth/callback");
  const push = (message_type, payload) => ws.onmessage({ data: JSON.stringify({ metadata: { message_type }, payload }) });
  await push("session_welcome", { session: { id: "s" } });
  assert.equal(tw.status.connected, true);
  await push("notification", {
    subscription: { type: "channel.channel_points_custom_reward_redemption.add" },
    event: { reward: { title: "check-in" }, user_id: "1", user_login: "v", user_name: "V", redeemed_at: "2026-01-01T00:01:00Z" },
  });
  assert.equal(store.current().id, "live1");
  assert.equal(store.current().checkins[0].name, "V");
  assert.match(calls.at(-1)[1], /@V checked in/);

  const chat = (text) => push("notification", { subscription: { type: "channel.chat.message" },
    event: { broadcaster_user_id: "9", source_broadcaster_user_id: null, chatter_user_id: "1", chatter_user_name: "V", message: { text } } });
  assert.equal(tw.status.chat, true);
  const before = calls.length;
  await chat("hello !leaderboard");
  assert.equal(calls.length, before);
  await chat("!LeaderBoard please");
  assert.match(calls.at(-1)[1], /leaderboard: 1\. V \(1\)/);
  await chat("!leaderboard");
  assert.equal(calls.length, before + 1); // cooldown

  // A new stream starts with an empty list; history is kept.
  await push("notification", { subscription: { type: "stream.online" }, event: { id: "live2", started_at: "2026-01-02T00:00:00Z" } });
  assert.equal(store.current().id, "live2");
  assert.deepEqual(store.current().checkins, []);
  assert.equal(store.stats()[0].total, 1);
});

test("another account can't connect", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ access_token: "a", refresh_token: "r", data: [{ id: "1", login: "stranger" }] }));
  const dir = tmp();
  const tw = createTwitch({ clientId: "i", clientSecret: "s", channel: "Streamer", dir, store: createStore(tmp()) });
  await assert.rejects(tw.login("code", "http://x"), /this app is for Streamer/);
  assert.equal(existsSync(dir + "/auth.json"), false);
});

test("first is claimed once per stream and counts as attendance", () => {
  const s = createStore(tmp());
  s.startSession("1");
  s.checkIn(viewer("a"));
  assert.equal(s.claimFirst(viewer("a")), true);
  assert.equal(s.claimFirst(viewer("b")), false);
  s.startSession("2");
  assert.equal(s.claimFirst(viewer("b")), true);
  assert.deepEqual(s.stats().map((p) => [p.name, p.total, p.firsts]), [["a", 1, 1], ["b", 1, 1]]);
});

test("saved reward names are used and survive a restart and restore", async () => {
  const dir = tmp();
  createStore(dir).saveSettings(checkNames({ dailyName: "Daily Stamp", firstName: "Speedy" }));
  const store = createStore(dir);
  const t = createTwitch({ channel: "x", rewardName: "check-in", dir: tmp(), store });
  const redeem = (title, id) => t.handle("channel.channel_points_custom_reward_redemption.add",
    { reward: { title }, user_id: id, user_login: id, user_name: id, redeemed_at: new Date().toISOString() });
  await redeem("check-in", "old");
  await redeem("daily stamp", "a");
  await redeem("SPEEDY", "b");
  assert.deepEqual(store.current().checkins.map((c) => c.userId), ["a", "b"]);
  assert.equal(store.current().first.userId, "b");
  const fresh = createStore(tmp());
  fresh.merge(structuredClone(store.data));
  assert.equal(fresh.settings.firstName, "Speedy");
  assert.throws(() => checkNames({ dailyName: "a", firstName: "A!" }), /different/);
  assert.throws(() => checkNames({ dailyName: "✅", firstName: "b" }));
});

test("a saved login counts as authorized at startup", () => {
  const dir = tmp();
  const make = () => createTwitch({ clientId: "i", clientSecret: "s", channel: "x", dir, store: createStore(tmp()) });
  assert.equal(make().status.authorized, false);
  writeFileSync(dir + "/auth.json", JSON.stringify({ access_token: "a", refresh_token: "r", userId: "1" }));
  assert.equal(make().status.authorized, true);
});

test("the leaderboard command is customizable and validated", () => {
  const base = { dailyName: "a", firstName: "b" };
  assert.equal(checkNames({ ...base, leaderboardCommand: " !Top " }).leaderboardCommand, "!top");
  assert.equal(checkNames(base).leaderboardCommand, "!leaderboard");
  for (const bad of ["top", "!two words", "!"]) assert.throws(() => checkNames({ ...base, leaderboardCommand: bad }));
});

test("leaderboard shows the top 3 and the asker's place", () => {
  const people = ["a", "b", "c", "d", "e"].map((n, i) => ({ userId: n, name: n, total: 5 - i }));
  assert.equal(leaderboardMessage(people, "e", "e"), "Check-in leaderboard: 1. a (5) | 2. b (4) | 3. c (3) | @e you're #5 of 5 (1)");
  assert.equal(leaderboardMessage(people, "b", "b"), "Check-in leaderboard: 1. a (5) | 2. b (4) | 3. c (3)");
  assert.match(leaderboardMessage(people, "z", "z"), /@z you haven't checked in yet$/);
});

test("custom check-in messages are filled in and posted", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, o) => { sent.push(JSON.parse(o.body).message); return Response.json({}); });
  const dir = tmp();
  writeFileSync(dir + "/auth.json", JSON.stringify({ access_token: "a", refresh_token: "r", userId: "9" }));
  const store = createStore(tmp());
  store.saveSettings(checkNames({ dailyName: "daily", firstName: "speedy",
    dailyMessage: "{user} checked in, they now have {amount} coins.", firstMessage: "" }));
  const tw = createTwitch({ clientId: "i", channel: "x", dir, store }); // CHAT_REPLIES off
  const redeem = (title, id) => tw.handle("channel.channel_points_custom_reward_redemption.add",
    { reward: { title }, user_id: id, user_login: id, user_name: id, redeemed_at: new Date().toISOString() });
  await redeem("daily", "a");
  await redeem("daily", "a");
  await redeem("speedy", "b");
  assert.deepEqual(sent, ["a checked in, they now have 1 coins."]);
  assert.equal(fillMessage("{nope} {user}", { user: "$&" }), "{nope} $&");
});

test("reset clears history, keeps settings, and an old backup can't revive it", () => {
  const dir = tmp();
  const s = createStore(dir);
  s.saveSettings(checkNames({ dailyName: "d", firstName: "f" }));
  s.startSession("1", "2026-01-01T00:00:00Z");
  s.claimFirst(viewer("a"));
  const backup = structuredClone(s.data);
  s.reset(false);
  assert.deepEqual([s.data.sessions, s.stats(), s.settings.dailyName], [[], [], "d"]);
  const restarted = createStore(dir);
  restarted.merge(structuredClone(backup));
  assert.deepEqual(restarted.stats(), []);
  restarted.replace(backup); // a manual upload still restores
  assert.equal(restarted.stats().length, 1);
  restarted.reset(true);
  assert.deepEqual(restarted.data.sessions.map((x) => [x.id, x.checkins.length]), [["1", 0]]);
});
