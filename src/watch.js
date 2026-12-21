// Live updates: watch a repository's work tree and git directory and notify subscribed browsers
// (Server-Sent Events) so the UI refreshes as soon as something changes, e.g. from the command line.
import fs from 'node:fs';
import path from 'node:path';
import { gitOut } from './git.js';

const DEBOUNCE_MS = 300;
const repos = new Map(); // top -> { clients: Set<fn>, watchers: fs.FSWatcher[], timer, kinds }

// Native recursive watching is cheap on Windows and macOS. Elsewhere it walks every directory
// (huge for node_modules), so we only watch git metadata there and rely on focus/poll for files.
const RECURSIVE_WORKTREE = process.platform === 'win32' || process.platform === 'darwin';

/** Changes that never matter to the UI (or that our own read-only git commands cause). */
export function ignored(rel) {
  const p = rel.replace(/\\/g, '/');
  if (/(^|\/)node_modules(\/|$)/.test(p)) return true;
  if (/(^|\/)\.git\/(objects|logs|lfs|hooks|modules|fsmonitor[^/]*)(\/|$)/.test(p)) return true;
  if (/^(objects|logs|lfs|hooks|modules)(\/|$)/.test(p)) return true; // relative to the git dir
  if (/\.lock$/.test(p)) return true;
  if (/(^|\/)gitstuff-[^/]*$/.test(p)) return true;
  if (/(^|\/)(FETCH_HEAD|ORIG_HEAD|AUTO_MERGE|COMMIT_EDITMSG)$/.test(p)) return true;
  return false;
}

function emit(entry) {
  const kinds = [...entry.kinds];
  entry.kinds.clear();
  entry.timer = null;
  for (const send of entry.clients) send({ kinds });
}

function onChange(entry, kind, filename) {
  if (filename && ignored(String(filename))) return;
  entry.kinds.add(kind);
  if (!entry.timer) entry.timer = setTimeout(() => emit(entry), DEBOUNCE_MS);
}

function tryWatch(entry, dir, recursive, kind, filter) {
  try {
    const w = fs.watch(dir, { recursive, persistent: false }, (_event, filename) => {
      if (filter && filename && !filter(String(filename))) return;
      onChange(entry, kind, filename);
    });
    w.on('error', () => {});
    entry.watchers.push(w);
  } catch { /* directory missing or watching unsupported: the UI still refreshes on focus */ }
}

async function startWatching(top) {
  const [gitDir, commonRaw] = (await gitOut(top, ['rev-parse', '--absolute-git-dir', '--git-common-dir'])).split('\n');
  const commonDir = path.resolve(top, commonRaw.trim());
  const entry = { clients: new Set(), watchers: [], timer: null, kinds: new Set() };
  const insideTop = (d) => path.resolve(d).toLowerCase().startsWith(path.resolve(top).toLowerCase() + path.sep);

  if (RECURSIVE_WORKTREE) {
    tryWatch(entry, top, true, 'files', (f) => !/^\.git([\\/]|$)/.test(f) || /^\.git[\\/](HEAD|index|refs|packed-refs|MERGE_HEAD|rebase-|stash)/.test(f));
    if (!insideTop(commonDir)) tryWatch(entry, commonDir, true, 'git');
    if (!insideTop(gitDir) && gitDir !== commonDir) tryWatch(entry, gitDir, false, 'git');
  } else {
    tryWatch(entry, top, false, 'files');
    tryWatch(entry, gitDir, false, 'git');
    if (commonDir !== gitDir) tryWatch(entry, commonDir, false, 'git');
    tryWatch(entry, path.join(commonDir, 'refs'), true, 'git');
  }
  return entry;
}

/** Subscribe to change notifications for a repository; returns an unsubscribe function. */
export async function subscribe(top, send) {
  let entry = repos.get(top);
  if (!entry) {
    entry = await startWatching(top);
    repos.set(top, entry);
  }
  entry.clients.add(send);
  return () => {
    entry.clients.delete(send);
    if (!entry.clients.size) {
      for (const w of entry.watchers) w.close();
      clearTimeout(entry.timer);
      repos.delete(top);
    }
  };
}

/** HTTP handler for GET /api/events?repo=... (Server-Sent Events). */
export async function serveEvents(req, res, top) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const send = (data) => res.write(`event: change\ndata: ${JSON.stringify(data)}\n\n`);
  const unsubscribe = await subscribe(top, send);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
}
