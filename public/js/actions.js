import { api, act } from './api.js';
import { state, emit } from './state.js';
import { h, modal, formDialog, confirmDialog, toast, esc, checkbox } from './ui.js';

export async function loadRefs() {
  try {
    state.refs = (await api('refs')).refs;
  } catch {
    state.refs = [];
  }
  return state.refs;
}

export function refNames({ remotes = true, tags = true } = {}) {
  return state.refs.filter((r) => (remotes || r.type !== 'remote') && (tags || r.type !== 'tag')).map((r) => r.name);
}

export const localBranchNames = () => state.refs.filter((r) => r.type === 'branch').map((r) => r.name);
export const currentBranch = () => state.overview?.status?.branch?.head || null;

/** Checkout with friendly handling of a dirty working tree. */
export async function checkout(ref, { detach = false } = {}) {
  try {
    await api('checkout', { ref, detach });
    toast(`Switched to ${ref}`, 'success');
    return true;
  } catch (err) {
    if (/overwritten|commit your changes or stash/i.test(err.message)) {
      const choice = await modal({
        title: 'Uncommitted changes',
        body: h('div', null,
          h('p', null, `Your local changes would be overwritten by switching to `, h('b', null, ref), '.'),
          h('pre', { class: 'mt-2 bg-base-200 rounded-box p-3 whitespace-pre-wrap max-h-60 overflow-auto' }, err.message)),
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Discard changes & switch', value: 'discard', danger: true },
          { label: 'Stash & switch', value: 'stash', primary: true },
        ],
      });
      if (choice === 'stash') {
        if (!(await act('stashSave', { message: `Auto-stash before switching to ${ref}`, untracked: true }, { refresh: false }))) return false;
        return act('checkout', { ref, detach }, { success: `Switched to ${ref} (changes stashed)` });
      }
      if (choice === 'discard') return act('checkout', { ref, detach, discardChanges: true }, { success: `Switched to ${ref}` });
      return false;
    }
    toast(err.message, 'error');
    return false;
  } finally {
    emit('changed');
  }
}

export async function createBranch(start = '', { checkout: co = true } = {}) {
  const v = await formDialog('Create branch', [
    { name: 'name', label: 'Branch name', placeholder: 'feature/my-change' },
    { name: 'start', label: 'Start point', value: start || currentBranch() || 'HEAD', list: refNames() },
    { name: 'checkout', label: 'Switch to the new branch', type: 'checkbox', value: co },
  ], { confirmLabel: 'Create', validate: (x) => (!x.name.trim() ? 'Branch name is required' : /\s/.test(x.name.trim()) ? 'Branch names cannot contain spaces' : null) });
  if (!v) return;
  return act('createBranch', { name: v.name.trim(), start: v.start.trim(), checkout: v.checkout }, { success: `Created branch ${v.name}` });
}

export async function createTag(ref = 'HEAD') {
  const v = await formDialog('Create tag', [
    { name: 'name', label: 'Tag name', placeholder: 'v1.0.0' },
    { name: 'ref', label: 'Target', value: ref, list: refNames() },
    { name: 'message', label: 'Message (creates an annotated tag)', type: 'textarea', rows: 3 },
    { name: 'push', label: 'Push tag to remote', type: 'checkbox' },
  ], { confirmLabel: 'Create tag', validate: (x) => (!x.name.trim() ? 'Tag name is required' : null) });
  if (!v) return;
  return act('createTag', { name: v.name.trim(), ref: v.ref.trim(), message: v.message.trim(), push: v.push }, { success: `Created tag ${v.name}` });
}

export async function resetTo(ref) {
  const branch = currentBranch() || 'HEAD';
  const v = await formDialog(`Reset ${branch} to ${ref.slice(0, 12)}`, [
    {
      name: 'mode', label: 'Mode', type: 'radio', value: 'mixed', options: [
        { value: 'soft', label: 'Soft', hint: 'keep all changes staged' },
        { value: 'mixed', label: 'Mixed', hint: 'keep changes in working tree, unstaged' },
        { value: 'keep', label: 'Keep', hint: 'reset but keep local uncommitted changes (fails if conflicting)' },
        { value: 'hard', label: 'Hard', hint: 'DISCARD all changes — cannot be undone (except via reflog)' },
      ],
    },
  ], { confirmLabel: 'Reset', danger: true });
  if (!v) return;
  return act('reset', { ref, mode: v.mode }, { success: `Reset ${branch} (${v.mode})` });
}

