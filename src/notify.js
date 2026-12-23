// Background fetch and notifications.
//
// Every few minutes (Settings -> Notifications) each recent repository is fetched and compared with
// the previous look: new commits on a branch's upstream, stacked branches that now need a sync, and
// pull request changes (approved, changes requested, checks failed/passed, merged, new comments).
// Events go into a small in-memory list and are pushed to open browsers over Server-Sent Events.
//
// The scheduler is started by bin/gitstuff.js (and the dev server), never by createServer(), so tests
// that create many servers do not start background work.
import path from 'node:path';
import { git, gitOut } from './git.js';
import { loadStore, saveStore } from './store.js';
import { readStackConfig, isAncestor } from './stack.js';
import { forgeMethods, FORGE_LABEL } from './forge.js';
import { handoffMethods } from './handoffs.js';

const MAX_EVENTS = 100;
const DEFAULTS = { enabled: true, intervalMin: 10, fetch: true, staleDays: 3 };

const events = [];
let eventId = 0;
let readUpTo = 0;
const snapshots = new Map(); // repo path -> last snapshot
const repoErrors = new Map(); // repo path -> last fetch error
const staleAlerts = new Map(); // repo path -> PR number -> activity last alerted
const handoffAlerts = new Map();
const handoffErrors = new Map();
const listeners = new Set();
let lastCheck = null;
let running = null; // promise of the check in progress
let timer = null;

export async function readNotifySettings() {
  const store = await loadStore();
  return { ...DEFAULTS, ...(store.settings?.notify || {}) };
}

function broadcast(type, data) {
  for (const send of listeners) send(type, data);
}

function status() {
  return { unread: events.filter((e) => e.id > readUpTo).length, lastCheck, running: !!running };
}

function push(e) {
  const entry = { id: ++eventId, time: new Date().toISOString(), ...e };
  events.push(entry);
  if (events.length > MAX_EVENTS) events.shift();
  broadcast('notify', entry);
  return entry;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ----- snapshot --------------------------------------------------------------------------------

async function fetchRepo(top) {
  const remotes = (await gitOut(top, ['remote'])).split('\n').filter(Boolean);
  if (!remotes.length) return null;
  const env = { GIT_TERMINAL_PROMPT: '0' };
  // Never wait for an SSH passphrase or host-key prompt in the background.
  const ssh = process.env.GIT_SSH_COMMAND;
  if (!ssh) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  else if (/^ssh(\s|$)/.test(ssh) && !/BatchMode/i.test(ssh)) env.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  const r = await git(top, ['fetch', '--all', '--prune', '--quiet'], { allowFail: true, quiet: true, env, timeout: 120000 });
  return r.code === 0 ? null : r.stderr.trim().split('\n').pop() || `git fetch exited with ${r.code}`;
}

/** What we compare between checks. */
export async function takeSnapshot(top, { prs = true } = {}) {
  const head = (await git(top, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true })).stdout.trim() || null;
  const { parents } = await readStackConfig(top);
  const watched = new Set([head, ...Object.keys(parents), ...Object.values(parents)].filter(Boolean));

  const refs = await gitOut(top, ['for-each-ref', '--format=%(refname:short)%1f%(upstream:short)%1f%(upstream)', 'refs/heads']);
  const branches = {};
  await Promise.all(refs.split('\n').filter(Boolean).map(async (line) => {
    const [name, upstream, upstreamRef] = line.split('\x1f');
    if (!watched.has(name) || !upstream) return;
    const sha = (await git(top, ['rev-parse', '--verify', '-q', upstreamRef], { allowFail: true })).stdout.trim();
    if (!sha) return;
    const behind = +(await gitOut(top, ['rev-list', '--count', `refs/heads/${name}..${upstreamRef}`]));
    branches[name] = { upstream, sha, behind };
  }));

  const stale = [];
  await Promise.all(Object.entries(parents).map(async ([b, p]) => {
    const r = await git(top, ['rev-parse', '--verify', '-q', `refs/heads/${p}`], { allowFail: true });
    if (r.code !== 0) return;
    if (!(await isAncestor(top, `refs/heads/${p}`, `refs/heads/${b}`))) stale.push(b);
  }));
  stale.sort();

  let pr = {};
  let forge = null;
  let reviewInbox = null;
  let reviewUpdates = null;
  let reviewError = null;
  let reviewComplete = false;
  if (prs && Object.keys(parents).length) {
    const r = await forgeMethods.stackPRs(top).catch(() => null);
    if (r && !r.forge?.error) {
      forge = r.forge?.type || null;
      for (const [b, x] of Object.entries(r.prs || {})) {
        pr[b] = { number: x.number, ref: x.ref, url: x.url, title: x.title, state: x.state, review: x.review ?? null, checks: x.checks ?? null, unresolved: x.unresolved ?? null };
      }
    } else pr = null; // unknown: don't compare
  }
  if (prs) {
    try {
      const info = await forgeMethods.forgeInfo(top);
      if (!info.error && info.hasToken) {
        forge ||= info.type;
        const [inbox, updates] = await Promise.allSettled([forgeMethods.prInbox(top), forgeMethods.prUpdates(top)]);
        const errors = [];
        if (inbox.status === 'fulfilled') reviewInbox = Object.fromEntries(inbox.value.prs.map((item) => [item.number, item]));
        else errors.push(`inbox: ${inbox.reason.message}`);
        if (updates.status === 'fulfilled') {
          reviewUpdates = Object.fromEntries(updates.value.prs.map((item) => [item.number, item]));
          errors.push(...(updates.value.warnings || []));
        } else errors.push(`pull requests: ${updates.reason.message}`);
        reviewComplete = inbox.status === 'fulfilled' && updates.status === 'fulfilled' && !inbox.value.truncated && !updates.value.truncated;
        if (errors.length) reviewError = `Review inbox: ${errors.join('; ')}`;
      }
    } catch (err) {
      reviewError = `Review inbox: ${err.message}`;
    }
  }
  return { head, branches, stale, prs: pr, forge, reviewInbox, reviewUpdates, reviewError, reviewComplete };
}

