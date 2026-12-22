// Repository lifecycle: open / close / refresh.
import { api, eventsUrl } from './api.js';
import { app, emit, on } from './state.svelte.js';
import { navigate } from './router.svelte.js';
import { toast } from './ui.svelte.js';
import { debounce } from './format.js';

export async function loadRefs() {
  try {
    app.refs = (await api('refs')).refs;
  } catch {
    app.refs = [];
  }
  return app.refs;
}

// Refreshes can overlap (live events, focus, after actions); never let an older response win.
let overviewSeq = 0;

export async function refreshOverview() {
  if (!app.repo) return;
  const seq = ++overviewSeq;
  const repo = app.repo;
  try {
    const ov = await api('overview');
    if (seq === overviewSeq && repo === app.repo) app.overview = ov;
  } catch (err) {
    if (seq === overviewSeq) toast(err.message, 'error');
  }
}

/** Reload overview + refs, then tell mounted views to refresh. */
export const refreshAll = debounce(async () => {
  if (!app.repo) return;
  await Promise.all([refreshOverview(), loadRefs()]);
  emit('refresh');
}, 120);

on('changed', () => refreshAll());

// ----- live updates: the server watches the repository and pushes change events -----

let events = null;

function connectEvents() {
  events?.close();
  events = null;
  app.live = false;
  if (!app.repo || typeof EventSource === 'undefined') return;
  const es = new EventSource(eventsUrl(app.repo));
  es.onopen = () => (app.live = true);
  es.onerror = () => (app.live = false); // EventSource reconnects by itself
  es.addEventListener('change', () => refreshAll());
  events = es;
}

export async function openRepo(path, { view, params } = {}) {
  try {
    const r = await api('openRepo', { path }, { repo: null });
    // Load data for the new repo before switching, so views never mount against stale state.
    const [overview, refs] = await Promise.all([
      api('overview', {}, { repo: r.path }),
      api('refs', {}, { repo: r.path }).then((x) => x.refs).catch(() => []),
    ]);
    app.overview = overview;
    app.refs = refs;
    app.repo = r.path;
    connectEvents();
    localStorage.setItem('lastRepo', r.path);
    document.title = `${r.name} — gitstuff`;
    const target = view || localStorage.getItem('lastView') || 'changes';
    navigate(target === 'welcome' || target === 'home' ? 'changes' : target, view ? params : {});
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

export function closeRepo() {
  app.repo = null;
  connectEvents();
  app.overview = null;
  app.refs = [];
  localStorage.removeItem('lastRepo');
  document.title = 'gitstuff';
  navigate('home');
}
