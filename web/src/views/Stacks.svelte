<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';
  import { checkout, createBranch } from '../lib/actions.js';
  import { syncStack, setStackParent, removeFromStack, pushBranches, flatten } from '../lib/stacks.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let data = $state.raw(null);
  let error = $state(null);
  let showUntracked = $state(false);

  async function load() {
    try {
      data = await api('stacks');
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  /** Number of branches in the subtree that are missing commits from their parent. */
  const outOfDate = (n) => (n.children || []).reduce((s, c) => s + (c.upToDate === false ? 1 : 0) + outOfDate(c), 0);

  function menu(n, isRoot) {
    return [
      { header: n.name },
      !n.current ? { label: 'Checkout', onClick: () => checkout(n.name) } : null,
      { label: 'Stack a new branch on top…', onClick: () => createBranch(n.name) },
      '-',
      n.children.length || n.parent ? { label: isRoot ? 'Sync stack…' : 'Sync this branch and everything above it…', onClick: () => syncStack(n.name, { includeSelf: !isRoot }) } : null,
      n.children.length ? { label: 'Push the branches above…', onClick: () => pushBranches(flatten(n)) } : null,
      !isRoot ? { label: 'Push this branch (force-with-lease)', onClick: () => act('push', { branch: n.name, force: 'lease' }, { success: `Pushed ${n.name}`, label: 'Pushing' }) } : null,
      '-',
      { label: n.parent ? 'Change parent…' : 'Stack on another branch…', onClick: () => setStackParent(n.name, n.parent) },
      n.parent ? { label: 'Remove from stack…', danger: !!n.children.length, onClick: () => removeFromStack(n) } : null,
      '-',
      n.parent && !n.parentMissing ? { label: `Compare with ${n.parent}`, onClick: () => navigate('compare', { base: n.parent, head: n.name }) } : null,
      { label: 'View history', onClick: () => navigate('history', { ref: n.name }) },
      { label: 'Copy name', onClick: () => copyText(n.name) },
    ];
  }
</script>

{#snippet status(n)}
  {#if n.parentMissing}
    <Badge kind="danger" title="The parent branch no longer exists">parent {n.parent} missing</Badge>
  {:else if n.merged}
    <Badge kind="info" title="All of its commits are in {n.parent}">merged into {n.parent}</Badge>
  {:else if n.upToDate}
    <span class="text-xs text-success" title="Contains the latest {n.parent}">✓ up to date</span>
  {:else}
    <span class="text-xs text-warning font-semibold" title="{n.parent} has commits this branch doesn't have">⚠ {n.behindParent} new in {n.parent}</span>
  {/if}
  {#if n.gone}<Badge kind="danger" title="The remote branch was deleted (often: merged)">remote gone</Badge>{/if}
{/snippet}

{#snippet node(n, depth, isRoot)}
  <div class="flex items-center gap-2 py-1.5 pr-3 border-b border-base-300 hover:bg-base-content/5 {n.current ? 'bg-primary/10' : ''}"
    style:padding-left="{12 + depth * 22}px"
    role="row" tabindex="-1"
    oncontextmenu={(e) => contextMenu(e, menu(n, isRoot))}
    ondblclick={() => !n.current && checkout(n.name)}>
    {#if depth}<span class="opacity-30 font-mono -ml-3">└</span>{/if}
    <span class="w-2 h-2 rounded-full flex-none {isRoot ? 'bg-primary' : n.upToDate === false ? 'bg-warning' : n.parentMissing ? 'bg-error' : 'bg-success'}"></span>
    {#if n.current}<Badge kind="head">HEAD</Badge>{/if}
    <button class="font-semibold hover:underline truncate" onclick={() => navigate('history', { ref: n.name })}>{n.name}</button>
    {#if isRoot}<Badge>{n.parent ? `on ${n.parent}` : 'base'}</Badge>{/if}
    {#if !isRoot}
      <span class="text-xs opacity-60 whitespace-nowrap">{n.own} commit{n.own === 1 ? '' : 's'}</span>
      {@render status(n)}
    {/if}
    {#if n.worktree && !n.current}<Badge kind="remote" title={n.worktree}>⧉ worktree</Badge>{/if}
    <span class="flex-1 min-w-0 truncate text-xs opacity-60" title={n.subject}><code class="sha">{n.short}</code> {n.subject}</span>
    {#if n.upstream}
      <span class="text-xs whitespace-nowrap" title="Upstream {n.upstream}">
        {#if n.ahead}<span class="text-success font-semibold">↑{n.ahead}</span>{/if}
        {#if n.behind}<span class="text-warning font-semibold">↓{n.behind}</span>{/if}
        {#if !n.ahead && !n.behind && !n.gone}<span class="opacity-50">☁ ✓</span>{/if}
      </span>
    {:else if !isRoot}
      <span class="text-xs opacity-40" title="Not pushed yet">not pushed</span>
    {/if}
    <span class="text-xs opacity-50 whitespace-nowrap w-16 text-right" title={fmtDate(n.date)}>{relTime(n.date)}</span>
    <div class="flex gap-1">
      {#if n.parentMissing}
        <button class="btn btn-xs btn-warning btn-soft" onclick={() => setStackParent(n.name)}>Fix parent…</button>
      {:else if n.merged || n.gone}
        <button class="btn btn-xs btn-soft" onclick={() => removeFromStack(n)}>Remove…</button>
      {:else if n.upToDate === false}
        <button class="btn btn-xs btn-warning btn-soft" title="Update this branch and everything above it" onclick={() => syncStack(n.name)}>Sync</button>
      {/if}
      {#if !n.current}<button class="btn btn-xs" onclick={() => checkout(n.name)}>Checkout</button>{/if}
      <button class="btn btn-ghost btn-xs" title="Stack a new branch on top" onclick={() => createBranch(n.name)}>+</button>
      <button class="btn btn-ghost btn-xs" onclick={(e) => contextMenu(e, menu(n, isRoot))}>⋯</button>
    </div>
  </div>
  {#each n.children as c (c.name)}{@render node(c, depth + 1, false)}{/each}
{/snippet}

<div class="pane">
  <div class="pane-toolbar">
    <b>Stacks</b>
    <span class="text-xs opacity-60 max-xl:hidden">Branches built on top of each other. Sync pulls changes from each parent up through the stack.</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={() => createBranch()}>+ New stacked branch</button>
  </div>
  <div class="pane-scroll p-4 flex flex-col gap-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !data}
      <Spinner />
    {:else}
      {#if data.sync}
        <div role="alert" class="alert alert-warning alert-soft">
          <span class="flex-1">A stack sync is paused{data.sync.branch ? ` at ${data.sync.branch}` : ''}: {data.sync.remaining.length} branch(es) left.</span>
          <button class="btn btn-sm btn-primary" onclick={() => act('stackSyncResume', {}, { success: 'Stack synced', label: 'Syncing stack' })}>Resume</button>
          <button class="btn btn-sm" onclick={() => act('stackSyncCancel', {}, { success: 'Stack sync cancelled' })}>Cancel sync</button>
        </div>
      {/if}

      {#each data.stacks as root (root.name)}
        {@const stale = outOfDate(root)}
        {@const all = flatten(root)}
        <div class="card card-border bg-base-200 overflow-hidden">
          <div class="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-base-300">
            <h3 class="font-semibold">Stack on {root.name}</h3>
            <Badge>{all.length} branch{all.length === 1 ? '' : 'es'}</Badge>
            {#if stale}<Badge kind="tag">{stale} need{stale === 1 ? 's' : ''} sync</Badge>{:else}<span class="text-xs text-success">✓ all up to date</span>{/if}
            <div class="flex-1"></div>
            <button class="btn btn-sm" onclick={() => pushBranches(all)}>↑ Push stack</button>
            <button class="btn btn-sm {stale ? 'btn-primary' : ''}" onclick={() => syncStack(root.name, { includeSelf: !!root.parent })}>⟳ Sync stack</button>
          </div>
          <div class="bg-base-100">{@render node(root, 0, true)}</div>
        </div>
      {:else}
        <Empty text="No stacks yet" sub="Create a branch from another local branch (or use “+” here) and gitstuff remembers the parent. Then Sync keeps every branch up to date with the one below it." />
      {/each}

      {#if data.untracked.length}
        <div class="card card-border bg-base-200">
          <div class="card-body p-4 gap-2">
            <button class="flex items-center gap-2 text-left" onclick={() => (showUntracked = !showUntracked)}>
              <span class="caret {showUntracked ? 'rotate-90' : ''}">▸</span>
              <h3 class="font-semibold">Branches not in a stack</h3>
              <Badge>{data.untracked.length}</Badge>
              <span class="text-xs opacity-60">e.g. created on the command line — add them to track their parent</span>
            </button>
            {#if showUntracked}
              <div class="flex flex-col">
                {#each data.untracked as b (b)}
                  <div class="flex items-center gap-2 py-1 border-b border-base-300 last:border-0">
                    <span class="flex-1 truncate">{b}</span>
                    <button class="btn btn-xs" onclick={() => setStackParent(b)}>Add to stack…</button>
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/if}
    {/if}
  </div>
</div>
