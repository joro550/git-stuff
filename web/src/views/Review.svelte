<script>
  // Pull request review comments inside gitstuff: the PR's changes with each conversation shown
  // under the line it is about; reply, resolve, or add a general comment.
  import { onMount, mount, unmount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate, replaceHash } from '../lib/router.svelte.js';
  import { splitPath } from '../lib/format.js';
  import { localBranchNames, quickPull } from '../lib/actions.js';
  import { forgeLabel } from '../lib/stacks.js';
  import SplitPane from '../components/SplitPane.svelte';
  import StatusIcon from '../components/StatusIcon.svelte';
  import DiffView from '../components/DiffView.svelte';
  import ReviewThread from '../components/ReviewThread.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  let branch = $state(params.branch || app.overview?.status.branch.head || '');
  let data = $state.raw(null); // prThreads result
  let files = $state.raw([]);
  let mergeBase = $state(null);
  let error = $state(null);
  let loading = $state(false);
  let active = $state(params.file || null); // file path, or null = conversation & other comments
  let fileDiff = $state.raw(null);
  let ctl = $state(null);
  let newComment = $state('');

  const threads = $derived(data?.threads || []);
  const unresolved = $derived(threads.filter((t) => t.resolvable && !t.resolved).length);
  const fileNames = $derived(new Set(files.map((f) => f.path)));
  const perFile = $derived.by(() => {
    const out = {};
    for (const t of threads) if (t.path) (out[t.path] ||= []).push(t);
    return out;
  });
  // Threads that can't be pinned to a line of the shown diff are listed with the general conversation.
  let placed = $state(new Set());
  const general = $derived(threads.filter((t) => !t.path || !fileNames.has(t.path)));

  async function load({ keepFile = true } = {}) {
    const b = branch.trim();
    if (!b) return;
    replaceHash('review', { branch: b, ...(active ? { file: active } : {}) });
    loading = !data;
    error = null;
    try {
      const r = await api('prThreads', { branch: b });
      const cmp = await api('compare', { base: r.diffBase, head: r.diffHead });
      data = r;
      files = cmp.files;
      mergeBase = cmp.mergeBase;
      if (!keepFile || (active && !cmp.files.some((f) => f.path === active))) active = null;
      if (active) await showFile(active);
    } catch (err) {
      error = err.message;
      data = null;
    }
    loading = false;
  }

  async function showFile(p) {
    active = p;
    replaceHash('review', { branch: branch.trim(), file: p });
    fileDiff = null;
    ctl = null;
    const f = files.find((x) => x.path === p);
    try {
      const r = await api('commitFileDiff', { sha: data.diffHead, parent: mergeBase, path: p, oldPath: f?.oldPath, context: 6 });
      if (active === p) fileDiff = { diff: r.diff };
    } catch (err) {
      fileDiff = { error: err.message };
    }
  }

  function showGeneral() {
    active = null;
    replaceHash('review', { branch: branch.trim() });
  }

  // Put each conversation under its line in the rendered diff (DiffView renders plain DOM).
  $effect(() => {
    const c = ctl;
    const list = active ? perFile[active] || [] : [];
    if (!c?.root || !list.length) {
      placed = new Set();
      return;
    }
    const mounted = [];
    const ok = new Set();
    const rows = [...c.root.querySelectorAll('tr.add, tr.del, tr.ctx')];
    const span = c.root.querySelector('tr.hunk-row td')?.colSpan || 3;
    const byLine = { old: new Map(), new: new Map() };
    for (const r of rows) {
      const ln = r.querySelectorAll('td.ln');
      if (ln.length < 2) continue;
      if (ln[0].textContent) byLine.old.set(+ln[0].textContent, r);
      if (ln[1].textContent) byLine.new.set(+ln[1].textContent, r);
    }
    for (const t of list) {
      const row = t.line != null ? byLine[t.side === 'old' ? 'old' : 'new'].get(t.line) : null;
      if (!row) continue;
      row.classList.remove('folded');
      const tr = document.createElement('tr');
      tr.className = 'thread-row';
      const td = document.createElement('td');
      td.colSpan = span;
      td.className = 'px-3 py-1 bg-base-200/40';
      tr.append(td);
      row.after(tr);
      mounted.push([mount(ReviewThread, { target: td, props: { thread: t, branch: branch.trim(), onchange: () => load() } }), tr]);
      ok.add(t.id);
    }
    placed = ok;
    return () => {
      for (const [comp, tr] of mounted) {
        unmount(comp);
        tr.remove();
      }
    };
  });

  const unplaced = $derived(active ? (perFile[active] || []).filter((t) => !placed.has(t.id)) : []);

  async function comment() {
    if (!newComment.trim()) return;
    if (await act('prComment', { branch: branch.trim(), body: newComment }, { success: 'Comment posted', refresh: false })) {
      newComment = '';
      load();
    }
  }

  onMount(() => load());
</script>

