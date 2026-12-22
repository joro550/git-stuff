<script>
  import { api, act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { shortPath } from '../lib/format.js';
  import { openRepo, closeRepo, refreshAll } from '../lib/session.js';
  import { quickPull, quickPush, pushWithOptions } from '../lib/actions.js';
  import { branchSwitcher } from '../lib/commands.js';
  import { syncStack } from '../lib/stacks.js';
  import { undoLast } from '../lib/undo.js';
  import { THEMES, currentTheme, applyTheme } from '../lib/theme.js';
  import Badge from './Badge.svelte';
  import NotificationBell from './NotificationBell.svelte';

  const ov = $derived(app.overview);
  const b = $derived(ov.status.branch);
  const branchLabel = $derived(b.detached ? `detached @ ${(b.oid || '').slice(0, 7)}` : b.head);
  const stack = $derived(ov.stack?.current);
  let pullMode = $state(localStorage.getItem('pref:pullMode') || 'default');

  const fetchAll = () => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' });

  async function repoMenu(e) {
    const target = e.currentTarget;
    const evt = { currentTarget: target, clientX: e.clientX, clientY: e.clientY, type: 'click' };
    const [recent, wts] = await Promise.all([
      api('recentRepos', {}, { repo: null }).catch(() => ({ recent: [] })),
      api('worktrees').catch(() => ({ worktrees: [] })),
    ]);
    const others = wts.worktrees.filter((w) => !w.current && !w.prunable);
    contextMenu(evt, [
      { header: ov.top },
      { label: 'Reveal in file explorer', onClick: () => act('reveal', { path: '.' }, { refresh: false }) },
      { label: 'Copy path', onClick: () => copyText(ov.top) },
      { label: '⌂ All repositories (home)', onClick: () => navigate('home') },
      others.length ? '-' : null,
      others.length ? { header: 'Worktrees' } : null,
      ...others.map((w) => ({ label: `⧉ ${w.branch || 'detached'}`, hint: shortPath(w.path, 40), onClick: () => openRepo(w.path) })),
      '-',
      { header: 'Recent' },
      ...recent.recent.filter((r) => r.path !== app.repo && r.exists).slice(0, 8).map((r) => ({ label: r.name, hint: shortPath(r.path, 40), onClick: () => openRepo(r.path) })),
      '-',
      { label: 'Open another repository…', onClick: closeRepo },
    ]);
  }

  function pullMenu(e) {
    contextMenu(e, [
      { header: 'Pull strategy' },
      ...[['default', 'Use git config default'], ['merge', 'Merge'], ['rebase', 'Rebase'], ['ff', 'Fast-forward only']].map(([v, l]) => ({
        label: `${pullMode === v ? '●' : '○'} ${l}`,
        onClick: () => { pullMode = v; localStorage.setItem('pref:pullMode', v); },
      })),
      '-',
      { label: 'Pull with rebase now', onClick: () => quickPull('rebase') },
      { label: 'Pull with merge now', onClick: () => quickPull('merge') },
    ]);
  }

  function pushMenu(e) {
    contextMenu(e, [
      { label: 'Push…', hint: 'options', onClick: pushWithOptions },
      { label: 'Force push (with lease)', danger: true, onClick: () => act('push', { force: 'lease' }, { success: 'Force-pushed', label: 'Pushing' }) },
      { label: 'Push all tags', onClick: () => act('pushTags', {}, { success: 'Tags pushed' }) },
    ]);
  }

  function themeMenu(e) {
    const cur = currentTheme();
    contextMenu(e, [
      { header: 'Theme' },
      ...THEMES.map((t) => ({ label: `${t === cur ? '●' : '○'} ${t[0].toUpperCase()}${t.slice(1)}`, onClick: () => applyTheme(t) })),
    ]);
  }
</script>

{#snippet tbButton(label, value, title, onclick)}
  <button class="btn btn-ghost h-auto py-1 flex-col items-start gap-0 font-normal max-w-72" {title} {onclick}>
    <span class="text-[10px] uppercase tracking-wider opacity-50">{label}</span>
    <span class="font-semibold truncate max-w-64 flex items-center gap-1">{@render value()} ▾</span>
  </button>
{/snippet}

{#snippet repoValue()}{ov.name}{#if ov.isWorktree}<Badge kind="remote" title="Linked worktree">worktree</Badge>{/if}{/snippet}
{#snippet branchValue()}{branchLabel || '—'}{/snippet}

<header class="navbar min-h-12 gap-2 px-3 py-1 bg-base-200 border-b border-base-300">
  {@render tbButton('Repository', repoValue, ov.top, repoMenu)}
  {@render tbButton('Branch', branchValue, 'Switch branch (Ctrl+B)', branchSwitcher)}
  {#if b.upstream}
    <span class="flex items-center gap-1.5 text-xs" title="Upstream: {b.upstream}">
      {#if b.ahead}<span class="font-semibold text-success">↑{b.ahead}</span>{/if}
      {#if b.behind}<span class="font-semibold text-warning">↓{b.behind}</span>{/if}
      {#if !b.ahead && !b.behind}<span class="opacity-60">✓ in sync</span>{/if}
      <span class="opacity-50">{b.upstream}</span>
    </span>
  {:else if b.head}
    <span class="text-xs opacity-50">no upstream</span>
  {/if}
  {#if stack && !stack.missing}
    <div class="join">
      <button class="btn btn-xs join-item {stack.upToDate ? 'btn-ghost' : 'btn-warning btn-soft'}" title="Stacked on {stack.parent}. Open Stacks" onclick={() => navigate('stacks')}>
        ☰ on {stack.parent}{#if !stack.upToDate}&nbsp;· behind{/if}
      </button>
      {#if !stack.upToDate}
        <button class="btn btn-xs btn-warning join-item" title="Pull {stack.parent} into {b.head} and everything stacked on it" onclick={() => syncStack(b.head)}>Sync</button>
      {/if}
    </div>
  {/if}
  <div class="flex-1"></div>
  <button class="btn btn-sm" title="Fetch all remotes and prune" onclick={fetchAll}>⇣ Fetch</button>
  <div class="join">
    <button class="btn btn-sm join-item" title="Pull ({pullMode})" onclick={() => quickPull()}>↓ Pull {#if b.behind}<span class="badge badge-xs badge-warning">{b.behind}</span>{/if}</button>
    <button class="btn btn-sm join-item px-2" onclick={pullMenu}>▾</button>
  </div>
  <div class="join">
    <button class="btn btn-sm join-item" title="Push" onclick={() => quickPush()}>↑ Push {#if b.ahead}<span class="badge badge-xs badge-primary">{b.ahead}</span>{/if}</button>
    <button class="btn btn-sm join-item px-2" onclick={pushMenu}>▾</button>
  </div>
  <button class="btn btn-sm" title="Stash changes" onclick={() => navigate('stashes', { new: '1' })}>⊟ Stash</button>
  <button class="btn btn-ghost btn-sm btn-square" disabled={!ov.undo?.count}
    title={ov.undo?.count ? `Undo: ${ov.undo.label} (Ctrl+Z)` : 'Nothing to undo'} onclick={() => undoLast()}>↶</button>
  <button class="btn btn-ghost btn-sm btn-square" title="Refresh (R)" onclick={() => refreshAll()}>⟳</button>
  <NotificationBell />
  <button class="btn btn-ghost btn-sm btn-square" title="Theme" onclick={themeMenu}>◐</button>
</header>
