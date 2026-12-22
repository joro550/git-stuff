<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh, prefs } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';
  import { checkout, createBranch } from '../lib/actions.js';
  import { syncStack, setStackParent, removeFromStack, pushBranches, flatten, submitStack, landBranch, forgeLabel } from '../lib/stacks.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let data = $state.raw(null);
  let error = $state(null);
  let showUntracked = $state(false);
  let forge = $state.raw(null);
  let prs = $state.raw({});
  let predicted = $state.raw({});

  async function load() {
    try {
      data = await api('stacks');
      error = null;
    } catch (err) {
      error = err.message;
    }
    loadPRs();
    loadPredictions();
  }

  // Conflict preview for every branch that needs a sync (runs git merge-tree; no files are touched).
  let predictReq = 0;
  async function loadPredictions() {
    const my = ++predictReq;
    if (!data?.stacks.some((s) => outOfDate(s))) {
      predicted = {};
      return;
    }
    try {
      const r = await api('stackPredictAll', { strategy: prefs('stackStrategy', 'rebase') });
      if (my === predictReq) predicted = r.branches || {};
    } catch {
      if (my === predictReq) predicted = {};
    }
  }

  // Pull request status comes from the network, so it loads separately and never blocks the tree.
  let prReq = 0;
  async function loadPRs() {
    const my = ++prReq;
    try {
      const r = await api('stackPRs');
      if (my !== prReq) return;
      forge = r.forge;
      prs = r.prs;
    } catch (err) {
      if (my === prReq) forge = { error: err.message };
    }
  }

  const PR_STATE = { open: 'branch', draft: 'neutral', merged: 'remote', closed: 'danger' };
  const CHECKS = { success: ['✓', 'text-success', 'Checks passed'], failure: ['✗', 'text-error', 'Checks failing'], pending: ['●', 'text-warning', 'Checks running'] };
  const mergedIn = (n) => (n.children || []).flatMap((c) => [...(prs[c.name]?.state === 'merged' ? [c] : []), ...mergedIn(c)]);

  async function landAll(root) {
    for (const n of mergedIn(root)) {
      const r = await landBranch(n, forge, prs[n.name]);
      if (!r || r.stopped) return;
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
      prs[n.name] && ['open', 'draft'].includes(prs[n.name].state) ? { label: `Review comments on ${prs[n.name].ref}`, onClick: () => navigate('review', { number: prs[n.name].number }) } : null,
      !isRoot && forge?.hasToken && !forge.error && !(prs[n.name] && ['open', 'draft'].includes(prs[n.name].state))
        ? { label: `Open a ${forge.type === 'gitlab' ? 'merge request' : 'pull request'} for ${n.name}…`, onClick: () => navigate('review', { new: '1', branch: n.name }) }
        : null,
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
    {#if n.behindParent}
      <span class="text-xs text-warning font-semibold" title="{n.parent} has commits this branch doesn't have">⚠ {n.behindParent} new in {n.parent}</span>
    {:else}
      <span class="text-xs text-warning font-semibold" title="Still contains commits of a branch that was removed from the stack">⚠ needs sync (drop old commits)</span>
    {/if}
  {/if}
  {#if n.gone}<Badge kind="danger" title="The remote branch was deleted (often: merged)">remote gone</Badge>{/if}
  {@const p = predicted[n.name]}
  {#if p && n.upToDate === false}
    {#if p.conflicts.length}
      <span data-conflict-badge><Badge kind="danger" title="Syncing will stop with conflicts in:
{p.conflicts.join('\n')}">⚠ {p.conflicts.length} conflict{p.conflicts.length === 1 ? '' : 's'}</Badge></span>
    {:else if p.unknown}
      <span class="text-xs opacity-50" title="Can be checked once the conflicts below it are resolved">conflicts: ?</span>
    {:else}
      <span class="text-xs opacity-60" title="Syncing should not conflict">clean sync</span>
    {/if}
  {/if}
{/snippet}

{#snippet prBadge(n)}
  {@const pr = prs[n.name]}
  {#if pr}
    <a href={pr.url} target="_blank" rel="noopener" title="{pr.title} ({pr.state}) → {pr.base}" class="flex items-center gap-1 whitespace-nowrap">
      <Badge kind={PR_STATE[pr.state]}>{pr.ref} {pr.state}</Badge>
      {#if pr.checks}<span class="text-xs {CHECKS[pr.checks][1]}" title={CHECKS[pr.checks][2]}>{CHECKS[pr.checks][0]}</span>{/if}
      {#if pr.review === 'approved'}<span class="text-xs text-success" title="Approved">👍</span>{:else if pr.review === 'changes_requested'}<span class="text-xs text-error" title="Changes requested">✎</span>{/if}
    </a>
    {#if pr.state === 'open' || pr.state === 'draft'}
      <button class="btn btn-ghost btn-xs px-1 {pr.unresolved ? 'text-warning' : 'opacity-60'}" data-review-link
        title={pr.unresolved ? `${pr.unresolved} unresolved comment${pr.unresolved === 1 ? '' : 's'}: review in gitstuff` : 'Review comments in gitstuff'}
        onclick={() => navigate('review', { number: pr.number })}>💬{#if pr.unresolved}&nbsp;{pr.unresolved}{/if}</button>
    {/if}
  {/if}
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
    {#if !isRoot}{@render prBadge(n)}{/if}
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
      {:else if !isRoot && prs[n.name]?.state === 'merged'}
        <button class="btn btn-xs btn-primary" title="Its PR was merged: clean up and move the branches above onto {n.parent}" onclick={() => landBranch(n, forge, prs[n.name])}>Land…</button>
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
      {#if data.sync?.running}
        <div role="status" class="alert alert-info alert-soft"><span class="loading loading-spinner loading-xs"></span> Syncing stack…</div>
      {:else if data.sync}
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
            {#if mergedIn(root).length}
              <button class="btn btn-sm btn-primary" onclick={() => landAll(root)}>Land merged ({mergedIn(root).length})</button>
            {/if}
            {#if forge && !forge.error && forge.hasToken}
              <button class="btn btn-sm" title="Push and open/update a {forge.type === 'gitlab' ? 'merge request' : 'pull request'} per branch on {forgeLabel(forge)}" onclick={() => submitStack(root, forge, prs)}>⇡ Submit {forge.type === 'gitlab' ? 'MRs' : 'PRs'}</button>
            {:else if forge}
              <button class="btn btn-sm btn-ghost" title={forge.error || `Add an access token for ${forge.host}`} onclick={() => navigate('settings')}>Connect {forgeLabel(forge)}…</button>
            {/if}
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