/** Events between two snapshots of the same repository (pure, exported for tests). */
export function diffSnapshots(repo, prev, next) {
  if (!prev) return [];
  const name = path.basename(repo);
  const out = [];
  const base = { repo, repoName: name };

  for (const [b, now] of Object.entries(next.branches)) {
    const was = prev.branches[b];
    if (!was || was.sha === now.sha || now.behind === 0 || now.behind <= (was.upstream === now.upstream ? was.behind : 0)) continue;
    const fresh = now.behind - (was.upstream === now.upstream ? was.behind : 0);
    out.push({
      ...base, kind: 'behind', level: 'info', branch: b,
      title: `${plural(fresh, 'new commit')} on ${now.upstream}`,
      body: `${b} is ${now.behind} behind ${now.upstream}. Pull to bring it up to date.`,
    });
  }

  const wasStale = new Set(prev.stale);
  for (const b of next.stale) {
    if (wasStale.has(b)) continue;
    out.push({ ...base, kind: 'stack', level: 'warning', branch: b, title: `${b} needs a sync`, body: `The branch it is stacked on has moved. Sync the stack to pull the changes up.` });
  }

  if (prev.prs && next.prs) {
    const label = FORGE_LABEL[next.forge] || 'Code host';
    for (const [b, now] of Object.entries(next.prs)) {
      const was = prev.prs[b];
      if (!was || was.ref !== now.ref) continue;
      const pr = { ...base, branch: b, url: now.url, pr: now.ref, number: now.number ?? null };
      const what = `${now.ref} (${b})`;
      if (now.state === 'merged' && was.state !== 'merged') {
        out.push({ ...pr, kind: 'merged', level: 'success', title: `${what} was merged`, body: `${label}: "${now.title}". You can land it from the Stacks view.` });
        continue;
      }
      if (now.state === 'closed' && was.state !== 'closed') out.push({ ...pr, kind: 'closed', level: 'info', title: `${what} was closed`, body: now.title });
      if (now.review !== was.review && now.review === 'approved') out.push({ ...pr, kind: 'review', level: 'success', title: `${what} was approved`, body: now.title });
      if (now.review !== was.review && now.review === 'changes_requested') out.push({ ...pr, kind: 'review', level: 'warning', title: `Changes requested on ${what}`, body: now.title });
      if (now.checks !== was.checks && now.checks === 'failure') out.push({ ...pr, kind: 'checks', level: 'error', title: `Checks failed on ${what}`, body: now.title });
      if (now.checks !== was.checks && now.checks === 'success' && was.checks) out.push({ ...pr, kind: 'checks', level: 'success', title: `Checks passed on ${what}`, body: now.title });
      if (now.unresolved != null && was.unresolved != null && now.unresolved > was.unresolved) {
        const n = now.unresolved - was.unresolved;
        out.push({ ...pr, kind: 'comments', level: 'info', title: `${plural(n, 'new review comment')} on ${what}`, body: `${now.unresolved} unresolved in total. Open the Review view to reply.` });
      }
    }
  }
  if (prev.reviewInbox && next.reviewInbox) {
    for (const [number, now] of Object.entries(next.reviewInbox)) {
      const was = prev.reviewInbox[number];
      const pr = { ...base, kind: 'review-request', level: 'info', url: now.url, pr: now.ref, number: now.number };
      if (!was) out.push({ ...pr, title: `Review requested on ${now.ref}`, body: now.title });
      else if ((now.revision || now.updated) && (was.revision || was.updated) && (now.revision || now.updated) !== (was.revision || was.updated)) {
        out.push({ ...pr, title: `${now.ref} changed`, body: now.title });
      }
    }
  }
  if (prev.reviewUpdates && next.reviewUpdates) {
    for (const [number, now] of Object.entries(next.reviewUpdates)) {
      if (next.reviewInbox?.[number]) continue;
      const was = prev.reviewUpdates[number];
      const pr = { ...base, kind: 'review-request', level: 'info', url: now.url, pr: now.ref, number: now.number };
      if (!was) out.push({ ...pr, title: `New pull request ${now.ref}`, body: now.title });
      else if (now.revision !== was.revision) out.push({ ...pr, title: `${now.ref} changed`, body: now.title });
    }
  }
  return out;
}

