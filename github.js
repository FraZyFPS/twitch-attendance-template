// Keeps a copy of attendance.json on its own branch, so backups never redeploy the app.
const PATH = "attendance.json";

export function createBackup({ repo, token, branch, store, api = "https://api.github.com", delayMs = 15000 }) {
  const status = { enabled: Boolean(repo && token), lastSaved: null, error: null };
  let timer, sha, queue = Promise.resolve(), ready = false;

  async function gh(path, options = {}) {
    const res = await fetch(`${api}/repos/${repo}${path}`, {
      ...options,
      signal: AbortSignal.timeout(20000),
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "twitch-attendance" },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status}: ${(await res.json().catch(() => ({}))).message ?? res.statusText}`), { status: res.status });
    return res.json();
  }

  async function ensureBranch() {
    if (await gh(`/git/ref/heads/${branch}`)) return;
    const info = await gh("");
    if (!info) throw new Error(`Repo ${repo} not found, or the token can't see it`);
    const head = await gh(`/git/ref/heads/${info.default_branch}`);
    if (!head) throw new Error(`Repo ${repo} is empty: add a README to it first`);
    await gh("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: head.object.sha }) });
  }

  // Runs once before any upload: brings the GitHub copy back into local data.
  async function load() {
    await ensureBranch();
    const file = await gh(`/contents/${PATH}?ref=${branch}`);
    sha = file?.sha;
    if (file) {
      const blob = await gh(`/git/blobs/${file.sha}`); // works for files over 1 MB too
      store.merge(JSON.parse(Buffer.from(blob.content, "base64").toString()));
      console.log(`Restored ${store.data.sessions.length} stream(s) from GitHub`);
    }
    ready = true;
  }

  async function upload() {
    if (!ready) await load();
    if (store.isEmpty()) return;
    const body = () => JSON.stringify({
      message: `Attendance backup ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(store.data, null, 2)).toString("base64"),
      branch, sha,
    });
    let res;
    try {
      res = await gh(`/contents/${PATH}`, { method: "PUT", body: body() });
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      sha = (await gh(`/contents/${PATH}?ref=${branch}`))?.sha;
      res = await gh(`/contents/${PATH}`, { method: "PUT", body: body() });
    }
    if (!res) throw new Error("GitHub refused the write: the token needs Contents read and write");
    sha = res.content.sha;
    Object.assign(status, { lastSaved: new Date().toISOString(), error: null });
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    queue = queue.then(upload).catch((e) => {
      status.error = e.message;
      console.error("Backup failed:", e.message);
      schedule(60000);
    });
    return queue;
  }

  function schedule(ms = delayMs) {
    if (status.enabled && !timer) timer = setTimeout(flush, ms);
  }

  return {
    status,
    schedule: () => schedule(),
    flush: () => (status.enabled ? flush() : queue),
    pending: () => Boolean(timer),
    async restore() {
      if (!status.enabled) return;
      try { await load(); } catch (e) { status.error = e.message; console.error("Restore failed:", e.message); schedule(60000); }
    },
  };
}
