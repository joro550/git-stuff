// Branch switcher (Ctrl+B) and command palette (Ctrl+K).
import { act } from './api.js';
import { app } from './state.svelte.js';
import { modal, ui } from './ui.svelte.js';
import { navigate } from './router.svelte.js';
import { NAV_FLAT } from './nav.js';
import { loadRefs, closeRepo } from './session.js';
import { checkout, createBranch, createTag, quickPull, quickPush, pushWithOptions, currentBranch } from './actions.js';
import { syncStack } from './stacks.js';
import Picker from '../components/Picker.svelte';

const pickerOpen = () => ui.dialogs.some((d) => d.component === Picker);

export async function branchSwitcher() {
  if (!app.repo || pickerOpen()) return;
  await loadRefs();
  const head = app.overview?.status.branch.head;
  const items = app.refs.filter((r) => r.type !== 'tag').map((r) => ({
    label: r.name,
    badge: r.type === 'remote' ? ['remote', 'remote'] : r.name === head ? ['current', 'head'] : ['local', 'branch'],
    run: () => (r.type === 'remote' ? act('checkoutRemote', { remoteBranch: r.name }, { success: `Checked out ${r.name}` }) : checkout(r.name)),
  }));
  modal({
    title: 'Switch branch',
    component: Picker,
    props: {
      items,
      placeholder: 'Filter branches… (Enter to switch, Ctrl+Enter to create)',
      filter: (q) => items.filter((it) => it.label.toLowerCase().includes(q.toLowerCase())),
      emptyText: (q) => `No match — press Enter to create a branch named "${q}"`,
      onEmptyEnter: (name) => act('createBranch', { name, checkout: true }, { success: `Created ${name}` }),
      extra: { label: 'New branch…', run: () => createBranch() },
    },
  });
}

function fuzzy(q, s) {
  q = q.toLowerCase();
  s = s.toLowerCase();
  if (s.includes(q)) return 2;
  let i = 0;
  for (const c of s) if (c === q[i]) i++;
  return i === q.length ? 1 : 0;
}

function paletteItems() {
  const items = NAV_FLAT.map(([id, label, , title]) => ({ label: `Go to ${label}`, hint: title, run: () => navigate(id) }));
  const cmds = [
    ['Fetch all', () => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' })],
    ['Pull', () => quickPull()],
    ['Pull (rebase)', () => quickPull('rebase')],
    ['Push', () => quickPush()],
    ['Push…', pushWithOptions],
    ['Force push (with lease)', () => act('push', { force: 'lease' }, { success: 'Force-pushed' })],
    ['Switch branch…', branchSwitcher],
    ['New branch…', () => createBranch()],
    ['Stack a new branch on the current one…', () => createBranch(currentBranch() || '')],
    ['Sync stack (pull parent changes up the stack)…', () => currentBranch() && syncStack(currentBranch(), { includeSelf: !!app.overview?.stack?.current })],
    ['New tag at HEAD…', () => createTag('HEAD')],
    ['Stash all changes', () => act('stashSave', { untracked: true }, { success: 'Stashed' })],
    ['Pop latest stash', () => act('stashApply', { ref: 'stash@{0}', pop: true }, { success: 'Stash popped' })],
    ['Stage all', () => act('stageAll', {}, { success: 'Staged all' })],
    ['Unstage all', () => act('unstageAll', {}, { success: 'Unstaged all' })],
    ['Undo last commit (keep changes)', () => act('undoLastCommit', {}, { success: 'Last commit undone; changes are staged' })],
    ['Add worktree…', () => navigate('worktrees', { new: '1' })],
    ['Reveal repository in file explorer', () => act('reveal', { path: '.' }, { refresh: false })],
    ['Open another repository…', closeRepo],
  ];
  for (const [label, run] of cmds) items.push({ label, run });
  for (const r of app.refs.filter((x) => x.type === 'branch')) {
    items.push({ label: `Checkout ${r.name}`, hint: 'branch', run: () => checkout(r.name) });
    items.push({ label: `History of ${r.name}`, hint: 'branch', run: () => navigate('history', { ref: r.name }) });
  }
  return items;
}

export function openPalette() {
  if (!app.repo || pickerOpen()) return;
  const all = paletteItems();
  modal({
    title: 'Command palette',
    component: Picker,
    props: {
      items: all,
      placeholder: 'Type a command, view or branch…',
      filter: (q) => (q ? all.map((it) => ({ it, s: fuzzy(q, it.label) })).filter((x) => x.s).sort((a, b) => b.s - a.s).map((x) => x.it) : all),
    },
  });
}
