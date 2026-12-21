<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app, prefs, setPref, useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu } from '../lib/ui.svelte.js';
  import { esc, relTime, fmtDate, debounce } from '../lib/format.js';
  import { layoutGraph, graphSvg } from '../lib/graph.js';
  import { refNames, commitMenuItems } from '../lib/actions.js';
  import SplitPane from '../components/SplitPane.svelte';
  import Toggle from '../components/Toggle.svelte';
  import CommitPanel from '../components/CommitPanel.svelte';
  import Empty from '../components/Empty.svelte';

  let { params } = $props();
  const PAGE = 300;

  const initialRef = params.ref || prefs('historyRef', '__all__');
  let refText = $state(initialRef === '__all__' ? '' : initialRef);
  let search = $state(params.search || '');
  let author = $state(params.author || '');
  let pathFilter = $state(params.path || '');
  let pickaxe = $state('');
  let firstParent = $state(false);
  let noMerges = $state(false);

  let commits = $state.raw([]);
  let done = $state(false);
  let status = $state('loading'); // loading | ready | error
  let error = $state('');
  let selectedSha = $state(params.sha || null);
  let detailSha = $state(params.sha || null);
  let listEl = $state();
  let loading = false;
  let reqId = 0;

  const filtered = () => !!(search || author || pathFilter || pickaxe);
  const reload = debounce(() => load(true), 350);

  async function load(reset) {
    if (loading && !reset) return;
    const my = ++reqId;
    const ref = refText.trim() || '__all__';
    setPref('historyRef', ref);
    if (reset) {
      commits = [];
      done = false;
      status = 'loading';
    }
    loading = true;
    try {
      const r = await api('log', {
        all: ref === '__all__',
        ref: ref === '__all__' ? undefined : ref,
        search: search.trim(), author: author.trim(), path: pathFilter.trim(), pickaxe: pickaxe.trim(),
        firstParent, noMerges,
        skip: commits.length, limit: PAGE,
      });
      if (my !== reqId) return;
      if (r.error) {
        status = 'error';
        error = r.error;
        return;
      }
      commits = commits.concat(r.commits);
      done = r.commits.length < PAGE;
      status = 'ready';
      render();
      if (reset && selectedSha) {
        const idx = commits.findIndex((c) => c.sha.startsWith(selectedSha));
        if (idx !== -1) select(idx, true);
      }
    } catch (err) {
      if (my === reqId) {
        status = 'error';
        error = err.message;
      }
    } finally {
      if (my === reqId) loading = false;
    }
  }

  // Rows are rendered as one HTML string: lists can hold thousands of commits with SVG graph cells.
  function render() {
    if (!listEl) return;
    const headSha = app.overview?.status.branch.oid;
    const head = app.overview?.status.branch.head;
    const graph = !filtered() && prefs('showGraph', true) ? layoutGraph(commits) : null;
    const cols = graph ? Math.min(graph.maxCols, 24) : 0;
    let html = '';
    commits.forEach((c, i) => {
      const badges = c.refs.filter((r) => r.type !== 'stash').map((r) => {
        const cls = r.type === 'tag' ? 'badge-warning badge-soft' : r.type === 'remote' ? 'badge-secondary badge-soft' : r.head || r.name === head || r.type === 'head' ? 'badge-primary' : 'badge-success badge-soft';
        return `<span class="badge badge-sm ${cls} mr-1 max-w-56 truncate align-middle">${r.type === 'tag' ? '🏷 ' : ''}${esc(r.name)}</span>`;
      }).join('');
      html += `<div class="commit-row${c.sha === selectedSha ? ' active' : ''}${c.parents.length > 1 ? ' merge' : ''}" data-i="${i}">`
        + (graph ? `<div class="flex-none h-7 pl-1" style="width:${cols * 14 + 4}px">${graphSvg(graph.rows[i], cols, c.sha === headSha)}</div>` : '<div class="w-2"></div>')
        + `<div class="flex-1 min-w-0 truncate pl-1">${badges}<span class="subj">${esc(c.subject)}</span></div>`
        + `<div class="w-32 truncate text-xs opacity-70 max-lg:hidden" title="${esc(c.email)}">${esc(c.author)}</div>`
        + `<div class="w-18 text-right text-xs opacity-50" title="${esc(fmtDate(c.date))}">${esc(relTime(c.date))}</div>`
        + `<div class="w-16 text-right"><code class="opacity-50">${esc(c.short)}</code></div></div>`;
    });
    if (!done) html += '<div class="p-3 text-xs opacity-60">Scroll for more…</div>';
    const st = listEl.scrollTop;
    listEl.innerHTML = html;
    listEl.scrollTop = st;
  }

  function select(i, scroll = false) {
    const c = commits[i];
    if (!c) return;
    selectedSha = c.sha;
    detailSha = c.sha;
    listEl.querySelectorAll('.commit-row.active').forEach((r) => r.classList.remove('active'));
    const row = listEl.querySelector(`.commit-row[data-i="${i}"]`);
    row?.classList.add('active');
    if (scroll) row?.scrollIntoView({ block: 'nearest' });
  }

  function selectSha(sha) {
    const idx = commits.findIndex((c) => c.sha === sha);
    if (idx !== -1) select(idx, true);
    else {
      selectedSha = sha;
      detailSha = sha;
    }
  }

  function onscroll() {
    if (!done && !loading && listEl.scrollTop + listEl.clientHeight > listEl.scrollHeight - 400) load(false);
  }

  function onclick(e) {
    const row = e.target.closest('.commit-row');
    if (row) select(+row.dataset.i);
  }

  function oncontextmenu(e) {
    const row = e.target.closest('.commit-row');
    if (!row) return;
    contextMenu(e, [
      ...commitMenuItems(commits[+row.dataset.i], navigate),
      '-',
      { label: prefs('showGraph', true) ? 'Hide graph' : 'Show graph', onClick: () => { setPref('showGraph', !prefs('showGraph', true)); render(); } },
    ]);
  }

  function onkeydown(e) {
    const idx = commits.findIndex((c) => c.sha === selectedSha);
    if (e.key === 'ArrowDown' && idx < commits.length - 1) { e.preventDefault(); select(idx + 1, true); }
    else if (e.key === 'ArrowUp' && idx > 0) { e.preventDefault(); select(idx - 1, true); }
  }

  onMount(() => load(true));
  // Refresh only the first page to pick up new commits without losing scroll on long lists.
  useRefresh(() => { if (commits.length <= PAGE) load(true); });
