// Git action flows shared by several views (dialogs + RPC calls).
import { api, act } from './api.js';
import { app, emit } from './state.svelte.js';
import { modal, formDialog, confirmDialog, toast, copyText } from './ui.svelte.js';
import RebaseEditor from '../components/RebaseEditor.svelte';
import FolderBrowser from '../components/FolderBrowser.svelte';
import ConflictPreview from '../components/ConflictPreview.svelte';

export function refNames({ remotes = true, tags = true } = {}) {
  return app.refs.filter((r) => (remotes || r.type !== 'remote') && (tags || r.type !== 'tag')).map((r) => r.name);
}

export const localBranchNames = () => app.refs.filter((r) => r.type === 'branch').map((r) => r.name);
export const currentBranch = () => app.overview?.status?.branch?.head || null;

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
        message: `Your local changes would be overwritten by switching to ${ref}.`,
        details: err.message,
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
    { name: 'stack', label: 'Stack it on the start point', type: 'checkbox', value: true, hint: 'When the start point is a local branch, remember it as the parent so Sync can pull its changes up into this branch.' },
  ], { confirmLabel: 'Create', validate: (x) => (!x.name.trim() ? 'Branch name is required' : /\s/.test(x.name.trim()) ? 'Branch names cannot contain spaces' : null) });
  if (!v) return;
  return act('createBranch', { name: v.name.trim(), start: v.start.trim(), checkout: v.checkout, stack: v.stack }, { success: `Created branch ${v.name}` });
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
  ], { confirmLabel: 'Merge', below: { component: ConflictPreview, props: { method: 'predictMerge', params: { ref }, what: 'The merge' } } });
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
  ], {
    confirmLabel: 'Rebase',
    intro: `Replays the commits of ${branch} that are not in ${onto} on top of ${onto}.`,
    below: { component: ConflictPreview, props: { method: 'predictRebase', params: { onto }, what: 'The rebase' } },
  });
  if (!v) return;
  if (v.interactive) return interactiveRebase(onto, { autostash: v.autostash });
  return act('rebase', { onto, autostash: v.autostash }, { success: `Rebased ${branch} onto ${onto}` });
}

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
  const r = await modal({
    title: `Interactive rebase onto ${base.length > 20 ? base.slice(0, 12) : base}`,
    wide: true,
    component: RebaseEditor,
    props: { commits, autostash },
  });
  if (!r) return;
  return act('rebaseInteractive', {
    base,
    autostash: r.autostash,
    todo: r.items.map((i) => ({ action: i.action, sha: i.sha, message: i.action === 'reword' ? i.message : undefined })),
  }, { success: 'Rebase complete' });
}

export async function pushWithOptions() {
  const ov = app.overview;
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
  const b = app.overview?.status.branch;
  if (!b?.head) return toast('HEAD is detached — check out a branch to push.', 'warn');
  if (b.behind > 0 && b.upstream) {
    const choice = await modal({
      title: 'Branch is behind its upstream',
      message: `${b.head} is ${b.behind} commit(s) behind ${b.upstream}. A normal push will be rejected.`,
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
    mergedHint ? '' : 'Unmerged branches require force delete.',
    { danger: true, confirmLabel: 'Delete', list: names.length > 1 ? names : undefined, checkboxes: [{ name: 'force', label: 'Force delete even if not merged (-D)' }] },
  );
  if (!r) return;
  return act('deleteBranch', { names, force: r.force }, { success: `Deleted ${names.length === 1 ? names[0] : names.length + ' branches'}` });
}

export async function undoLastCommit() {
  const ok = await confirmDialog('Undo last commit?', `"${app.overview?.headSubject}" will be removed from the branch; its changes stay staged.`, { confirmLabel: 'Undo commit' });
  if (ok) act('undoLastCommit', {}, { success: 'Commit undone' });
}

/** Folder picker; resolves with a path or null. */
export async function browseFolder(start, { title = 'Choose a folder', selectLabel = 'Open this folder' } = {}) {
  return (await modal({ title, wide: true, component: FolderBrowser, props: { start, selectLabel } })) || null;
}

/** Context menu entries for a commit, shared by history-like views. */
export function commitMenuItems(c, navigate) {
  const sha = c.sha;
  const short = sha.slice(0, 7);
  const merge = (c.parents || []).length > 1;
  return [
    { header: `${short} ${c.subject ? '— ' + c.subject.slice(0, 50) : ''}` },
    { label: 'Checkout (detached HEAD)', onClick: () => checkout(sha, { detach: true }) },
    { label: 'Create branch here…', onClick: () => createBranch(sha) },
    { label: 'Create tag here…', onClick: () => createTag(sha) },
    '-',
    { label: 'Cherry-pick onto current branch', onClick: () => act('cherryPick', { shas: [sha], mainline: merge ? 1 : undefined }, { success: `Cherry-picked ${short}` }) },
    { label: 'Revert this commit', onClick: async () => { if (await confirmDialog(`Revert ${short}?`, 'Creates a new commit that undoes these changes.', { confirmLabel: 'Revert' })) act('revert', { shas: [sha], mainline: merge ? 1 : undefined }, { success: `Reverted ${short}` }); } },
    { label: 'Merge into current branch…', onClick: () => mergeInto(sha) },
    { label: 'Reset current branch to here…', danger: true, onClick: () => resetTo(sha) },
    { label: 'Interactive rebase from here…', hint: 'commits after this one', onClick: () => interactiveRebase(sha) },
    '-',
    { label: 'Bisect: this commit is good…', hint: 'bug not present yet', onClick: () => navigate('bisect', { good: sha }) },
    { label: 'Bisect: this commit is bad…', hint: 'has the bug', onClick: () => navigate('bisect', { bad: sha }) },
    '-',
    { label: 'Browse files at this commit', onClick: () => navigate('files', { rev: sha }) },
    { label: 'Compare with HEAD', onClick: () => navigate('compare', { base: sha, head: 'HEAD' }) },
    { label: 'Copy SHA', onClick: () => copyText(sha) },
    { label: 'Copy short SHA', onClick: () => copyText(short) },
    { label: 'Copy subject', onClick: () => copyText(c.subject || '') },
  ];
}
