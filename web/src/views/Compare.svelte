<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { replaceHash } from '../lib/router.svelte.js';
  import { relTime, splitPath } from '../lib/format.js';
  import { refNames, mergeInto } from '../lib/actions.js';
  import SplitPane from '../components/SplitPane.svelte';
  import StatusIcon from '../components/StatusIcon.svelte';
  import CommitPanel from '../components/CommitPanel.svelte';
  import DiffView from '../components/DiffView.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  const cur = app.overview?.status.branch.head || 'HEAD';

  function defaultBase() {
    const names = refNames();
    for (const n of ['origin/main', 'origin/master', 'main', 'master', 'develop']) if (names.includes(n) && n !== cur) return n;
    return 'HEAD~1';
  }

  let base = $state(params.base || defaultBase());
  let head = $state(params.head || cur);
  let result = $state.raw(null);
  let loading = $state(false);
  let error = $state(null);
  let active = $state(null); // { type: 'commit', sha } | { type: 'file', f }
  let fileDiff = $state.raw(null);

  async function run() {
    const b = base.trim();
    const hd = head.trim();
    if (!b || !hd) return;
    replaceHash('compare', { base: b, head: hd });
    loading = true;
    error = null;
    active = null;
    try {
      result = { ...(await api('compare', { base: b, head: hd })), base: b, head: hd };
    } catch (err) {
      error = err.message;
      result = null;
    }
    loading = false;
  }

  async function showFile(f) {
    active = { type: 'file', key: f.path, f };
    fileDiff = null;
    try {
      const r = await api('commitFileDiff', { sha: result.head, parent: result.mergeBase, path: f.path, oldPath: f.oldPath });
      if (active?.key === f.path) fileDiff = { diff: r.diff };
    } catch (err) {
      fileDiff = { error: err.message };
    }
  }

  function swap() {
    [base, head] = [head, base];
    run();
  }

  const onEnter = (e) => e.key === 'Enter' && run();
  onMount(() => { if (params.base || params.head) run(); });
</script>

{#snippet commitList(title, commits)}
  <div class="section-head">{title} ({commits.length})</div>
  {#each commits as c (c.sha)}
    <div class="lrow {active?.key === c.sha ? 'active' : ''}" role="button" tabindex="-1" onclick={() => (active = { type: 'commit', key: c.sha })}>
      <code class="sha">{c.short}</code>
      <span class="flex-1 min-w-0 truncate">{c.subject}</span>
      <span class="text-xs opacity-60 whitespace-nowrap">{c.author} · {relTime(c.date)}</span>
    </div>
  {:else}
    <div class="text-xs opacity-60 px-3 py-2">None</div>
  {/each}
{/snippet}

<div class="pane">
  <div class="pane-toolbar">
    <span class="text-xs opacity-60">Base</span>
    <input class="input input-sm w-52" list="cmp-refs" bind:value={base} onkeydown={onEnter} />
    <button class="btn btn-ghost btn-sm btn-square" title="Swap" onclick={swap}>⇄</button>
    <span class="text-xs opacity-60">Compare</span>
    <input class="input input-sm w-52" list="cmp-refs" bind:value={head} onkeydown={onEnter} />
    <datalist id="cmp-refs"><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
    <button class="btn btn-sm btn-primary" onclick={run}>Compare</button>
    <div class="flex-1"></div>
    <span class="text-xs opacity-60 max-xl:hidden">Changes in "compare" since it diverged from "base" (three-dot diff).</span>
  </div>
  <SplitPane key="compare" initial={420}>
    {#snippet a()}
      <div class="pane-scroll">
        {#if loading}
          <Spinner />
        {:else if error}
          <ErrorBox message={error} />
        {:else if result}
          <div class="p-3 border-b border-base-300">
            <div class="stats stats-horizontal w-full bg-base-200">
              <div class="stat py-2 px-4"><div class="stat-title text-xs">{result.head} ahead</div><div class="stat-value text-2xl text-success">{result.ahead.length}</div></div>
              <div class="stat py-2 px-4"><div class="stat-title text-xs">{result.head} behind</div><div class="stat-value text-2xl text-warning">{result.behind.length}</div></div>
              <div class="stat py-2 px-4"><div class="stat-title text-xs">Files</div><div class="stat-value text-2xl">{result.files.length}</div></div>
            </div>
            {#if result.mergeBase}
              <div class="text-xs opacity-60 mt-2">merge base <code class="sha">{result.mergeBase.slice(0, 7)}</code></div>
            {:else}
              <div class="text-xs text-warning mt-2">No common ancestor</div>
            {/if}
            {#if app.overview?.status.branch.head === result.base && result.ahead.length}
              <button class="btn btn-sm btn-primary mt-2" onclick={() => mergeInto(result.head)}>Merge {result.head} into {result.base}…</button>
            {/if}
          </div>
          {@render commitList(`Commits in ${result.head} not in ${result.base}`, result.ahead)}
          {#if result.behind.length}{@render commitList(`Commits in ${result.base} not in ${result.head}`, result.behind)}{/if}
          <div class="section-head">Files changed ({result.files.length})</div>
          {#each result.files as f (f.path)}
            {@const parts = splitPath(f.path)}
            <div class="lrow {active?.key === f.path ? 'active' : ''}" role="button" tabindex="-1" onclick={() => showFile(f)}>
              <StatusIcon s={f.status} />
              <span class="flex-1 min-w-0 truncate">{parts.name}<span class="file-dir"> {parts.dir}</span></span>
              <span class="text-xs"><span class="text-success">+{f.added ?? 0}</span> <span class="text-error">−{f.deleted ?? 0}</span></span>
            </div>
          {/each}
        {/if}
      </div>
    {/snippet}
    {#snippet b()}
      <div class="pane-scroll">
        {#if active?.type === 'commit'}
          <CommitPanel sha={active.key} />
        {:else if active?.type === 'file'}
          <div class="pane-toolbar"><b class="truncate">{active.f.path}</b></div>
          {#if !fileDiff}
            <Spinner />
          {:else if fileDiff.error}
            <ErrorBox message={fileDiff.error} />
          {:else}
            <DiffView diff={fileDiff.diff} opts={{ path: active.f.path }} />
          {/if}
        {:else}
          <Empty text={result ? 'Select a commit or file' : 'Pick two refs and press Compare'} />
        {/if}
      </div>
    {/snippet}
  </SplitPane>
</div>
