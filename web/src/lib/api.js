import { app, emit } from './state.svelte.js';
import { toast, outputDialog } from './ui.svelte.js';

// The server injects a per-process token into index.html. Under the Vite dev server the
// placeholder is left as-is and scripts/dev.js provides a fixed token instead.
const meta = document.querySelector('meta[name="gitstuff-token"]')?.content || '';
const TOKEN = meta && !meta.startsWith('__') ? meta : import.meta.env.VITE_GITSTUFF_TOKEN || '';

/** Low-level RPC: resolves with data or throws an Error with the git message. */
export async function api(method, params = {}, opts = {}) {
  return (await apiMeta(method, params, opts)).data;
}

/** Like api() but also returns the undo entry the server recorded for this call, if any. */
export async function apiMeta(method, params = {}, { repo = app.repo } = {}) {
  const res = await fetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': TOKEN },
    body: JSON.stringify({ repo, ...params }),
  });
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`Server error (${res.status})`);
  }
  if (!payload.ok) {
    const err = new Error(payload.error || 'Unknown error');
    err.args = payload.args;
    err.stale = payload.stale;
    throw err;
  }
  return { data: payload.data, undo: payload.undo || null };
}

// Set by lib/undo.js (avoids a circular import): undoes the given journal entry.
let undoHandler = null;
export function setUndoHandler(fn) {
  undoHandler = fn;
}

/**
 * Run a mutating action with progress indication, error toasts and a repo refresh afterwards.
 * Returns the data (or true), or undefined on failure.
 */
export async function act(method, params = {}, { success, showOutput = false, refresh = true, label } = {}) {
  app.busy++;
  const t = label ? toast(label + '…', 'info', { ttl: 0 }) : null;
  try {
    const { data, undo } = await apiMeta(method, params);
    const action = undo && undoHandler ? { label: 'Undo', run: () => undoHandler(undo.id) } : undefined;
    if (data && data.conflicts) {
      toast('Stopped with conflicts. Resolve them in Changes, then continue.', 'warn', { details: data.output, ttl: 12000 });
    } else if (data && data.stopped) {
      toast('Rebase paused. See the banner at the top to continue or abort.', 'warn', { details: data.output, ttl: 12000 });
    } else if (showOutput && data?.output) {
      outputDialog(success || 'Output', data.output);
    } else if (success) {
      toast(success, 'success', { ...(data?.output ? { details: data.output } : {}), action, ttl: action ? 6000 : undefined });
    }
    return data ?? true;
  } catch (err) {
    const msg = err.message.split('\n').slice(0, 6).join('\n');
    toast(msg, 'error', { details: err.message.length > msg.length ? err.message : undefined });
    return undefined;
  } finally {
    t?.remove();
    app.busy--;
    if (refresh) emit('changed');
  }
}

export function eventsUrl(repo) {
  return `/api/events?token=${encodeURIComponent(TOKEN)}&repo=${encodeURIComponent(repo)}`;
}

export function notificationsUrl() {
  return `/api/notifications/stream?token=${encodeURIComponent(TOKEN)}`;
}

export function dockerLogsUrl(repo, id) {
  return `/api/docker/logs/stream?token=${encodeURIComponent(TOKEN)}&repo=${encodeURIComponent(repo)}&id=${encodeURIComponent(id)}`;
}

export function blobUrl(rev, path) {
  return `/api/blob?token=${encodeURIComponent(TOKEN)}&repo=${encodeURIComponent(app.repo)}&rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}`;
}
