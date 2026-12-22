import { api, act } from '../api.js';
import { h, clear, contextMenu, formDialog, confirmDialog, spinner, empty, copyText, errorBox } from '../ui.js';

function webUrl(url) {
  // Convert common git remote URLs into a browsable https URL.
  let m = url.match(/^git@([^:]+):(.+?)(\.git)?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = url.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+?)(\.git)?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = url.match(/^(https?:\/\/)(?:[^@/]+@)?(.+?)(\.git)?$/);
  if (m) return `${m[1]}${m[2]}`;
  return null;
}

export default {
  id: 'remotes',
  mount(el) {
    const body = h('div', { class: 'pane-scroll p-4' }, spinner());
    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Remotes'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: () => act('fetch', { all: true, prune: true }, { success: 'Fetched all', label: 'Fetching' }) }, '⇣ Fetch all'),
        h('button', { class: 'btn btn-xs btn-primary', onclick: add }, '+ Add remote')),
      body));

    async function load() {
      try {
        const { remotes } = await api('remotes');
        clear(body);
        if (!remotes.length) return body.append(empty('No remotes configured', 'Add a remote (e.g. "origin") to push and pull.'));
        body.append(h('div', { class: 'grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] gap-3' }, remotes.map((r) => {
          const web = webUrl(r.fetchUrl);
          return h('div', { class: 'card card-border bg-base-200' }, h('div', { class: 'card-body p-4 gap-2' },
            h('div', { class: 'flex items-center gap-2' },
              h('b', { class: 'flex-1' }, '☁ ', r.name),
              h('button', { class: 'btn btn-sm', onclick: () => act('fetch', { remote: r.name, prune: true }, { success: `Fetched ${r.name}`, label: `Fetching ${r.name}` }) }, 'Fetch'),
              h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => contextMenu(e, menu(r)) }, '⋯')),
            h('div', { class: 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs' },
              h('span', { class: 'opacity-60' }, 'Fetch'), h('code', { class: 'break-all cursor-pointer hover:underline', title: 'Copy', onclick: () => copyText(r.fetchUrl) }, r.fetchUrl),
              r.pushUrl !== r.fetchUrl ? [h('span', { class: 'opacity-60' }, 'Push'), h('code', { class: 'break-all cursor-pointer hover:underline', onclick: () => copyText(r.pushUrl) }, r.pushUrl)] : null),
            web ? h('a', { href: web, target: '_blank', rel: 'noopener', class: 'link link-primary text-xs' }, 'Open in browser ↗') : null));
        })));
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    function menu(r) {
      return [
        { header: r.name },
        { label: 'Edit URL…', onClick: () => editUrl(r, false) },
        { label: 'Set separate push URL…', onClick: () => editUrl(r, true) },
        { label: 'Rename…', onClick: () => rename(r) },
        { label: 'Prune stale remote branches', onClick: () => act('pruneRemote', { name: r.name }, { success: 'Pruned', showOutput: true }) },
        '-',
        { label: 'Remove…', danger: true, onClick: () => remove(r) },
      ];
    }

    async function add() {
      const v = await formDialog('Add remote', [
        { name: 'name', label: 'Name', value: 'origin' },
        { name: 'url', label: 'URL', placeholder: 'git@github.com:user/repo.git' },
        { name: 'fetch', label: 'Fetch immediately', type: 'checkbox', value: true },
      ], { confirmLabel: 'Add', validate: (x) => (!x.name.trim() || !x.url.trim() ? 'Name and URL are required' : null) });
      if (v) act('addRemote', { name: v.name.trim(), url: v.url.trim(), fetch: v.fetch }, { success: `Added ${v.name}` });
    }

    async function editUrl(r, push) {
      const v = await formDialog(`${push ? 'Push' : 'Fetch'} URL for ${r.name}`, [{ name: 'url', label: 'URL', value: push ? r.pushUrl : r.fetchUrl }], { confirmLabel: 'Save' });
      if (v?.url.trim()) act('setRemoteUrl', { name: r.name, url: v.url.trim(), push }, { success: 'URL updated' });
    }

    async function rename(r) {
      const v = await formDialog(`Rename ${r.name}`, [{ name: 'name', label: 'New name', value: r.name }], { confirmLabel: 'Rename' });
      if (v?.name.trim() && v.name.trim() !== r.name) act('renameRemote', { oldName: r.name, newName: v.name.trim() }, { success: 'Remote renamed' });
    }

    async function remove(r) {
      if (await confirmDialog(`Remove remote ${r.name}?`, 'Remote-tracking branches for this remote will be deleted locally. Nothing on the server changes.', { danger: true, confirmLabel: 'Remove' })) {
        act('removeRemote', { name: r.name }, { success: `Removed ${r.name}` });
      }
    }

    load();
    return { refresh: load };
  },
};
