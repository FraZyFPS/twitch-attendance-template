import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const SCOPES = "channel:read:redemptions user:write:chat user:read:chat";
const normal = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// Names saved on the dashboard win over the defaults.
export const rewardNames = (store, defaultDaily = "check-in", chatReplies = false) => ({
  dailyName: defaultDaily, firstName: "check in first", leaderboardCommand: "!leaderboard",
  dailyMessage: chatReplies ? "@{user} checked in! Streams attended: {amount}, streak: {streak}" : "",
  firstMessage: chatReplies ? "@{user} was first in! Streams attended: {amount}, streak: {streak}" : "",
  ...store.settings,
});

// Unknown {words} are left as typed so a typo is easy to spot in chat.
export const fillMessage = (template, values) =>
  template.replace(/\{(\w+)\}/g, (all, key) => (Object.hasOwn(values, key) ? values[key] : all)).slice(0, 500);

export function checkNames({ dailyName, firstName, leaderboardCommand = "!leaderboard", dailyMessage, firstMessage } = {}) {
  const names = [dailyName, firstName].map((n) => (typeof n === "string" ? n.trim() : ""));
  if (names.some((n) => !normal(n) || n.length > 45)) throw new Error("Each reward needs a name of up to 45 characters with letters or numbers");
  if (normal(names[0]) === normal(names[1])) throw new Error("The two rewards need different names");
  const command = String(leaderboardCommand).trim().toLowerCase();
  if (!/^![^\s!]{1,24}$/.test(command)) throw new Error("The command must be one word starting with !, such as !leaderboard");
  const settings = { dailyName: names[0], firstName: names[1], leaderboardCommand: command };
  for (const [key, value] of Object.entries({ dailyMessage, firstMessage })) {
    if (value === undefined) continue;
    const text = String(value).replace(/\s+/g, " ").trim();
    if (text.length > 400) throw new Error("Chat messages can be up to 400 characters");
    settings[key] = text;
  }
  return settings;
}

// Top 3, plus the asker's own place when they're further down.
export function leaderboardMessage(people, userId, name) {
  if (!people.length) return "No check-ins yet. Be the first on the leaderboard!";
  const top = people.slice(0, 3).map((p, i) => `${i + 1}. ${p.name} (${p.total})`);
  const place = people.findIndex((p) => p.userId === userId);
  const own = place < 0 ? ` | @${name} you haven't checked in yet`
    : place >= 3 ? ` | @${name} you're #${place + 1} of ${people.length} (${people[place].total})` : "";
  return `Check-in leaderboard: ${top.join(" | ")}${own}`;
}

