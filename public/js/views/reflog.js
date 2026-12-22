import { api } from '../api.js';
import { h, clear, splitPane, spinner, empty, relTime, fmtDate, contextMenu, badge, errorBox } from '../ui.js';
import { renderCommitPanel, commitMenuItems } from '../commit.js';
import { refNames } from '../actions.js';

const KIND_BADGE = { commit: 'branch', checkout: 'info', reset: 'danger', rebase: 'tag', merge: 'remote', pull: 'remote' };

export default {
  id: 'reflog',
  mount(el, params, { navigate }) {
    const refInput = h('input', { value: params.ref || 'HEAD', list: 'reflog-refs', class: 'input input-xs w-52' });
    const refs = h('datalist', { id: 'reflog-refs' }, h('option', { value: 'HEAD' }), refNames({ tags: false, remotes: false }).map((n) => h('option', { value: n })));
    refInput.addEventListener('change', load);
    const list = h('div', { class: 'pane-scroll' });
    const detail = h('div', { class: 'pane-scroll' }, empty('Select an entry', 'The reflog records every position HEAD (or a branch) has been at — use it to recover from bad resets, rebases or deleted branches.'));
    el.append(splitPane(
      h('div', { class: 'pane' }, h('div', { class: 'pane-toolbar' }, h('b', null, 'Reflog'), refInput, refs), list),
      detail, { key: 'reflog', initial: 520 }));

    async function load() {
      list.replaceChildren(spinner());
      try {
        const { entries } = await api('reflog', { ref: refInput.value.trim() || 'HEAD', limit: 500 });
        clear(list);
        if (!entries.length) return list.append(empty('No reflog entries'));
        for (const e of entries) {
          const [kind] = e.action.split(':');
          const word = kind.replace(/\s.*/, '');
          list.append(h('div', {
            class: 'lrow',
            onclick: (ev) => {
              list.querySelectorAll('.active').forEach((x) => x.classList.remove('active'));
              ev.currentTarget.classList.add('active');
              renderCommitPanel(detail, e.sha, { navigate });
            },
            oncontextmenu: (ev) => contextMenu(ev, commitMenuItems({ sha: e.sha, subject: e.subject, parents: [] }, { navigate })),
          },
          h('code', { class: 'sha' }, e.short),
          badge(kind, KIND_BADGE[word] || 'neutral'),
          h('div', { class: 'flex-1 min-w-0' }, h('div', { class: 'truncate' }, e.action.slice(kind.length + 1).trim() || e.subject), h('div', { class: 'text-xs opacity-60 truncate' }, e.subject)),
          h('span', { class: 'text-xs opacity-60 whitespace-nowrap', title: fmtDate(e.date) }, e.selector, ' · ', relTime(e.date))));
        }
      } catch (err) {
        list.replaceChildren(errorBox(err.message));
      }
    }

    load();
    return { refresh: load };
  },
};