export async function mergeInto(ref) {
  const target = currentBranch() || 'HEAD';
  const v = await formDialog(`Merge ${ref} into ${target}`, [
    {
      name: 'strategy', label: 'Strategy', type: 'radio', value: 'default', options: [
        { value: 'default', label: 'Default', hint: 'fast-forward when possible' },
        { value: 'noff', label: 'Always create a merge commit (--no-ff)' },
        { value: 'ffonly', label: 'Fast-forward only' },
        { value: 'squash', label: 'Squash', hint: 'stage the combined changes without committing' },
      ],
    },
    { name: 'message', label: 'Merge commit message (optional)', type: 'textarea', rows: 2 },
  ], { confirmLabel: 'Merge' });
  if (!v) return;
  return act('merge', {
    ref,
    noFf: v.strategy === 'noff',
    ffOnly: v.strategy === 'ffonly',
    squash: v.strategy === 'squash',
    message: v.message.trim() || undefined,
  }, { success: v.strategy === 'squash' ? 'Squashed changes staged — review & commit' : `Merged ${ref} into ${target}` });
}

export async function rebaseOnto(onto) {
  const branch = currentBranch() || 'HEAD';
  const v = await formDialog(`Rebase ${branch} onto ${onto}`, [
    { name: 'autostash', label: 'Auto-stash local changes', type: 'checkbox', value: true },
    { name: 'interactive', label: 'Interactive (choose pick / squash / reword / drop / reorder)', type: 'checkbox' },
  ], { confirmLabel: 'Rebase', intro: `Replays the commits of ${branch} that are not in ${onto} on top of ${onto}.` });
  if (!v) return;
  if (v.interactive) return interactiveRebase(onto, { autostash: v.autostash });
  return act('rebase', { onto, autostash: v.autostash }, { success: `Rebased ${branch} onto ${onto}` });
}

const ACTIONS = [
  ['pick', 'Pick'],
  ['reword', 'Reword'],
  ['edit', 'Edit (stop)'],
  ['squash', 'Squash'],
  ['fixup', 'Fixup'],
  ['drop', 'Drop'],
];

/** Visual editor for `git rebase -i`. */
export async function interactiveRebase(base, { autostash = true } = {}) {
  let commits;
  try {
    commits = await api('rebaseTodo', { base });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  if (!commits.length) {
    toast(`No commits between ${base} and HEAD`, 'warn');
    return;
  }
  const items = commits.map((c) => ({ ...c, action: 'pick', message: c.subject }));
  const list = h('div', { class: 'flex flex-col gap-1 max-h-[50vh] overflow-auto mb-3' });
  let dragIdx = null;

  const render = () => {
    list.innerHTML = '';
    items.forEach((it, idx) => {
      const sel = h('select', { class: 'select select-xs w-28', onchange: () => { it.action = sel.value; render(); } },
        ACTIONS.map(([v, l]) => h('option', { value: v, selected: it.action === v }, l)));
      const msg = it.action === 'reword'
        ? h('input', { class: 'input input-xs flex-1', value: it.message, oninput: (e) => (it.message = e.target.value) })
        : h('span', { class: `flex-1 truncate ${it.action === 'drop' ? 'line-through opacity-60' : ''}` }, it.subject);
      const row = h('div', {
        class: `rebase-row act-${it.action}`,
        draggable: true,
        ondragstart: () => { dragIdx = idx; row.classList.add('dragging'); },
        ondragend: () => row.classList.remove('dragging'),
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => {
          e.preventDefault();
          if (dragIdx == null || dragIdx === idx) return;
          const [moved] = items.splice(dragIdx, 1);
          items.splice(idx, 0, moved);
          dragIdx = null;
          render();
        },
      },
      h('span', { class: 'cursor-grab opacity-40', title: 'Drag to reorder' }, '⋮⋮'),
      sel,
      h('code', { class: 'sha' }, it.short),
      msg,
      h('span', { class: 'text-xs opacity-60 whitespace-nowrap' }, it.author),
      h('button', { class: 'btn btn-ghost btn-xs', title: 'Move up', disabled: idx === 0, onclick: () => { [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]]; render(); } }, '↑'),
      h('button', { class: 'btn btn-ghost btn-xs', title: 'Move down', disabled: idx === items.length - 1, onclick: () => { [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]]; render(); } }, '↓'));
      list.append(row);
    });
  };
  render();

  const autostashLabel = checkbox('Auto-stash local changes', autostash);
  const autostashBox = autostashLabel.input;
  const ok = await modal({
    title: `Interactive rebase onto ${base.length > 20 ? base.slice(0, 12) : base}`,
    wide: true,
    body: h('div', null,
      h('p', { class: 'text-xs opacity-60 mb-2' }, 'Oldest commit at the top. Squash/fixup meld a commit into the one above it. Drag rows to reorder.'),
      list,
      autostashLabel),
    actions: [
      { label: 'Cancel', value: false },
      {
        label: 'Start rebase',
        primary: true,
        onClick: () => {
          const first = items.find((i) => i.action !== 'drop');
          if (first && (first.action === 'squash' || first.action === 'fixup')) {
            toast('The first commit cannot be squashed/fixup — there is nothing above it.', 'error');
            return false;
          }
          return true;
        },
      },
    ],
  });
  if (!ok) return;
  return act('rebaseInteractive', {
    base,
    autostash: autostashBox.checked,
    todo: items.map((i) => ({ action: i.action, sha: i.sha, message: i.action === 'reword' ? i.message : undefined })),
  }, { success: 'Rebase complete' });
}