<div class="pane" data-review>
  <div class="pane-toolbar">
    <b>Review</b>
    <input class="input input-sm w-52" list="review-branches" bind:value={branch} onkeydown={(e) => e.key === 'Enter' && load({ keepFile: false })} placeholder="branch" />
    <datalist id="review-branches">{#each localBranchNames() as n (n)}<option value={n}></option>{/each}</datalist>
    <button class="btn btn-sm" onclick={() => load({ keepFile: false })}>Load</button>
    {#if data}
      <a class="link text-sm truncate" href={data.pr.url} target="_blank" rel="noopener" title="Open on {forgeLabel(data.forge)}">{data.pr.ref} {data.pr.title} ↗</a>
      <span class="badge badge-sm {unresolved ? 'badge-warning' : 'badge-success'} badge-soft whitespace-nowrap">{unresolved} unresolved</span>
    {/if}
    <div class="flex-1"></div>
    <button class="btn btn-ghost btn-sm btn-square" title="Reload comments" onclick={() => load()}>⟳</button>
  </div>
  {#if loading}
    <Spinner />
  {:else if error}
    <div class="p-3 flex flex-col gap-2">
      <ErrorBox message={error} />
      {#if /token|Code hosting|GitHub, GitLab or Azure/.test(error)}
        <div><button class="btn btn-sm" onclick={() => navigate('settings')}>Open Settings → Code hosting</button></div>
      {/if}
    </div>
  {:else if data}
    {#if !data.headMatches}
      <div role="alert" class="alert alert-warning alert-soft rounded-none py-2" data-head-mismatch>
        <span class="flex-1">Your local <b>{data.diffHead}</b> is not the commit the {data.forge.type === 'gitlab' ? 'merge request' : 'pull request'} shows ({(data.pr.sha || '').slice(0, 7)}). Comments may sit on slightly different lines until you pull or push.</span>
        {#if app.overview?.status.branch.head === data.diffHead}<button class="btn btn-xs" onclick={() => quickPull()}>Pull</button>{/if}
      </div>
    {/if}
    <SplitPane key="review" initial={320}>
      {#snippet a()}
        <div class="pane-scroll">
          <div class="lrow {active === null ? 'active' : ''}" role="button" tabindex="-1" onclick={showGeneral}>
            <span>💬</span>
            <span class="flex-1">Conversation & other comments</span>
            {#if general.length}<span class="badge badge-sm">{general.length}</span>{/if}
          </div>
          <div class="section-head">Files changed ({files.length}) · {data.diffBase} … {data.diffHead}</div>
          {#each files as f (f.path)}
            {@const parts = splitPath(f.path)}
            {@const ts = perFile[f.path] || []}
            {@const open = ts.filter((t) => t.resolvable && !t.resolved).length}
            <div class="lrow {active === f.path ? 'active' : ''}" role="button" tabindex="-1" onclick={() => showFile(f.path)}>
              <StatusIcon s={f.status} />
              <span class="flex-1 min-w-0 truncate">{parts.name}<span class="file-dir"> {parts.dir}</span></span>
              {#if ts.length}<span class="badge badge-xs {open ? 'badge-warning' : 'badge-ghost'}" title="{open} unresolved of {ts.length}">💬 {ts.length}</span>{/if}
              <span class="text-xs"><span class="text-success">+{f.added ?? 0}</span> <span class="text-error">−{f.deleted ?? 0}</span></span>
            </div>
          {:else}
            <div class="text-xs opacity-60 px-3 py-2">No changes between {data.diffBase} and {data.diffHead}</div>
          {/each}
        </div>
      {/snippet}
      {#snippet b()}
        <div class="pane-scroll">
          {#if active}
            <div class="pane-toolbar"><b class="truncate">{active}</b></div>
            {#if unplaced.length}
              <div class="p-2 flex flex-col gap-1 border-b border-base-300">
                <div class="text-xs opacity-60">Comments on lines not shown in this diff (the code may have changed):</div>
                {#each unplaced as t (t.id)}<ReviewThread thread={t} branch={branch.trim()} showLocation onchange={() => load()} />{/each}
              </div>
            {/if}
            {#if !fileDiff}
              <Spinner />
            {:else if fileDiff.error}
              <ErrorBox message={fileDiff.error} />
            {:else}
              <DiffView diff={fileDiff.diff} bind:ctl />
            {/if}
          {:else}
            <div class="p-3 flex flex-col gap-2 max-w-3xl">
              {#if data.pr.body?.trim()}
                <details class="collapse collapse-arrow bg-base-200">
                  <summary class="collapse-title text-sm font-semibold">Description</summary>
                  <div class="collapse-content whitespace-pre-wrap text-sm">{data.pr.body}</div>
                </details>
              {/if}
              {#each general as t (t.id)}
                <ReviewThread thread={t} branch={branch.trim()} showLocation onchange={() => load()} />
              {:else}
                <Empty text="No general comments yet" />
              {/each}
              <div class="flex flex-col gap-1 mt-2">
                <textarea class="textarea w-full" rows="3" placeholder="Add a comment to {data.pr.ref}…" bind:value={newComment}
                  onkeydown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && comment()}></textarea>
                <div><button class="btn btn-sm btn-primary" disabled={!newComment.trim()} onclick={comment}>Comment</button></div>
              </div>
              <p class="text-xs opacity-60">Line comments appear inside each file's changes. To start a new line comment, use {forgeLabel(data.forge)}.</p>
            </div>
          {/if}
        </div>
      {/snippet}
    </SplitPane>
  {:else}
    <Empty text="Pick a branch with an open pull request" />
  {/if}
</div>
