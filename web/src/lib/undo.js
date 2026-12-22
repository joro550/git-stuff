// Undo the most recent gitstuff operation (Ctrl+Z, top bar ↶, or the Undo button on success toasts).
import { api, setUndoHandler } from './api.js';
import { app, emit } from './state.svelte.js';
import { confirmDialog, toast } from './ui.svelte.js';

let running = false;

export async function undoLast(id) {
  if (running || !app.repo) return;
  if (!app.overview?.undo?.count && !id) return toast('Nothing to undo', 'info');
  running = true;
  app.busy++;
  try {
    let r;
    try {
      r = await api('undo', { id });
    } catch (err) {
      if (!err.stale) throw err;
      // Something changed after the operation; undoing anyway could throw that work away.
      app.busy--;
      const ok = await confirmDialog('Undo anyway?', `${err.message}\n\nUndoing now resets those changes to how they were before the operation, which may discard work done since.`, { danger: true, confirmLabel: 'Undo anyway' });
      app.busy++;
      if (!ok) return;
      r = await api('undo', { id, force: true });
    }
    toast(`Undid: ${r.label}`, 'success', r.output ? { details: r.output } : {});
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    app.busy--;
    running = false;
    emit('changed');
  }
}

setUndoHandler(undoLast);
