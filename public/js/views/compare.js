import { api } from '../api.js';
import { state } from '../state.js';
import { h, clear, spinner, empty, relTime, statusIcon, splitPath, splitPane, errorBox } from '../ui.js';
import { renderDiff } from '../diff.js';
import { refNames, mergeInto } from '../actions.js';
import { renderCommitPanel } from '../commit.js';

export default {
  id: 'compare',
  mount(el, params, { navigate }) {
    const cur = state.overview?.status.branch.head || 'HEAD';
    const base = h('input', { value: params.base || defaultBase(), list: 'cmp-refs', class: 'input input-sm w-52' });
    const head = h('input', { value: params.head || cur, list: 'cmp-refs', class: 'input input-sm w-52' });
    const refs = h('datalist', { id: 'cmp-refs' }, h('option', { value: 'HEAD' }), refNames().map((n) => h('option', { value: n })));
    const left = h('div', { class: 'pane-scroll' });
    const right = h('div', { class: 'pane-scroll' }, empty('Pick two refs and press Compare'));
    [base, head].forEach((i) => i.addEventListener('keydown', (e) => e.key === 'Enter' && run()));

    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('span', { class: 'text-xs opacity-60' }, 'Base'), base,
        h('button', { class: 'btn btn-ghost btn-sm btn-square', title: 'Swap', onclick: () => { [base.value, head.value] = [head.value, base.value]; run(); } }, '⇄'),
        h('span', { class: 'text-xs opacity-60' }, 'Compare'), head, refs,
        h('button', { class: 'btn btn-sm btn-primary', onclick: run }, 'Compare'),
        h('div', { class: 'flex-1' }),
        h('span', { class: 'text-xs opacity-60 max-xl:hidden' }, 'Changes in "compare" since it diverged from "base" (three-dot diff).')),
      splitPane(h('div', { class: 'pane' }, left), right, { key: 'compare', initial: 420 })));

    function defaultBase() {
      const names = refNames();
      for (const n of ['origin/main', 'origin/master', 'main', 'master', 'develop']) if (names.includes(n) && n !== cur) return n;
      return 'HEAD~1';
    }

    async function run() {
      const b = base.value.trim();
      const hd = head.value.trim();
      if (!b || !hd) return;
      history.replaceState(null, '', `#/compare?base=${encodeURIComponent(b)}&head=${encodeURIComponent(hd)}`);
      left.replaceChildren(spinner());
      clear(right).append(empty('Select a commit or file'));
      try {
        const r = await api('compare', { base: b, head: hd });
        clear(left);
        left.append(h('div', { class: 'p-3 border-b border-base-300' },
          h('div', { class: 'stats stats-horizontal w-full bg-base-200' },
            h('div', { class: 'stat py-2 px-4' }, h('div', { class: 'stat-title text-xs' }, `${hd} ahead`), h('div', { class: 'stat-value text-2xl text-success' }, r.ahead.length)),
            h('div', { class: 'stat py-2 px-4' }, h('div', { class: 'stat-title text-xs' }, `${hd} behind`), h('div', { class: 'stat-value text-2xl text-warning' }, r.behind.length)),
            h('div', { class: 'stat py-2 px-4' }, h('div', { class: 'stat-title text-xs' }, 'Files'), h('div', { class: 'stat-value text-2xl' }, r.files.length))),
          r.mergeBase ? h('div', { class: 'text-xs opacity-60 mt-2' }, 'merge base ', h('code', { class: 'sha' }, r.mergeBase.slice(0, 7))) : h('div', { class: 'text-xs text-warning mt-2' }, 'No common ancestor'),
          state.overview?.status.branch.head === b && r.ahead.length ? h('button', { class: 'btn btn-sm btn-primary mt-2', onclick: () => mergeInto(hd) }, `Merge ${hd} into ${b}…`) : null));
        left.append(section(`Commits in ${hd} not in ${b}`, r.ahead));
        if (r.behind.length) left.append(section(`Commits in ${b} not in ${hd}`, r.behind));
        left.append(sectionTitle(`Files changed (${r.files.length})`));
        if (r.mergeBase) {
          for (const f of r.files) {
            const { dir, name } = splitPath(f.path);
            left.append(h('div', { class: 'lrow', onclick: (e) => { mark(e); showFile(r.mergeBase, hd, f); } },
              statusIcon(f.status), h('span', { class: 'flex-1 min-w-0 truncate' }, name, h('span', { class: 'file-dir' }, ' ', dir)),
              h('span', { class: 'text-xs' }, h('span', { class: 'text-success' }, `+${f.added ?? 0}`), ' ', h('span', { class: 'text-error' }, `−${f.deleted ?? 0}`))));
          }
        }
      } catch (err) {
        left.replaceChildren(errorBox(err.message));
      }
    }

    function mark(e) {
      left.querySelectorAll('.lrow.active').forEach((x) => x.classList.remove('active'));
      e.currentTarget.classList.add('active');
    }

    const sectionTitle = (t) => h('div', { class: 'section-head' }, t);

    function section(title, commits) {
      const wrap = h('div', null, sectionTitle(`${title} (${commits.length})`));
      if (!commits.length) wrap.append(h('div', { class: 'text-xs opacity-60 px-3 py-2' }, 'None'));
      for (const c of commits) {
        wrap.append(h('div', { class: 'lrow', onclick: (e) => { mark(e); renderCommitPanel(right, c.sha, { navigate }); } },
          h('code', { class: 'sha' }, c.short), h('span', { class: 'flex-1 min-w-0 truncate' }, c.subject), h('span', { class: 'text-xs opacity-60 whitespace-nowrap' }, c.author, ' · ', relTime(c.date))));
      }
      return wrap;
    }

    async function showFile(from, to, f) {
      right.replaceChildren(spinner());
      try {
        const r = await api('commitFileDiff', { sha: to, parent: from, path: f.path, oldPath: f.oldPath });
        clear(right).append(h('div', { class: 'pane-toolbar' }, h('b', { class: 'truncate' }, f.path)));
        const d = h('div');
        right.append(d);
        renderDiff(d, r.diff);
      } catch (err) {
        right.replaceChildren(errorBox(err.message));
      }
    }

    if (params.head || params.base) run();
  },
};