export function staleReviewEvents(repo, snapshot, previousAlerts, days, now = Date.now()) {
  const items = { ...(snapshot.reviewUpdates || {}) };
  if (snapshot.forge !== 'azure') {
    for (const [number, item] of Object.entries(snapshot.reviewInbox || {})) {
      if (!items[number]) items[number] = { ...item, activity: item.updated, activitySource: 'host update time' };
    }
  }
  const nextAlerts = new Map(previousAlerts);
  if (snapshot.reviewComplete) {
    for (const number of nextAlerts.keys()) if (!Object.hasOwn(items, number)) nextAlerts.delete(number);
  }
  const events = [];
  for (const [number, pr] of Object.entries(items)) {
    const time = Date.parse(pr.activity);
    if (!Number.isFinite(time)) continue;
    if (now - time < days * 86400000) {
      nextAlerts.delete(number);
      continue;
    }
    if (nextAlerts.get(number) === pr.activity) continue;
    nextAlerts.set(number, pr.activity);
    events.push({
      repo, repoName: path.basename(repo), kind: 'stale-pr', level: 'warning', number: pr.number,
      url: pr.url, pr: pr.ref, title: `${pr.ref} has been inactive for at least ${days} days`,
      body: `${pr.title}. Last detected activity: ${pr.activity} (${pr.activitySource}).`,
    });
  }
  return { events, alerts: nextAlerts };
}

export function overdueHandoffEvents(repo, items, previousAlerts, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const alerts = new Map();
  const events = [];
  for (const item of items) {
    if (!item.dueDate || item.dueDate >= today || item.status === 'done') continue;
    alerts.set(item.id, item.dueDate);
    if (previousAlerts.get(item.id) === item.dueDate) continue;
    events.push({ repo, repoName: path.basename(repo), kind: 'handoff', level: 'warning',
      title: 'Knowledge handover overdue', body: `${item.area} was due ${item.dueDate}.` });
  }
  return { alerts, events };
}

// ----- checking --------------------------------------------------------------------------------

async function checkRepo(dir, { fetch, staleDays }) {
  const r = await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (r.code !== 0) return [];
  const top = path.resolve(r.stdout.trim());
  if (fetch) {
    const err = await fetchRepo(top);
    if (err) repoErrors.set(top, err);
    else repoErrors.delete(top);
  }
  const next = await takeSnapshot(top);
  const prev = snapshots.get(top);
  const staleSnapshot = { forge: next.forge, reviewUpdates: next.reviewUpdates, reviewInbox: next.reviewInbox, reviewComplete: next.reviewComplete };
  // Keep the last known PR state when the code host could not be reached this time.
  if (next.prs === null && prev) next.prs = prev.prs;
  if (next.reviewInbox === null && prev) next.reviewInbox = prev.reviewInbox;
  if (next.reviewUpdates === null && prev) next.reviewUpdates = prev.reviewUpdates;
  if (next.reviewError) repoErrors.set(top, next.reviewError);
  else if (!fetch && repoErrors.get(top)?.startsWith('Review inbox:')) repoErrors.delete(top);
  snapshots.set(top, next);
  const stale = staleReviewEvents(top, staleSnapshot, staleAlerts.get(top) || new Map(), staleDays);
  staleAlerts.set(top, stale.alerts);
  let reminders = [];
  try {
    const plan = await handoffMethods.knowledgeHandoffs(top);
    const overdue = overdueHandoffEvents(top, plan.items, handoffAlerts.get(top) || new Map());
    handoffAlerts.set(top, overdue.alerts);
    reminders = overdue.events;
    handoffErrors.delete(top);
  } catch (err) {
    handoffErrors.set(top, `Handover plans: ${err.message}`);
  }
  return [...diffSnapshots(top, prev, next), ...stale.events, ...reminders].map(push);
}

