import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createStore } from "./store.js";
import { createBackup } from "./github.js";
import { createTwitch, rewardNames, checkNames } from "./twitch.js";

const env = process.env;
// A mounted volume wins: any other folder is erased on redeploy.
const dir = env.RAILWAY_VOLUME_MOUNT_PATH || env.DATA_DIR || "./data";
const store = createStore(dir);
const backup = createBackup({
  // Defaults to the repo this service deploys from; the data branch never triggers a deploy.
  repo: env.GITHUB_BACKUP_REPO || (env.RAILWAY_GIT_REPO_NAME && env.RAILWAY_SERVICE_ID && `${env.RAILWAY_GIT_REPO_OWNER}/${env.RAILWAY_GIT_REPO_NAME}`),
  token: env.GITHUB_TOKEN,
  branch: env.GITHUB_BACKUP_BRANCH || "attendance-data", store,
});
const twitch = createTwitch({
  clientId: env.TWITCH_CLIENT_ID, clientSecret: env.TWITCH_CLIENT_SECRET, channel: env.TWITCH_CHANNEL || "",
  rewardName: env.REWARD_NAME || "check-in", chatReplies: env.CHAT_REPLIES === "true", dir, store,
});

const missing = ["TWITCH_CHANNEL", "TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET", "ADMIN_PASSWORD"].filter((k) => !env[k]);
const page = readFileSync(new URL("./index.html", import.meta.url));
const oauthStates = new Set();

const redirectUri = (req) => env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${env.RAILWAY_PUBLIC_DOMAIN}/auth/callback`
  : `http://${req.headers.host}/auth/callback`;

function isAdmin(req) {
  if (!env.ADMIN_PASSWORD) return false;
  const given = Buffer.from(Buffer.from((req.headers.authorization || "").slice(6), "base64").toString().split(":").slice(1).join(":"));
  const want = Buffer.from(env.ADMIN_PASSWORD);
  return given.length === want.length && timingSafeEqual(given, want);
}

const send = (res, code, body, type = "application/json", headers = {}) => {
  res.writeHead(code, { "content-type": type, ...headers });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 20e6) throw new Error("File too large");
  }
  return JSON.parse(body);
}

async function route(req, res) {
  const url = new URL(req.url, "http://x");
  const is = (method, path) => req.method === method && url.pathname === path;

  if (is("GET", "/")) return send(res, 200, page, "text/html; charset=utf-8");
  if (is("GET", "/health")) return send(res, 200, { ok: true });
  if (is("GET", "/api/state")) {
    return send(res, 200, {
      channel: env.TWITCH_CHANNEL || null,
      missing,
      twitch: twitch.status,
      backup: { ...backup.status, error: backup.status.error && "Backup failing, see server logs" },
      rewards: rewardNames(store, env.REWARD_NAME || undefined, env.CHAT_REPLIES === "true"),
      current: store.current() ?? null,
      streams: store.data.sessions.length,
      people: store.stats(),
    });
  }
  // No password here: twitch.login() only accepts the channel owner's account.
  if (is("GET", "/auth/login")) {
    if (!env.TWITCH_CLIENT_ID) return send(res, 503, "TWITCH_CLIENT_ID is not set", "text/plain");
    const state = randomBytes(16).toString("hex");
    oauthStates.add(state);
    if (oauthStates.size > 100) oauthStates.delete(oauthStates.values().next().value);
    return send(res, 302, "", "text/plain", { location: twitch.authorizeUrl(redirectUri(req), state) });
  }
  if (is("GET", "/auth/callback")) {
    if (!oauthStates.delete(url.searchParams.get("state"))) return send(res, 400, "Login expired, start again from the dashboard", "text/plain");
    await twitch.login(url.searchParams.get("code"), redirectUri(req));
    return send(res, 302, "", "text/plain", { location: "/" });
  }

  // Everything below changes or exports data.
  if (!isAdmin(req)) {
    return send(res, 401, "Admin password required", "text/plain", { "www-authenticate": 'Basic realm="attendance"' });
  }
  if (is("GET", "/admin/export")) {
    return send(res, 200, store.data, "application/json", { "content-disposition": 'attachment; filename="attendance.json"' });
  }
  // Custom header blocks other sites from posting with your saved password.
  if (req.method === "POST" && req.headers["x-admin"] === "1") {
    if (url.pathname === "/admin/import") {
      store.replace(await readJson(req));
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/admin/reset") {
      store.reset(twitch.status.live === true);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/admin/settings") {
      store.saveSettings(checkNames(await readJson(req)));
      return send(res, 200, { ok: true });
    }
  }
  send(res, 404, "Not found", "text/plain");
}

await backup.restore();
store.onChange(backup.schedule);
twitch.start();

const server = createServer((req, res) => route(req, res).catch((e) => {
  console.error(e.message);
  send(res, 400, e.message, "text/plain");
}));
server.listen(env.PORT || 8080, "0.0.0.0", () => console.log(`Listening on ${env.PORT || 8080}`));

// Redeploys send SIGTERM: push any unsaved check-ins before exiting.
process.on("SIGTERM", async () => {
  if (backup.pending()) await backup.flush();
  process.exit(0);
});