export async function pushWithOptions() {
  const ov = state.overview;
  const branch = currentBranch();
  if (!branch) return toast('HEAD is detached — check out a branch to push.', 'warn');
  const remotes = ov?.remotes || [];
  if (!remotes.length) return toast('No remotes configured. Add one under Remotes.', 'warn');
  const up = ov.status.branch.upstream;
  const v = await formDialog(`Push ${branch}`, [
    { name: 'remote', label: 'Remote', type: 'select', options: remotes, value: up ? up.split('/')[0] : remotes.includes('origin') ? 'origin' : remotes[0] },
    { name: 'remoteBranch', label: 'Remote branch', value: up ? up.slice(up.indexOf('/') + 1) : branch },
    {
      name: 'force', label: 'Force', type: 'radio', value: '', options: [
        { value: '', label: 'Normal push' },
        { value: 'lease', label: 'Force with lease', hint: 'safe force: fails if remote has commits you have not seen' },
        { value: 'force', label: 'Force', hint: 'overwrite remote unconditionally' },
      ],
    },
    { name: 'setUpstream', label: 'Set as upstream', type: 'checkbox', value: !up },
    { name: 'tags', label: 'Push annotated tags reachable from the branch (--follow-tags)', type: 'checkbox' },
    { name: 'noVerify', label: 'Skip pre-push hooks (--no-verify)', type: 'checkbox' },
  ], { confirmLabel: 'Push' });
  if (!v) return;
  return act('push', { ...v, branch, force: v.force || undefined }, { success: 'Pushed', label: 'Pushing' });
}

export async function quickPush() {
  const ov = state.overview;
  if (!ov?.status.branch.head) return toast('HEAD is detached — check out a branch to push.', 'warn');
  if (ov.status.branch.behind > 0 && ov.status.branch.upstream) {
    const choice = await modal({
      title: 'Branch is behind its upstream',
      body: h('p', null, `${ov.status.branch.head} is ${ov.status.branch.behind} commit(s) behind ${ov.status.branch.upstream}. A normal push will be rejected.`),
      actions: [
        { label: 'Cancel', value: null },
        { label: 'Force push (with lease)', value: 'lease', danger: true },
        { label: 'Pull first', value: 'pull', primary: true },
      ],
    });
    if (choice === 'pull') return quickPull();
    if (choice !== 'lease') return;
    return act('push', { force: 'lease' }, { success: 'Force-pushed (with lease)', label: 'Pushing' });
  }
  return act('push', {}, { success: 'Pushed', label: 'Pushing' });
}

export async function quickPull(mode) {
  const m = mode || localStorage.getItem('pref:pullMode') || 'default';
  const params = { autostash: true };
  if (m === 'rebase') params.rebase = true;
  else if (m === 'merge') params.rebase = false;
  else if (m === 'ff') params.ffOnly = true;
  return act('pull', params, { success: 'Pulled', label: 'Pulling' });
}

export async function deleteBranches(names, { mergedHint = false } = {}) {
  const r = await confirmDialog(
    names.length === 1 ? `Delete branch ${names[0]}?` : `Delete ${names.length} branches?`,
    h('div', null,
      names.length > 1 ? h('ul', { class: 'list-disc pl-5 my-1 max-h-48 overflow-auto' }, names.map((n) => h('li', null, n))) : null,
      mergedHint ? null : h('p', { class: 'text-xs opacity-60' }, 'Unmerged branches require force delete.')),
    { danger: true, confirmLabel: 'Delete', checkboxes: [{ name: 'force', label: 'Force delete even if not merged (-D)' }] },
  );
  if (!r) return;
  return act('deleteBranch', { names, force: r.force }, { success: `Deleted ${names.length === 1 ? names[0] : names.length + ' branches'}` });
}

export function htmlCommitTitle(c) {
  return `<code class="sha">${esc(c.short || c.sha.slice(0, 7))}</code> ${esc(c.subject)}`;
}