</script>

<SplitPane key="history" initial={Math.round(innerWidth * 0.55)}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar flex-wrap">
        <input class="input input-xs w-44" placeholder="All branches" list="history-refs" title="Branch, tag or commit. Empty = all branches" bind:value={refText} oninput={reload} onchange={reload} />
        <datalist id="history-refs"><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
        <input type="search" class="input input-xs w-44" placeholder="Search message or SHA" bind:value={search} oninput={reload} />
        <input class="input input-xs w-28" placeholder="Author" bind:value={author} oninput={reload} />
        <input class="input input-xs w-36" placeholder="Path filter" bind:value={pathFilter} oninput={reload} />
        <input class="input input-xs w-44" placeholder="Code added/removed (-S)" title="Find commits that add or remove this text" bind:value={pickaxe} oninput={reload} />
        <Toggle label="First parent" title="Follow only the first parent of merges" bind:checked={firstParent} onchange={() => load(true)} />
        <Toggle label="No merges" bind:checked={noMerges} onchange={() => load(true)} />
        <div class="flex-1"></div>
        <span class="text-xs opacity-60">{commits.length}{done ? '' : '+'} commits</span>
      </div>
      {#if status === 'loading'}
        <div class="flex items-center gap-2 p-5 opacity-60"><span class="loading loading-spinner loading-sm text-primary"></span>Loading…</div>
      {:else if status === 'error'}
        <div class="p-3"><div role="alert" class="alert alert-error alert-soft text-sm whitespace-pre-wrap">{error}</div></div>
      {:else if !commits.length}
        <Empty text="No commits found" />
      {/if}
      <div bind:this={listEl} class="pane-scroll outline-none {status === 'ready' && commits.length ? '' : 'hidden'}" tabindex="0" {onscroll} {onclick} {oncontextmenu} {onkeydown}></div>
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane-scroll">
      {#if detailSha}
        <CommitPanel sha={detailSha} onSelectCommit={selectSha} />
      {:else}
        <Empty text="Select a commit" />
      {/if}
    </div>
  {/snippet}
</SplitPane>
