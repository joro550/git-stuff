// Hash router: #/view?param=value. `#repo=<path>` is a one-shot instruction to open a repository.

export const route = $state({ view: null, params: {}, n: 0 });

export function parseHash() {
  const raw = location.hash.slice(1);
  if (raw.startsWith('repo=')) return { repo: decodeURIComponent(raw.slice(5)) };
  const [p, q] = raw.replace(/^\//, '').split('?');
  return { view: p || null, params: Object.fromEntries(new URLSearchParams(q || '')) };
}

function hashFor(view, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
  return `#/${view}${q ? '?' + q : ''}`;
}

export function navigate(view, params = {}) {
  const hash = hashFor(view, params);
  if (location.hash === hash) {
    // Same URL: remount the view (e.g. to re-open a dialog requested via params).
    route.view = view;
    route.params = params;
    route.n++;
  } else location.hash = hash;
}

/** Update the URL without remounting the current view. */
export function replaceHash(view, params) {
  history.replaceState(null, '', hashFor(view, params));
}

export function syncFromHash() {
  const r = parseHash();
  if (!r.repo) {
    route.view = r.view;
    route.params = r.params;
  }
  return r;
}