export function createTwitch({ clientId, clientSecret, channel, rewardName, chatReplies, dir, store }) {
  // Login tokens stay on this server only; they are never part of the backup.
  const file = join(dir, "auth.json");
  let auth = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  // authorized: a login is saved. connected: live events are flowing right now.
  const status = { authorized: Boolean(auth), connected: false, live: null, chat: false, error: null };
  let socket, watchdog, retry;
  let lastBoard = 0;
  const askedAt = new Map();

  const say = (message) => helix("chat/messages", { broadcaster_id: auth.userId, sender_id: auth.userId, message });

  const saveAuth = () => writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });

  async function token(params) {
    const res = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
    });
    const json = await res.json();
    if (!res.ok) {
      // A refused refresh means the saved login is dead: ask the owner to sign in again.
      if (params.grant_type === "refresh_token" && res.status < 500) status.authorized = false;
      throw new Error(`Twitch login failed: ${json.message}`);
    }
    return json;
  }

  async function helix(path, body, retried) {
    const res = await fetch(`https://api.twitch.tv/helix/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${auth.access_token}`, "client-id": clientId, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      const t = await token({ grant_type: "refresh_token", refresh_token: auth.refresh_token });
      Object.assign(auth, { access_token: t.access_token, refresh_token: t.refresh_token });
      saveAuth();
      return helix(path, body, true);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Twitch ${res.status}: ${json.message}`);
    return json;
  }

  async function login(code, redirectUri) {
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    // Check who logged in before touching the saved login.
    const res = await fetch("https://api.twitch.tv/helix/users", {
      headers: { authorization: `Bearer ${t.access_token}`, "client-id": clientId },
    });
    const [user] = (await res.json()).data ?? [];
    if (!user) throw new Error("Twitch didn't say who logged in, try again");
    if (user.login !== channel.toLowerCase()) {
      throw new Error(`Logged in as ${user.login}, but this app is for ${channel}`);
    }
    auth = { access_token: t.access_token, refresh_token: t.refresh_token, userId: user.id };
    saveAuth();
    status.authorized = true;
    connect();
  }

  async function syncStream() {
    const [live] = (await helix(`streams?user_id=${auth.userId}`)).data;
    status.live = Boolean(live);
    if (live) store.startSession(live.id, live.started_at);
  }

  async function subscribe(sessionId) {
    const broadcaster_user_id = auth.userId;
    for (const type of ["channel.channel_points_custom_reward_redemption.add", "stream.online", "stream.offline"]) {
      await helix("eventsub/subscriptions", {
        type, version: "1", condition: { broadcaster_user_id },
        transport: { method: "websocket", session_id: sessionId },
      });
    }
    await syncStream();
    Object.assign(status, { connected: true, error: null });
    // Separate from the rest: logins made before chat commands lack this permission.
    try {
      await helix("eventsub/subscriptions", {
        type: "channel.chat.message", version: "1", condition: { broadcaster_user_id, user_id: auth.userId },
        transport: { method: "websocket", session_id: sessionId },
      });
      status.chat = true;
    } catch (e) {
      status.chat = false;
      console.error("Chat commands off:", e.message);
    }
  }

  async function handle(type, event) {
    if (type === "stream.online") {
      status.live = true;
      return void store.startSession(event.id, event.started_at);
    }
    if (type === "stream.offline") return void (status.live = false);
    const { dailyName, firstName, leaderboardCommand, dailyMessage, firstMessage } = rewardNames(store, rewardName, chatReplies);
    if (type === "channel.chat.message") {
      // Ignore messages shared in from another channel's chat.
      if (event.source_broadcaster_user_id && event.source_broadcaster_user_id !== event.broadcaster_user_id) return;
      if (event.message.text.trim().split(/\s+/)[0].toLowerCase() !== leaderboardCommand) return;
      // Each viewer once per 30s, and never faster than one reply per 3s, so chat can't spam it.
      const now = Date.now();
      if (now - lastBoard < 3_000 || now - (askedAt.get(event.chatter_user_id) ?? 0) < 30_000) return;
      lastBoard = now;
      askedAt.set(event.chatter_user_id, now);
      return void await say(leaderboardMessage(store.stats(), event.chatter_user_id, event.chatter_user_name));
    }
    const title = normal(event.reward.title);
    const isFirst = title === normal(firstName);
    if (!isFirst && title !== normal(dailyName)) return;
    const viewer = { userId: event.user_id, login: event.user_login, name: event.user_name, at: event.redeemed_at };
    const added = isFirst ? store.claimFirst(viewer) : store.checkIn(viewer);
    const message = isFirst ? firstMessage : dailyMessage;
    if (!added || !message) return; // a blank message means no reply
    const me = store.stats().find((p) => p.userId === event.user_id);
    await say(fillMessage(message, { user: event.user_name, amount: me.total, streak: me.streak, firsts: me.firsts }));
  }

  function connect(url = "wss://eventsub.wss.twitch.tv/ws", replacing) {
    clearTimeout(retry);
    if (!replacing) { socket?.close(); }
    const ws = new WebSocket(url);
    socket = ws;
    let keepalive = 30;
    const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ws.close(), (keepalive + 10) * 1000); };
    alive();
    ws.onmessage = async ({ data }) => {
      alive();
      try {
        const { metadata, payload } = JSON.parse(data);
        if (metadata.message_type === "session_welcome") {
          keepalive = payload.session.keepalive_timeout_seconds ?? keepalive;
          if (replacing) replacing.close(); // subscriptions carry over on a Twitch-requested reconnect
          else await subscribe(payload.session.id);
        } else if (metadata.message_type === "session_reconnect") {
          connect(payload.session.reconnect_url, ws);
        } else if (metadata.message_type === "revocation" && payload.subscription?.type === "channel.chat.message") {
          status.chat = false;
        } else if (metadata.message_type === "revocation") {
          Object.assign(status, { authorized: false, connected: false, error: "Twitch access was revoked. Connect again." });
        } else if (metadata.message_type === "notification") {
          await handle(payload.subscription.type, payload.event);
        }
      } catch (e) {
        status.error = e.message;
        console.error(e.message);
      }
    };
    ws.onclose = () => {
      if (ws !== socket) return;
      Object.assign(status, { connected: false, live: null, chat: false }); // unknown until we're back
      clearTimeout(watchdog);
      retry = setTimeout(() => connect(), 5000);
    };
    ws.onerror = () => {};
  }

  return {
    status,
    handle,
    login,
    start: () => { if (auth && clientId && clientSecret) connect(); },
    authorizeUrl: (redirectUri, state) =>
      `https://id.twitch.tv/oauth2/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: SCOPES, state })}`,
  };
}
