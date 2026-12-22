import { api, act } from '../api.js';
import { state } from '../state.js';
import { h, clear, relTime, fmtDate, contextMenu, formDialog, confirmDialog, toast, spinner, empty, copyText, toggle, badge, checkbox, errorBox } from '../ui.js';
import { checkout, createBranch, deleteBranches, mergeInto, rebaseOnto, interactiveRebase, refNames } from '../actions.js';

export default {
  id: 'branches',
  mount(el, params, { navigate }) {
    let data = null;
    let filter = params.filter || '';
    let showMergedOnly = false;
    const filterInput = h('input', { type: 'search', placeholder: 'Filter branches…', value: filter, class: 'input input-xs w-56', oninput: (e) => { filter = e.target.value.toLowerCase(); render(); } });
    const body = h('div', { class: 'pane-scroll px-4 pb-4' }, spinner());

    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Branches'),
        filterInput,
        toggle('Merged only', false, (v) => { showMergedOnly = v; render(); }, 'Only show branches merged into HEAD'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: () => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' }) }, '⇣ Fetch & prune'),
        h('button', { class: 'btn btn-xs', onclick: cleanupMerged }, 'Clean up merged…'),
        h('button', { class: 'btn btn-xs', onclick: cleanupGone }, 'Clean up gone…'),
        h('button', { class: 'btn btn-xs btn-primary', onclick: () => createBranch() }, '+ New branch')),
      body));

    async function load() {
      try {
        data = await api('branches');
        render();
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    const match = (name) => !filter || name.toLowerCase().includes(filter);

    function render() {
      if (!data) return;
      clear(body);
      const local = data.local.filter((b) => match(b.name) && (!showMergedOnly || b.merged));
      const remote = data.remote.filter((b) => match(b.name) && (!showMergedOnly || b.merged));

      const title = (text, n) => h('h3', { class: 'flex items-center gap-2 mt-4 mb-2 font-semibold' }, text, h('span', { class: 'badge badge-sm badge-ghost' }, n));
      body.append(title('Local branches', local.length));
      if (!local.length) body.append(empty('No local branches match'));
      else body.append(h('div', { class: 'rounded-box border border-base-300 overflow-x-auto' }, h('table', { class: 'table table-sm table-zebra' },
        h('thead', null, h('tr', null, h('th', null, 'Branch'), h('th', null, 'Upstream'), h('th', null, 'Last commit'), h('th', null, 'Updated'), h('th', null, ''))),
        h('tbody', null, local.map(localRow)))));

      const byRemote = {};
      for (const b of remote) (byRemote[b.remote] ||= []).push(b);
      body.append(title('Remote branches', remote.length));
      if (!remote.length) body.append(empty('No remote branches', 'Add a remote and fetch to see remote branches.'));
      for (const [rn, list] of Object.entries(byRemote)) {
        body.append(h('div', { class: 'rounded-box border border-base-300 overflow-hidden mb-3' },
          h('div', { class: 'flex items-center gap-2 px-3 py-1.5 bg-base-200 border-b border-base-300' }, '☁', h('b', null, rn), data.remoteHeads[rn] ? h('span', { class: 'text-xs opacity-60' }, `default: ${data.remoteHeads[rn]}`) : null,
            h('div', { class: 'flex-1' }),
            h('button', { class: 'btn btn-xs', onclick: () => act('fetch', { remote: rn, prune: true }, { success: `Fetched ${rn}`, label: `Fetching ${rn}` }) }, 'Fetch')),
          h('table', { class: 'table table-sm table-zebra' }, h('tbody', null, list.map(remoteRow)))));
      }
    }

    function localRow(b) {
      return h('tr', { class: `hover:bg-base-content/5 ${b.current ? 'bg-primary/10!' : ''}`, oncontextmenu: (e) => contextMenu(e, localMenu(b)), ondblclick: () => !b.current && checkout(b.name) },
        h('td', { class: 'whitespace-nowrap' },
          b.current ? badge('HEAD', 'head', { class: 'mr-1' }) : null,
          h('b', { class: 'cursor-pointer hover:underline', onclick: () => navigate('history', { ref: b.name }) }, b.name),
          b.worktree && !b.current ? badge('⧉ worktree', 'remote', { title: b.worktree, class: 'ml-1' }) : null,
          b.merged && !b.current ? badge('merged', 'neutral', { title: 'Fully merged into HEAD', class: 'ml-1' }) : null),
        h('td', { class: 'whitespace-nowrap' },
          b.upstream
            ? h('span', { class: 'flex items-center gap-1' }, h('span', { class: 'opacity-60' }, b.upstream),
              b.gone ? badge('gone', 'danger', { title: 'Upstream branch was deleted' }) : null,
              b.ahead ? h('span', { class: 'font-semibold text-success' }, `↑${b.ahead}`) : null,
              b.behind ? h('span', { class: 'font-semibold text-warning' }, `↓${b.behind}`) : null,
              !b.gone && !b.ahead && !b.behind ? h('span', { class: 'text-xs opacity-50' }, '✓') : null)
            : h('span', { class: 'text-xs opacity-40' }, '—')),
        h('td', { class: 'max-w-sm truncate', title: b.subject }, h('code', { class: 'sha' }, b.shortSha), ' ', b.subject),
        h('td', { class: 'text-xs opacity-60 whitespace-nowrap', title: fmtDate(b.date) }, relTime(b.date), ' · ', b.author),
        h('td', { class: 'whitespace-nowrap text-right' },
          !b.current ? h('button', { class: 'btn btn-xs', onclick: () => checkout(b.name) }, 'Checkout') : null,
          h('button', { class: 'btn btn-ghost btn-xs', onclick: (e) => contextMenu(e, localMenu(b)) }, '⋯')));
    }

    function remoteRow(b) {
      const tracked = data.local.find((l) => l.upstream === b.name);
      return h('tr', { class: 'hover:bg-base-content/5', oncontextmenu: (e) => contextMenu(e, remoteMenu(b, tracked)), ondblclick: () => checkoutRemote(b, tracked) },
        h('td', { class: 'whitespace-nowrap' }, h('span', { class: 'cursor-pointer hover:underline', onclick: () => navigate('history', { ref: b.name }) }, b.branch),
          tracked ? h('span', { class: 'text-xs opacity-60' }, `  ← ${tracked.name}`) : null,
          b.merged ? badge('merged', 'neutral', { class: 'ml-1' }) : null),
        h('td', { class: 'max-w-sm truncate', title: b.subject }, h('code', { class: 'sha' }, b.shortSha), ' ', b.subject),
        h('td', { class: 'text-xs opacity-60 whitespace-nowrap', title: fmtDate(b.date) }, relTime(b.date), ' · ', b.author),
        h('td', { class: 'whitespace-nowrap text-right' },
          h('button', { class: 'btn btn-xs', onclick: () => checkoutRemote(b, tracked) }, tracked ? 'Switch' : 'Checkout'),
          h('button', { class: 'btn btn-ghost btn-xs', onclick: (e) => contextMenu(e, remoteMenu(b, tracked)) }, '⋯')));
    }

    function checkoutRemote(b, tracked) {
      if (tracked) return checkout(tracked.name);
      return act('checkoutRemote', { remoteBranch: b.name }, { success: `Checked out ${b.branch} tracking ${b.name}` });
    }

    function localMenu(b) {
      const cur = data.head;
      return [
        { header: b.name },
        !b.current ? { label: 'Checkout', onClick: () => checkout(b.name) } : null,
        { label: 'View history', onClick: () => navigate('history', { ref: b.name }) },
        { label: 'New branch from here…', onClick: () => createBranch(b.name) },
        { label: 'New worktree from this branch…', disabled: !!b.worktree, onClick: () => navigate('worktrees', { new: '1', branch: b.name }) },
        '-',
        cur && !b.current ? { label: `Merge ${b.name} into ${cur}…`, onClick: () => mergeInto(b.name) } : null,
        cur && !b.current ? { label: `Rebase ${cur} onto ${b.name}…`, onClick: () => rebaseOnto(b.name) } : null,
        b.current && b.upstream ? { label: `Interactive rebase onto ${b.upstream}…`, onClick: () => interactiveRebase(b.upstream) } : null,
        cur && !b.current ? { label: `Compare with ${cur}`, onClick: () => navigate('compare', { base: cur, head: b.name }) } : null,
        b.upstream ? { label: `Compare with ${b.upstream}`, onClick: () => navigate('compare', { base: b.upstream, head: b.name }) } : null,
        '-',
        { label: b.current ? 'Push' : 'Push this branch', onClick: () => act('push', { branch: b.name }, { success: `Pushed ${b.name}`, label: 'Pushing' }) },
        b.upstream && b.behind && !b.ahead ? { label: `Fast-forward to ${b.upstream}`, onClick: () => act('fastForward', { branch: b.name }, { success: `${b.name} fast-forwarded` }) } : null,
        { label: 'Set upstream…', onClick: () => setUpstream(b) },
        b.upstream ? { label: 'Unset upstream', onClick: () => act('setUpstream', { branch: b.name }, { success: 'Upstream removed' }) } : null,
        '-',
        { label: 'Rename…', onClick: () => rename(b) },
        { label: 'Copy name', onClick: () => copyText(b.name) },
        !b.current ? { label: 'Delete…', danger: true, onClick: () => deleteBranches([b.name], { mergedHint: b.merged }) } : null,
        b.upstream && !b.gone ? { label: `Delete remote branch ${b.upstream}…`, danger: true, onClick: () => deleteRemote(b.upstream) } : null,
      ];
    }

    function remoteMenu(b, tracked) {
      const cur = data.head;
      return [
        { header: b.name },
        { label: tracked ? `Switch to ${tracked.name}` : 'Checkout as local tracking branch', onClick: () => checkoutRemote(b, tracked) },
        { label: 'Checkout as new local branch…', onClick: async () => {
          const v = await formDialog('Checkout remote branch', [{ name: 'name', label: 'Local branch name', value: b.branch }], { confirmLabel: 'Checkout' });
          if (v) act('checkoutRemote', { remoteBranch: b.name, localName: v.name.trim() }, { success: `Checked out ${v.name}` });
        } },
        { label: 'View history', onClick: () => navigate('history', { ref: b.name }) },
        cur ? { label: `Merge into ${cur}…`, onClick: () => mergeInto(b.name) } : null,
        cur ? { label: `Rebase ${cur} onto this…`, onClick: () => rebaseOnto(b.name) } : null,
        cur ? { label: `Compare with ${cur}`, onClick: () => navigate('compare', { base: b.name, head: cur }) } : null,
        { label: 'New worktree from this branch…', onClick: () => navigate('worktrees', { new: '1', branch: b.name }) },
        '-',
        { label: 'Copy name', onClick: () => copyText(b.name) },
        { label: 'Delete from remote…', danger: true, onClick: () => deleteRemote(b.name) },
      ];
    }

    async function deleteRemote(full) {
      const i = full.indexOf('/');
      const remote = full.slice(0, i);
      const branch = full.slice(i + 1);
      if (!(await confirmDialog(`Delete ${branch} on ${remote}?`, `This runs "git push ${remote} --delete ${branch}" and removes the branch for everyone.`, { danger: true, confirmLabel: 'Delete remote branch' }))) return;
      act('deleteRemoteBranch', { remote, branch }, { success: `Deleted ${full}`, label: 'Deleting' });
    }

    async function rename(b) {
      const v = await formDialog(`Rename ${b.name}`, [{ name: 'name', label: 'New name', value: b.name }], { confirmLabel: 'Rename' });
      if (v && v.name.trim() && v.name.trim() !== b.name) act('renameBranch', { oldName: b.name, newName: v.name.trim() }, { success: 'Branch renamed' });
    }

    async function setUpstream(b) {
      const remotes = refNames({ tags: false }).filter((n) => data.remote.some((r) => r.name === n));
      const v = await formDialog(`Set upstream for ${b.name}`, [
        { name: 'upstream', label: 'Upstream branch', value: b.upstream || `origin/${b.name}`, list: remotes },
      ], { confirmLabel: 'Set upstream' });
      if (v) act('setUpstream', { branch: b.name, upstream: v.upstream.trim() }, { success: 'Upstream set' });
    }

    async function cleanupMerged() {
      const candidates = data.local.filter((b) => b.merged && !b.current && !b.worktree && !/^(main|master|develop|dev|trunk)$/.test(b.name));
      if (!candidates.length) return toast('No merged branches to clean up', 'info');
      await pickAndDelete('Delete merged branches', `These local branches are fully merged into ${data.head || 'HEAD'}:`, candidates);
    }

    async function cleanupGone() {
      const candidates = data.local.filter((b) => b.gone && !b.current && !b.worktree);
      if (!candidates.length) return toast('No branches with a deleted upstream. (Fetch with prune first.)', 'info');
      await pickAndDelete('Delete branches whose upstream is gone', 'The remote branches these tracked were deleted:', candidates, true);
    }

    async function pickAndDelete(title, intro, candidates, force = false) {
      const boxes = candidates.map((b) => ({ b, el: checkbox([b.name, h('span', { class: 'text-xs opacity-60' }, ` — ${relTime(b.date)}`)], true) }));
      const forceBox = checkbox('Force delete (-D)', force);
      const ok = await confirmDialog(title, h('div', { class: 'flex flex-col gap-2' },
        h('p', null, intro),
        h('div', { class: 'flex flex-col max-h-56 overflow-auto bg-base-100 rounded-box p-2' }, boxes.map((x) => x.el)),
        forceBox), { danger: true, confirmLabel: 'Delete selected' });
      if (!ok) return;
      const names = boxes.filter((x) => x.el.input.checked).map((x) => x.b.name);
      if (names.length) act('deleteBranch', { names, force: forceBox.input.checked }, { success: `Deleted ${names.length} branch(es)` });
    }

    load();
    return { refresh: load };
  },
};
