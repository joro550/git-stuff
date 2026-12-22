import { api, act } from '../api.js';
import { state } from '../state.js';
import { h, clear, spinner, empty, formDialog, confirmDialog, badge, errorBox } from '../ui.js';

const USEFUL = [
  ['pull.rebase', 'true', 'Rebase instead of merge when pulling'],
  ['fetch.prune', 'true', 'Remove deleted remote branches on fetch'],
  ['push.autoSetupRemote', 'true', 'Automatically set upstream on first push'],
  ['rebase.autoStash', 'true', 'Stash local changes automatically before rebasing'],
  ['rerere.enabled', 'true', 'Remember how you resolved conflicts and reuse it'],
  ['init.defaultBranch', 'main', 'Default branch name for new repos'],
  ['core.autocrlf', 'input', 'Line ending conversion (Windows: true, others: input)'],
  ['merge.conflictStyle', 'zdiff3', 'Show the base version inside conflict markers'],
];

const card = (...children) => h('div', { class: 'card card-border bg-base-200' }, h('div', { class: 'card-body p-5 gap-3' }, ...children));

export default {
  id: 'settings',
  mount(el) {
    const body = h('div', { class: 'pane-scroll p-4' }, spinner());
    el.append(h('div', { class: 'pane' }, h('div', { class: 'pane-toolbar' }, h('b', null, 'Settings')), body));
    let filter = '';

    async function load() {
      try {
        const { entries } = await api('config');
        render(entries);
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    function get(entries, key, scope) {
      const list = entries.filter((e) => e.key === key && (!scope || e.scope === scope));
      return list.length ? list[list.length - 1].value : '';
    }

    function render(entries) {
      clear(body);
      const wrap = h('div', { class: 'flex flex-col gap-4 max-w-5xl' });
      body.append(wrap);
      const name = h('input', { class: 'input input-sm w-full', value: get(entries, 'user.name', 'local') || get(entries, 'user.name') });
      const email = h('input', { class: 'input input-sm w-full', value: get(entries, 'user.email', 'local') || get(entries, 'user.email') });
      const scope = h('select', { class: 'select select-sm w-full' }, h('option', { value: 'local' }, 'This repository only'), h('option', { value: 'global' }, 'Global (all repositories)'));
      const field = (label, input) => h('fieldset', { class: 'fieldset' }, h('legend', { class: 'fieldset-legend' }, label), input);
      wrap.append(card(
        h('h3', { class: 'card-title text-base' }, 'Commit identity'),
        h('div', { class: 'grid grid-cols-1 md:grid-cols-3 gap-3' }, field('Name', name), field('Email', email), field('Save to', scope)),
        h('div', { class: 'text-xs opacity-60' }, `Currently committing as: ${state.overview?.user.name || '(unset)'} <${state.overview?.user.email || 'unset'}>`),
        h('div', { class: 'card-actions' }, h('button', {
          class: 'btn btn-primary btn-sm', onclick: async () => {
            await act('setConfig', { scope: scope.value, key: 'user.name', value: name.value.trim() }, { refresh: false });
            await act('setConfig', { scope: scope.value, key: 'user.email', value: email.value.trim() }, { success: 'Identity saved' });
            load();
          },
        }, 'Save identity'))));

      wrap.append(card(
        h('h3', { class: 'card-title text-base' }, 'Recommended settings'),
        h('div', { class: 'overflow-x-auto' }, h('table', { class: 'table table-sm' }, h('tbody', null, USEFUL.map(([key, val, desc]) => {
          const cur = get(entries, key);
          return h('tr', null,
            h('td', null, h('code', null, key)),
            h('td', { class: 'text-xs opacity-70' }, desc),
            h('td', null, cur ? h('code', null, cur) : h('span', { class: 'text-xs opacity-50' }, 'unset')),
            h('td', { class: 'text-right whitespace-nowrap' },
              cur !== val ? h('button', { class: 'btn btn-xs btn-soft btn-primary', onclick: () => set(key, val, 'global') }, `Set ${val} (global)`) : h('span', { class: 'text-success' }, '✓')));
        }))))));

      const listEl = h('tbody');
      const renderList = () => {
        clear(listEl);
        const list = entries.filter((e) => !filter || e.key.includes(filter) || e.value.toLowerCase().includes(filter));
        if (!list.length) listEl.append(h('tr', null, h('td', { colspan: 4 }, empty('No matching entries'))));
        for (const e of list) {
          listEl.append(h('tr', { class: 'hover:bg-base-content/5' },
            h('td', null, badge(e.scope, e.scope === 'local' ? 'info' : e.scope === 'global' ? 'branch' : 'neutral')),
            h('td', null, h('code', null, e.key)),
            h('td', { class: 'max-w-md truncate', title: `${e.value}\n${e.origin || ''}` }, e.value),
            h('td', { class: 'text-right whitespace-nowrap' },
              e.scope === 'local' || e.scope === 'global' ? [
                h('button', { class: 'btn btn-ghost btn-xs', title: 'Edit', onclick: () => edit(e) }, '✎'),
                h('button', { class: 'btn btn-ghost btn-xs text-error', title: 'Unset', onclick: () => unset(e) }, '✕'),
              ] : null)));
        }
      };
      wrap.append(card(
        h('div', { class: 'flex items-center gap-2' }, h('h3', { class: 'card-title text-base flex-1' }, 'All configuration'),
          h('input', { type: 'search', class: 'input input-sm w-56', placeholder: 'Filter…', oninput: (ev) => { filter = ev.target.value.toLowerCase(); renderList(); } }),
          h('button', { class: 'btn btn-sm', onclick: () => edit({ key: '', value: '', scope: 'local' }) }, '+ Add')),
        h('div', { class: 'overflow-x-auto' }, h('table', { class: 'table table-sm table-zebra' }, listEl))));
      renderList();
    }

    async function set(key, value, scope) {
      await act('setConfig', { key, value, scope }, { success: `Set ${key}`, refresh: false });
      load();
    }

    async function edit(e) {
      const v = await formDialog(e.key ? `Edit ${e.key}` : 'Add config entry', [
        { name: 'key', label: 'Key', value: e.key, placeholder: 'section.name' },
        { name: 'value', label: 'Value', value: e.value },
        { name: 'scope', label: 'Scope', type: 'select', options: ['local', 'global'], value: e.scope },
      ], { confirmLabel: 'Save', validate: (x) => (!/^[\w.-]+\.[\w-]+$/.test(x.key.trim()) ? 'Key must look like section.name' : null) });
      if (v) set(v.key.trim(), v.value, v.scope);
    }

    async function unset(e) {
      if (!(await confirmDialog(`Unset ${e.key}?`, `Removes it from ${e.scope} config.`, { danger: true, confirmLabel: 'Unset' }))) return;
      await act('setConfig', { key: e.key, scope: e.scope, unset: true }, { success: `Unset ${e.key}`, refresh: false });
      load();
    }

    load();
  },
};
