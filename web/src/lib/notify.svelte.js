// Background-check notifications: the server fetches recent repositories every few minutes and
// pushes events (new upstream commits, stacks needing a sync, PR reviews/checks/merges, comments).
import { api, notificationsUrl } from './api.js';
import { app, emit } from './state.svelte.js';
import { toast } from './ui.svelte.js';
import { navigate } from './router.svelte.js';
import { openRepo } from './session.js';

export const notes = $state({ events: [], unread: 0, readUpTo: 0, running: false, lastCheck: null, errors: {}, settings: null, connected: false });

const TOAST = { success: 'success', warning: 'warn', error: 'error', info: 'info' };
let source = null;

export async function loadNotifications(markRead = false) {
  try {
    const r = await api('notifications', { markRead }, { repo: null });
    Object.assign(notes, { events: r.events, unread: r.unread, readUpTo: r.readUpTo, running: r.running, lastCheck: r.lastCheck, errors: r.errors, settings: r.settings });
  } catch { /* server restarting */ }
}

export function connectNotifications() {
  if (source || typeof EventSource === 'undefined') return;
  loadNotifications();
  source = new EventSource(notificationsUrl());
  source.onopen = () => (notes.connected = true);
  source.onerror = () => (notes.connected = false);
  source.addEventListener('status', (e) => {
    const s = JSON.parse(e.data);
    notes.unread = s.unread;
    notes.running = s.running;
    notes.lastCheck = s.lastCheck;
  });
  source.addEventListener('notify', (e) => {
    const ev = JSON.parse(e.data);
    if (notes.events.some((x) => x.id === ev.id)) return;
    notes.events = [ev, ...notes.events].slice(0, 100);
    notes.unread++;
    toast(`${ev.repoName}: ${ev.title}`, TOAST[ev.level] || 'info', { details: ev.body, action: { label: 'Show', run: () => openEvent(ev) }, ttl: 8000 });
    browserNotify(ev);
    if (ev.repo === app.repo) emit('changed');
  });
}

function browserNotify(ev) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return; // the toast is enough
  try {
    const n = new Notification(`${ev.repoName}: ${ev.title}`, { body: ev.body || '', tag: `gitstuff-${ev.id}` });
    n.onclick = () => {
      window.focus();
      openEvent(ev);
      n.close();
    };
  } catch { /* some browsers only allow notifications from a service worker */ }
}

/** Ask for permission to show desktop notifications. Returns the resulting permission. */
export async function requestBrowserPermission() {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'default') return Notification.requestPermission();
  return Notification.permission;
}

/** Jump to the place an event is about. */
export async function openEvent(ev) {
  if (ev.repo !== app.repo && !(await openRepo(ev.repo))) return;
  if (ev.kind === 'comments' || ev.kind === 'review' || ev.kind === 'review-request' || ev.kind === 'stale-pr') navigate('review', ev.number != null ? { number: ev.number } : { branch: ev.branch });
  else if (ev.kind === 'stack' || ev.kind === 'merged' || ev.kind === 'closed') navigate('stacks');
  else if (ev.kind === 'checks' && ev.url) window.open(ev.url, '_blank', 'noopener');
  else if (ev.kind === 'behind') navigate('history', { ref: ev.branch });
}

export async function checkNow() {
  notes.running = true;
  try {
    const r = await api('notifyCheck', {}, { repo: null });
    if (!r.found) toast('Checked: nothing new', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
  await loadNotifications();
}