/** Check every recent repository now (one run at a time). */
export function checkAll(opts = {}) {
  if (running) return running;
  running = (async () => {
    broadcast('status', { ...status(), running: true });
    const settings = await readNotifySettings();
    const fetch = opts.fetch ?? settings.fetch;
    const paths = opts.paths || ((await loadStore()).recent || []).map((r) => r.path).slice(0, 20);
    const found = [];
    for (const p of paths) {
      try {
        found.push(...(await checkRepo(p, { fetch, staleDays: settings.staleDays })));
      } catch { /* repository moved or broken: the dashboard shows that */ }
    }
    lastCheck = new Date().toISOString();
    return found;
  })().finally(() => {
    running = null;
    broadcast('status', status());
  });
  return running;
}

function schedule(delayMs) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const s = await readNotifySettings().catch(() => DEFAULTS);
    if (s.enabled) await checkAll().catch(() => {});
    schedule(Math.max(1, Math.min(1440, +s.intervalMin || DEFAULTS.intervalMin)) * 60000);
  }, delayMs);
  timer.unref?.();
}

/** Start the background loop (first check shortly after start-up, to record a baseline). */
export function startNotifier({ firstDelayMs = 15000 } = {}) {
  schedule(firstDelayMs);
  return () => clearTimeout(timer);
}

/** Test helper: forget everything. */
export function resetNotifications() {
  events.length = 0;
  snapshots.clear();
  repoErrors.clear();
  staleAlerts.clear();
  handoffAlerts.clear();
  handoffErrors.clear();
  readUpTo = 0;
  lastCheck = null;
}

/** GET /api/notifications/stream */
export function serveNotifications(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 5000\n\n');
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  send('status', status());
  listeners.add(send);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    listeners.delete(send);
  });
}

export const notifyAppMethods = {
  /** p: { markRead } */
  async notifications(p = {}) {
    if (p.markRead) {
      readUpTo = eventId;
      broadcast('status', status());
    }
    const errors = Object.fromEntries(repoErrors);
    for (const [repo, error] of handoffErrors) errors[repo] = [errors[repo], error].filter(Boolean).join('\n');
    return { events: events.slice().reverse(), ...status(), readUpTo, errors, settings: await readNotifySettings() };
  },

  /** Read or update settings. p: { enabled, intervalMin, fetch } (all optional) */
  async notifySettings(p = {}) {
    const store = await loadStore();
    store.settings ||= {};
    const cur = { ...DEFAULTS, ...(store.settings.notify || {}) };
    const next = { ...cur };
    if (p.enabled != null) next.enabled = !!p.enabled;
    if (p.fetch != null) next.fetch = !!p.fetch;
    if (p.staleDays != null) {
      const n = Number(p.staleDays);
      if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Error('Stale PR days must be between 1 and 3650');
      next.staleDays = n;
    }
    if (p.intervalMin != null) {
      const n = Math.round(+p.intervalMin);
      if (!(n >= 1 && n <= 1440)) throw new Error('The interval must be between 1 and 1440 minutes');
      next.intervalMin = n;
    }
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      store.settings.notify = next;
      await saveStore(store);
      if (timer && (next.intervalMin !== cur.intervalMin || (next.enabled && !cur.enabled))) schedule(next.enabled && !cur.enabled ? 1000 : next.intervalMin * 60000);
    }
    return next;
  },

  /** Check now. p: { fetch } */
  async notifyCheck(p = {}) {
    const found = await checkAll({ fetch: p.fetch });
    return { found: found.length, ...status() };
  },
};
