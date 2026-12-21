// Repository lifecycle: open / close / refresh.
import { api } from './api.js';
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

export async function refreshOverview() {
  if (!app.repo) return;
  try {
    app.overview = await api('overview');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Reload overview + refs, then tell mounted views to refresh. */
export const refreshAll = debounce(async () => {
  if (!app.repo) return;
  await Promise.all([refreshOverview(), loadRefs()]);
  emit('refresh');
}, 120);

on('changed', () => refreshAll());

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
    localStorage.setItem('lastRepo', r.path);
    document.title = `${r.name} — gitstuff`;
    const target = view || localStorage.getItem('lastView') || 'changes';
    navigate(target === 'welcome' ? 'changes' : target, view ? params : {});
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

export function closeRepo() {
  app.repo = null;
  app.overview = null;
  app.refs = [];
  localStorage.removeItem('lastRepo');
  document.title = 'gitstuff';
  navigate('welcome');
}
