import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";

const empty = () => ({ version: 1, sessions: [] });

export function createStore(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "attendance.json");
  // A corrupt file throws here on purpose: never overwrite history with nothing.
  let data = existsSync(file) ? validate(JSON.parse(readFileSync(file, "utf8"))) : empty();
  const listeners = [];

  const save = () => {
    writeFileSync(file + ".tmp", JSON.stringify(data, null, 2));
    renameSync(file + ".tmp", file);
    listeners.forEach((fn) => fn());
  };
  const current = () => data.sessions.at(-1);

  function startSession(id = `manual-${Date.now()}`, startedAt = new Date().toISOString()) {
    if (data.sessions.some((s) => s.id === id)) return false;
    data.sessions.push({ id, startedAt, checkins: [] });
    save();
    return true;
  }

  function checkIn({ userId, login, name, at = new Date().toISOString() }) {
    if (!current()) startSession();
    if (current().checkins.some((c) => c.userId === userId)) return false;
    current().checkins.push({ userId, login, name, at });
    save();
    return true;
  }

  // Only the first claim in each stream wins; winning also counts as checking in.
  function claimFirst(viewer) {
    if (!current()) startSession();
    if (current().first) return false;
    const { userId, login, name, at = new Date().toISOString() } = viewer;
    current().first = { userId, login, name, at };
    if (!checkIn(viewer)) save();
    return true;
  }

  // total = streams attended; streak = consecutive streams up to the latest one.
  // A stream still in progress doesn't break a streak before you check in.
  function stats() {
    const people = new Map();
    data.sessions.forEach((s, i) => {
      for (const c of s.checkins) {
        const p = people.get(c.userId) ?? { total: 0, firsts: 0, streak: 0, last: -2 };
        if (s.first?.userId === c.userId) p.firsts += 1;
        p.streak = p.last === i - 1 ? p.streak + 1 : 1;
        Object.assign(p, { userId: c.userId, name: c.name, total: p.total + 1, last: i });
        people.set(c.userId, p);
      }
    });
    return [...people.values()]
      .map(({ last, ...p }) => ({ ...p, streak: last >= data.sessions.length - 2 ? p.streak : 0 }))
      .sort((a, b) => b.total - a.total || b.streak - a.streak || a.name.localeCompare(b.name));
  }

  return {
    startSession,
    checkIn,
    claimFirst,
    stats,
    // Clears all history but keeps settings. keepStream leaves an empty list for a stream in progress.
    // resetAt stops an older GitHub copy from bringing the history back.
    reset(keepStream) {
      const sessions = keepStream && current() ? [{ id: current().id, startedAt: current().startedAt, checkins: [] }] : [];
      const { settings } = data;
      data = { version: 1, sessions, resetAt: new Date().toISOString() };
      if (settings) data.settings = settings;
      save();
    },
    get settings() { return data.settings ?? {}; },
    saveSettings(settings) { data.settings = settings; save(); },
    current,
    get data() { return data; },
    isEmpty: () => data.sessions.length === 0 && !data.settings && !data.resetAt,
    // Combines a backup with what is already here, so a late restore loses neither.
    merge(remote) {
      const { resetAt } = data;
      const kept = validate(remote).sessions.filter((s) => !resetAt || Date.parse(s.startedAt) >= Date.parse(resetAt));
      const byId = new Map(kept.map((s) => [s.id, s]));
      for (const s of data.sessions) {
        const old = byId.get(s.id);
        if (!old) { byId.set(s.id, s); continue; }
        old.first ??= s.first;
        const seen = new Set(old.checkins.map((c) => c.userId));
        old.checkins.push(...s.checkins.filter((c) => !seen.has(c.userId)));
      }
      const next = {
        version: 1,
        sessions: [...byId.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)),
      };
      if (resetAt ?? remote.resetAt) next.resetAt = resetAt ?? remote.resetAt;
      const settings = data.settings ?? remote.settings;
      if (settings) next.settings = settings;
      data = next;
      save();
    },
    replace(next) {
      const settings = validate(next).settings ?? data.settings;
      data = settings ? { ...next, settings } : next;
      save();
    },
    onChange: (fn) => listeners.push(fn),
  };
}

export function validate(d) {
  const viewer = (c) => [c?.userId, c?.login, c?.name, c?.at].every((v) => typeof v === "string");
  const ok = d && d.version === 1 && Array.isArray(d.sessions) && d.sessions.every(
    (s) => typeof s.id === "string" && typeof s.startedAt === "string" && Array.isArray(s.checkins) &&
      s.checkins.every(viewer) && (!s.first || viewer(s.first))) &&
    (!d.settings || ([d.settings.dailyName, d.settings.firstName].every((v) => typeof v === "string") &&
      ["leaderboardCommand", "dailyMessage", "firstMessage"].every((k) => ["string", "undefined"].includes(typeof d.settings[k]))));
  if (!ok) throw new Error("Not an attendance backup file");
  return d;
}
