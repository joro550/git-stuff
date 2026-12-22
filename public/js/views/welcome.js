import { api } from '../api.js';
import { h, clear, modal, toast, relTime, spinner, formDialog, badge, errorBox } from '../ui.js';

/** Folder browser dialog; resolves with the chosen path or null. */
export async function browseFolder(start, { title = 'Choose a folder', selectLabel = 'Open this folder' } = {}) {
  const pathInput = h('input', { class: 'input input-sm flex-1' });
  const list = h('ul', { class: 'menu menu-sm w-full flex-nowrap h-[50vh] overflow-auto bg-base-100 rounded-box border border-base-300' });
  const drives = h('div', { class: 'flex flex-wrap gap-1' });
  let current = null;
  let closeDialog = () => {};
  let chosen = null;

  async function load(p) {
    list.replaceChildren(spinner());
    try {
      const r = await api('listDir', { path: p }, { repo: null });
      current = r;
      pathInput.value = r.path;
      drives.replaceChildren(
        h('button', { class: 'btn btn-xs', onclick: () => load(r.home) }, '⌂ Home'),
        ...r.drives.map((d) => h('button', { class: 'btn btn-xs', onclick: () => load(d) }, d)),
      );
      clear(list);
      if (r.parent) list.append(h('li', null, h('a', { onclick: () => load(r.parent) }, '📁 ..')));
      for (const d of r.dirs) {
        list.append(h('li', null, h('a', { class: d.isRepo ? 'font-semibold' : '', onclick: () => load(d.path), title: d.path },
          d.isRepo ? h('span', { class: 'text-primary' }, '◆') : '📁',
          h('span', { class: 'flex-1 truncate' }, d.name),
          d.isRepo ? badge('git', 'branch') : null,
          d.isRepo ? h('button', { class: 'btn btn-xs btn-primary', onclick: (e) => { e.stopPropagation(); chosen = d.path; closeDialog(); } }, 'Open') : null)));
      }
      if (!r.dirs.length) list.append(h('li', { class: 'p-3 opacity-60' }, 'No sub-folders'));
    } catch (err) {
      list.replaceChildren(errorBox(err.message));
    }
  }
  pathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      load(pathInput.value);
    }
  });
  load(start);
  const v = await modal({
    title,
    wide: true,
    onOpen: (close) => (closeDialog = close),
    body: h('div', { class: 'flex flex-col gap-2' }, h('div', { class: 'join w-full' }, h('div', { class: 'join-item flex-1 flex' }, pathInput), h('button', { class: 'btn btn-sm join-item', onclick: () => load(pathInput.value) }, 'Go')), drives, list),
    actions: [
      { label: 'Cancel', value: null },
      { label: selectLabel, primary: true, onClick: () => current?.path || pathInput.value },
    ],
  });
  return chosen || v || null;
}

export default {
  id: 'welcome',
  mount(el, _params, { openRepo }) {
    const pathInput = h('input', { class: 'input join-item flex-1', placeholder: 'C:\\path\\to\\repo  or  /home/me/project', autofocus: true });
    const open = () => pathInput.value.trim() && openRepo(pathInput.value.trim());
    pathInput.addEventListener('keydown', (e) => e.key === 'Enter' && open());
    const recentEl = h('ul', { class: 'menu w-full p-0' }, spinner());

    el.append(h('div', { class: 'pane-scroll' }, h('div', { class: 'max-w-2xl mx-auto px-5 py-14 flex flex-col gap-5' },
      h('div', null,
        h('h1', { class: 'text-3xl font-bold' }, h('span', { class: 'text-primary' }, '◆'), ' gitstuff'),
        h('p', { class: 'opacity-60 mt-1' }, 'Point at a git folder to get started.')),
      h('div', { class: 'card card-border bg-base-200' }, h('div', { class: 'card-body p-5' },
        h('h3', { class: 'card-title text-base' }, 'Open a repository'),
        h('div', { class: 'join w-full' },
          pathInput,
          h('button', { class: 'btn join-item', onclick: async () => { const p = await browseFolder(pathInput.value || undefined); if (p) openRepo(p); } }, 'Browse…'),
          h('button', { class: 'btn btn-primary join-item', onclick: open }, 'Open')))),
      h('div', { class: 'card card-border bg-base-200' }, h('div', { class: 'card-body p-5' }, h('h3', { class: 'card-title text-base' }, 'Recent'), recentEl)),
      h('div', { class: 'flex gap-2' },
        h('button', { class: 'btn btn-soft', onclick: () => clone(openRepo) }, '⇣ Clone a repository…'),
        h('button', { class: 'btn btn-soft', onclick: () => init(openRepo) }, '+ Initialize a new repository…')),
    )));

    async function loadRecent() {
      try {
        const { recent } = await api('recentRepos', {}, { repo: null });
        clear(recentEl);
        if (!recent.length) recentEl.append(h('li', { class: 'opacity-60 text-sm' }, 'No recent repositories yet.'));
        for (const r of recent) {
          recentEl.append(h('li', { class: r.exists ? '' : 'menu-disabled' }, h('a', { class: 'flex items-center gap-3', onclick: () => r.exists && openRepo(r.path) },
            h('div', { class: 'flex-1 min-w-0' }, h('div', { class: 'font-semibold' }, r.name), h('div', { class: 'text-xs opacity-60 truncate' }, r.path)),
            h('span', { class: 'text-xs opacity-60' }, r.exists ? relTime(r.openedAt) : 'missing'),
            h('button', { class: 'btn btn-ghost btn-xs btn-circle', title: 'Remove from list', onclick: async (e) => { e.stopPropagation(); await api('removeRecent', { path: r.path }, { repo: null }); loadRecent(); } }, '✕'))));
        }
      } catch (err) {
        recentEl.replaceChildren(errorBox(err.message));
      }
    }
    loadRecent();
  },
};

async function clone(openRepo) {
  const v = await formDialog('Clone repository', [
    { name: 'url', label: 'Repository URL', placeholder: 'https://github.com/user/repo.git' },
    { name: 'parent', label: 'Parent folder', placeholder: 'Defaults to your home folder' },
    { name: 'name', label: 'Folder name (optional)' },
    { name: 'branch', label: 'Branch (optional)' },
    { name: 'depth', label: 'Shallow clone depth (optional)', type: 'number' },
  ], { confirmLabel: 'Clone', validate: (x) => (!x.url.trim() ? 'URL is required' : null) });
  if (!v) return;
  const t = toast('Cloning… this may take a while', 'info', { ttl: 0 });
  try {
    const r = await api('cloneRepo', v, { repo: null });
    t.remove();
    toast(`Cloned into ${r.path}`, 'success');
    openRepo(r.path);
  } catch (err) {
    t.remove();
    toast(err.message, 'error');
  }
}

async function init(openRepo) {
  const v = await formDialog('Initialize repository', [
    { name: 'path', label: 'Folder (created if missing)' },
    { name: 'branch', label: 'Initial branch', value: 'main' },
  ], { confirmLabel: 'Initialize', validate: (x) => (!x.path.trim() ? 'Folder is required' : null) });
  if (!v) return;
  try {
    const r = await api('initRepo', v, { repo: null });
    toast(`Initialized ${r.path}`, 'success');
    openRepo(r.path);
  } catch (err) {
    toast(err.message, 'error');
  }
}
