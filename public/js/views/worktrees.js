import { api, act } from '../api.js';
import { state } from '../state.js';
import { h, clear, relTime, contextMenu, formDialog, confirmDialog, spinner, empty, copyText, badge, errorBox } from '../ui.js';
import { refNames, localBranchNames } from '../actions.js';

export default {
  id: 'worktrees',
  mount(el, params, { navigate, openRepo }) {
    const body = h('div', { class: 'pane-scroll p-4' }, spinner());
    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Worktrees'),
        h('span', { class: 'text-xs opacity-60' }, 'Check out several branches at once in separate folders.'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: () => act('pruneWorktrees', {}, { success: 'Pruned stale worktrees', showOutput: false }) }, 'Prune stale'),
        h('button', { class: 'btn btn-xs btn-primary', onclick: () => addWorktree() }, '+ Add worktree')),
      body));

    async function load() {
      try {
        const { worktrees } = await api('worktrees');
        render(worktrees);
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    function render(list) {
      clear(body);
      if (!list.length) return body.append(empty('No worktrees'));
      body.append(h('div', { class: 'grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] gap-3' }, list.map((w, i) => h('div', { class: `card card-border bg-base-200 ${w.current ? 'border-primary' : ''} ${w.prunable ? 'opacity-60' : ''}` }, h('div', { class: 'card-body p-4 gap-2' },
        h('div', { class: 'flex items-start gap-3' },
          h('span', { class: 'text-xl text-primary' }, i === 0 ? '◆' : '⧉'),
          h('div', { class: 'flex-1 min-w-0' },
            h('div', { class: 'flex flex-wrap items-center gap-1' },
              h('b', null, w.branch || (w.detached ? `detached @ ${w.head?.slice(0, 7)}` : w.bare ? '(bare)' : '?')),
              i === 0 ? badge('main') : null,
              w.current ? badge('open here', 'head') : null,
              w.locked ? badge('🔒 locked', 'tag', { title: w.locked }) : null,
              w.prunable ? badge('stale', 'danger', { title: w.prunable }) : null),
            h('div', { class: 'text-xs opacity-60 truncate cursor-pointer hover:underline', title: 'Copy path', onclick: () => copyText(w.path) }, w.path)),
          h('div', { class: 'text-right text-xs' },
            w.changes != null ? h('div', { class: w.changes ? 'text-warning' : 'opacity-60' }, w.changes ? `${w.changes} changed file(s)` : 'clean') : null,
            w.date ? h('div', { class: 'opacity-60' }, relTime(w.date)) : null)),
        w.subject ? h('div', { class: 'text-xs truncate' }, h('code', { class: 'sha' }, w.head?.slice(0, 7)), ' ', w.subject) : null,
        h('div', { class: 'card-actions' },
          !w.current && !w.prunable ? h('button', { class: 'btn btn-sm btn-primary', onclick: () => openRepo(w.path) }, 'Open in gitstuff') : null,
          !w.prunable ? h('button', { class: 'btn btn-sm', onclick: () => act('reveal', { path: w.path }, { refresh: false }) }, 'Reveal folder') : null,
          w.branch ? h('button', { class: 'btn btn-sm', onclick: () => navigate('history', { ref: w.branch }) }, 'History') : null,
          h('button', { class: 'btn btn-sm', onclick: (e) => contextMenu(e, menu(w, i)) }, 'More ▾')))))));
    }

    function menu(w, i) {
      return [
        { header: w.path },
        { label: 'Copy path', onClick: () => copyText(w.path) },
        i > 0 ? { label: w.locked ? 'Unlock' : 'Lock…', onClick: () => lock(w) } : null,
        i > 0 && !w.prunable ? { label: 'Move…', onClick: () => move(w) } : null,
        i > 0 ? '-' : null,
        i > 0 && !w.current ? { label: 'Remove worktree…', danger: true, onClick: () => remove(w) } : null,
        i > 0 && w.current ? { label: 'Cannot remove the open worktree', disabled: true } : null,
      ];
    }

    async function lock(w) {
      if (w.locked) return act('lockWorktree', { path: w.path, unlock: true }, { success: 'Unlocked' });
      const v = await formDialog('Lock worktree', [{ name: 'reason', label: 'Reason (optional)' }], { confirmLabel: 'Lock' });
      if (v) act('lockWorktree', { path: w.path, reason: v.reason }, { success: 'Locked' });
    }

    async function move(w) {
      const v = await formDialog('Move worktree', [{ name: 'newPath', label: 'New path', value: w.path }], { confirmLabel: 'Move' });
      if (v && v.newPath.trim() !== w.path) act('moveWorktree', { path: w.path, newPath: v.newPath.trim() }, { success: 'Worktree moved' });
    }

    async function remove(w) {
      const r = await confirmDialog(`Remove worktree ${w.branch || w.path}?`,
        `The folder ${w.path} will be deleted. The branch itself is kept.${w.changes ? `\n\nIt has ${w.changes} uncommitted change(s)!` : ''}`,
        { danger: true, confirmLabel: 'Remove', checkboxes: [{ name: 'force', label: 'Force (discard uncommitted changes / remove locked)', checked: false }] });
      if (r) act('removeWorktree', { path: w.path, force: r.force }, { success: 'Worktree removed' });
    }

    async function addWorktree(preBranch = params.branch) {
      const top = state.overview.top;
      const base = top.replace(/[\\/][^\\/]+$/, '');
      const sep = top.includes('\\') ? '\\' : '/';
      const suggest = (b) => `${base}${sep}${state.overview.name}-${(b || 'wt').replace(/[\\/]/g, '-')}`;
      const isRemote = preBranch && !localBranchNames().includes(preBranch) && refNames().includes(preBranch);
      const v = await formDialog('Add worktree', [
        {
          name: 'mode', label: 'Branch', type: 'radio', value: preBranch && !isRemote ? 'existing' : 'new', options: [
            { value: 'new', label: 'Create a new branch' },
            { value: 'existing', label: 'Use an existing local branch' },
            { value: 'detach', label: 'Detached HEAD at a commit' },
          ],
        },
        { name: 'newBranch', label: 'New branch name', value: isRemote ? preBranch.slice(preBranch.indexOf('/') + 1) : '', placeholder: 'feature/x' },
        { name: 'ref', label: 'Existing branch / start point', value: preBranch || state.overview.status.branch.head || 'HEAD', list: refNames() },
        { name: 'path', label: 'Folder', value: suggest(preBranch), hint: 'Created if it does not exist' },
        { name: 'open', label: 'Open the new worktree in gitstuff', type: 'checkbox', value: false },
      ], {
        confirmLabel: 'Add worktree',
        intro: 'For a new branch, "start point" is where the branch begins.',
        validate: (x) => (!x.path.trim() ? 'Folder is required' : x.mode === 'new' && !x.newBranch.trim() ? 'New branch name is required' : null),
      });
      if (!v) return;
      const r = await act('addWorktree', {
        path: v.path.trim(),
        newBranch: v.mode === 'new' ? v.newBranch.trim() : undefined,
        ref: v.ref.trim() || undefined,
        detach: v.mode === 'detach',
      }, { success: 'Worktree added' });
      if (r && v.open) openRepo(r.path);
    }

    load();
    if (params.new) setTimeout(() => addWorktree(), 0);
    return { refresh: load };
  },
};
