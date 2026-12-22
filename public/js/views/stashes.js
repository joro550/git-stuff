import { api, act } from '../api.js';
import { state } from '../state.js';
import { h, clear, splitPane, relTime, fmtDate, contextMenu, formDialog, confirmDialog, spinner, empty, statusIcon, splitPath, errorBox } from '../ui.js';
import { renderDiff } from '../diff.js';

export default {
  id: 'stashes',
  mount(el, params) {
    let stashes = [];
    let selected = null;
    const listEl = h('div', { class: 'pane-scroll' });
    const detail = h('div', { class: 'pane-scroll' }, empty('Select a stash'));
    const left = h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Stashes'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs btn-ghost text-error', onclick: clearAll }, 'Clear all'),
        h('button', { class: 'btn btn-xs btn-primary', onclick: newStash }, '+ Stash changes')),
      listEl);
    el.append(splitPane(left, detail, { key: 'stashes', initial: 380 }));

    async function load() {
      try {
        stashes = (await api('stashes')).stashes;
        renderList();
        if (selected && !stashes.some((s) => s.sha === selected.sha)) {
          selected = null;
          detail.replaceChildren(empty('Select a stash'));
        }
      } catch (err) {
        listEl.replaceChildren(errorBox(err.message));
      }
    }

    function renderList() {
      clear(listEl);
      if (!stashes.length) return listEl.append(empty('No stashes', 'Stash lets you shelve changes and come back to them later.'));
      for (const s of stashes) {
        listEl.append(h('div', {
          class: `lrow ${selected?.sha === s.sha ? 'active' : ''}`,
          onclick: () => select(s),
          oncontextmenu: (e) => contextMenu(e, menu(s)),
        },
        h('div', { class: 'flex-1 min-w-0' },
          h('div', { class: 'truncate' }, s.message.replace(/^(WIP on|On) [^:]+: /, '') || s.message),
          h('div', { class: 'text-xs opacity-60' }, h('code', null, s.ref), ' · ', s.message.match(/^(?:WIP on|On) ([^:]+):/)?.[1] || '', ' · ', relTime(s.date), s.hasUntracked ? ' · +untracked' : '')),
        h('div', { class: 'row-actions' },
          h('button', { class: 'btn btn-xs', title: 'Apply and keep stash', onclick: (e) => { e.stopPropagation(); apply(s, false); } }, 'Apply'),
          h('button', { class: 'btn btn-xs', title: 'Apply and drop stash', onclick: (e) => { e.stopPropagation(); apply(s, true); } }, 'Pop'))));
      }
    }

    function menu(s) {
      return [
        { header: s.ref },
        { label: 'Apply', onClick: () => apply(s, false) },
        { label: 'Apply (restore staged state too)', onClick: () => act('stashApply', { ref: s.ref, index: true }, { success: 'Stash applied' }) },
        { label: 'Pop', onClick: () => apply(s, true) },
        { label: 'Create branch from stash…', onClick: async () => {
          const v = await formDialog('Branch from stash', [{ name: 'name', label: 'Branch name' }], { confirmLabel: 'Create', intro: 'Checks out a new branch at the commit the stash was made on, applies the stash and drops it.' });
          if (v?.name.trim()) act('stashBranch', { ref: s.ref, name: v.name.trim() }, { success: `Created ${v.name}` });
        } },
        '-',
        { label: 'Drop…', danger: true, onClick: () => drop(s) },
      ];
    }

    function apply(s, pop) {
      return act('stashApply', { ref: s.ref, pop }, { success: pop ? 'Stash popped' : 'Stash applied' });
    }

    async function drop(s) {
      if (await confirmDialog(`Drop ${s.ref}?`, s.message, { danger: true, confirmLabel: 'Drop' })) act('stashDrop', { ref: s.ref }, { success: 'Stash dropped' });
    }

    async function clearAll() {
      if (!stashes.length) return;
      if (await confirmDialog('Drop ALL stashes?', `${stashes.length} stash(es) will be deleted.`, { danger: true, confirmLabel: 'Clear all' })) act('stashClear', {}, { success: 'All stashes dropped' });
    }

    async function newStash() {
      const s = state.overview?.status;
      const v = await formDialog('Stash changes', [
        { name: 'message', label: 'Message (optional)' },
        { name: 'untracked', label: 'Include untracked files', type: 'checkbox', value: true },
        { name: 'keepIndex', label: 'Keep staged changes in the working tree (--keep-index)', type: 'checkbox' },
        { name: 'staged', label: 'Only stash staged changes (--staged)', type: 'checkbox' },
      ], { confirmLabel: 'Stash', intro: s ? `${s.staged.length} staged, ${s.unstaged.length} unstaged, ${s.untracked.length} untracked.` : '' });
      if (v) act('stashSave', v, { success: 'Changes stashed' });
    }

    async function select(s) {
      selected = s;
      renderList();
      detail.replaceChildren(spinner());
      try {
        const { files } = await api('stashFiles', { ref: s.ref });
        clear(detail);
        detail.append(h('div', { class: 'flex flex-col gap-2 p-4 border-b border-base-300' },
          h('h2', { class: 'text-base font-semibold' }, s.message),
          h('div', { class: 'text-xs opacity-60' }, `${s.ref} · ${fmtDate(s.date)}`),
          h('div', { class: 'flex gap-1' },
            h('button', { class: 'btn btn-sm btn-primary', onclick: () => apply(s, true) }, 'Pop'),
            h('button', { class: 'btn btn-sm', onclick: () => apply(s, false) }, 'Apply'),
            h('button', { class: 'btn btn-sm btn-ghost text-error', onclick: () => drop(s) }, 'Drop'))));
        for (const f of files) {
          const { dir, name } = splitPath(f.path);
          const diffEl = h('div');
          const item = h('div', { class: 'cf-item' });
          item.append(h('div', {
            class: 'cf-row',
            onclick: async () => {
              item.classList.toggle('open');
              if (!item.classList.contains('open')) return clear(diffEl);
              diffEl.replaceChildren(spinner());
              const r = await api('stashFileDiff', { ref: s.ref, path: f.path, oldPath: f.oldPath, untracked: f.untracked }).catch((e) => ({ diff: '', error: e.message }));
              if (r.error) diffEl.replaceChildren(errorBox(r.error));
              else renderDiff(diffEl, r.diff);
            },
          }, h('span', { class: 'caret' }, '▸'), statusIcon(f.status), h('span', { class: 'flex-1 min-w-0 truncate' }, name, h('span', { class: 'file-dir' }, ' ', dir)),
          f.added != null ? h('span', { class: 'text-xs' }, h('span', { class: 'text-success' }, `+${f.added}`), ' ', h('span', { class: 'text-error' }, `−${f.deleted}`)) : null), diffEl);
          detail.append(item);
        }
        if (files.length <= 3) detail.querySelectorAll('.cf-row').forEach((r) => r.click());
      } catch (err) {
        detail.replaceChildren(errorBox(err.message));
      }
    }

    load();
    if (params.new) setTimeout(newStash, 0);
    return { refresh: load };
  },
};
