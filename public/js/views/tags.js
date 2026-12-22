import { api, act } from '../api.js';
import { state } from '../state.js';
import { h, clear, relTime, fmtDate, contextMenu, confirmDialog, spinner, empty, copyText, badge, errorBox } from '../ui.js';
import { createTag, checkout, createBranch } from '../actions.js';

export default {
  id: 'tags',
  mount(el, _params, { navigate }) {
    let tags = [];
    let filter = '';
    const body = h('div', { class: 'pane-scroll p-4' }, spinner());
    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Tags'),
        h('input', { type: 'search', placeholder: 'Filter tags…', class: 'input input-xs w-56', oninput: (e) => { filter = e.target.value.toLowerCase(); render(); } }),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: () => act('fetch', { all: true, tags: true }, { success: 'Fetched tags', label: 'Fetching' }) }, 'Fetch tags'),
        h('button', { class: 'btn btn-xs', onclick: () => act('pushTags', {}, { success: 'All tags pushed', label: 'Pushing' }) }, 'Push all tags'),
        h('button', { class: 'btn btn-xs btn-primary', onclick: () => createTag('HEAD') }, '+ New tag')),
      body));

    async function load() {
      try {
        tags = (await api('tags')).tags;
        render();
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    function render() {
      clear(body);
      const list = tags.filter((t) => !filter || t.name.toLowerCase().includes(filter));
      if (!list.length) return body.append(empty(tags.length ? 'No tags match' : 'No tags yet'));
      body.append(h('div', { class: 'rounded-box border border-base-300 overflow-x-auto' }, h('table', { class: 'table table-sm table-zebra' },
        h('thead', null, h('tr', null, h('th', null, 'Tag'), h('th', null, 'Commit'), h('th', null, 'Message'), h('th', null, 'Date'), h('th', null, ''))),
        h('tbody', null, list.map((t) => h('tr', { class: 'hover:bg-base-content/5', oncontextmenu: (e) => contextMenu(e, menu(t)) },
          h('td', { class: 'whitespace-nowrap' }, h('b', { class: 'cursor-pointer hover:underline', onclick: () => navigate('history', { ref: t.name }) }, '🏷 ', t.name), t.annotated ? badge('annotated', 'tag', { title: `Annotated by ${t.tagger}`, class: 'ml-1' }) : null),
          h('td', null, h('code', { class: 'sha cursor-pointer hover:underline', onclick: () => navigate('history', { ref: t.name, sha: t.sha }) }, t.sha.slice(0, 7))),
          h('td', { class: 'max-w-md truncate', title: t.subject }, t.subject),
          h('td', { class: 'text-xs opacity-60 whitespace-nowrap', title: fmtDate(t.date) }, relTime(t.date)),
          h('td', { class: 'text-right' }, h('button', { class: 'btn btn-ghost btn-xs', onclick: (e) => contextMenu(e, menu(t)) }, '⋯'))))))));
    }

    function menu(t) {
      const remotes = state.overview?.remotes || [];
      return [
        { header: t.name },
        { label: 'View history', onClick: () => navigate('history', { ref: t.name }) },
        { label: 'Browse files', onClick: () => navigate('files', { rev: t.name }) },
        { label: 'Checkout (detached)', onClick: () => checkout(t.name, { detach: true }) },
        { label: 'Create branch from tag…', onClick: () => createBranch(t.name) },
        { label: 'Compare with HEAD', onClick: () => navigate('compare', { base: t.name, head: 'HEAD' }) },
        '-',
        ...remotes.map((r) => ({ label: `Push to ${r}`, onClick: () => act('pushTags', { remote: r, name: t.name }, { success: `Pushed ${t.name} to ${r}` }) })),
        { label: 'Copy name', onClick: () => copyText(t.name) },
        '-',
        { label: 'Delete locally…', danger: true, onClick: () => del(t, null) },
        ...remotes.map((r) => ({ label: `Delete locally and on ${r}…`, danger: true, onClick: () => del(t, r) })),
      ];
    }

    async function del(t, remote) {
      if (!(await confirmDialog(`Delete tag ${t.name}?`, remote ? `The tag will also be deleted from ${remote}.` : 'Only the local tag is deleted.', { danger: true, confirmLabel: 'Delete' }))) return;
      act('deleteTag', { name: t.name, remote }, { success: `Deleted ${t.name}` });
    }

    load();
    return { refresh: load };
  },
};
