import { state, emit } from './state.js';
import { toast, outputDialog } from './ui.js';

const TOKEN = document.querySelector('meta[name="gitstuff-token"]').content;

let busy = 0;
function setBusy(delta) {
  busy += delta;
  document.body.classList.toggle('busy', busy > 0);
}

/** Low-level RPC: resolves with data or throws an Error with the git message. */
export async function api(method, params = {}, { repo = state.repo } = {}) {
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
    throw err;
  }
  return payload.data;
}

/**
 * Run a mutating action with progress indication, error toasts and a repo refresh afterwards.
 * Returns the data, or undefined on failure.
 */
export async function act(method, params = {}, { success, showOutput = false, refresh = true, label } = {}) {
  setBusy(1);
  const t = label ? toast(label + '…', 'info', { ttl: 0 }) : null;
  try {
    const data = await api(method, params);
    if (data && data.conflicts) {
      toast('Stopped with conflicts. Resolve them in Changes, then continue.', 'warn', { details: data.output, ttl: 12000 });
    } else if (data && data.stopped) {
      toast('Rebase paused. See the banner at the top to continue or abort.', 'warn', { details: data.output, ttl: 12000 });
    } else if (showOutput && data?.output) {
      outputDialog(success || 'Output', data.output);
    } else if (success) {
      toast(success, 'success', data?.output ? { details: data.output } : {});
    }
    return data ?? true;
  } catch (err) {
    const msg = err.message.split('\n').slice(0, 6).join('\n');
    toast(msg, 'error', { details: err.message.length > msg.length ? err.message : undefined });
    return undefined;
  } finally {
    t?.remove();
    setBusy(-1);
    if (refresh) emit('changed');
  }
}

export function blobUrl(rev, path) {
  return `/api/blob?token=${encodeURIComponent(TOKEN)}&repo=${encodeURIComponent(state.repo)}&rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}`;
}
