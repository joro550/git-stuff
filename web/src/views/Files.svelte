<script>
  import { onMount } from 'svelte';
  import { api, act, blobUrl } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText, confirmDialog } from '../lib/ui.svelte.js';
  import { esc, relTime, fmtDate, fmtBytes } from '../lib/format.js';
  import { refNames } from '../lib/actions.js';
  import SplitPane from '../components/SplitPane.svelte';
  import Toggle from '../components/Toggle.svelte';
  import Badge from '../components/Badge.svelte';
  import ContentView from '../components/ContentView.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import CodeKnowledge from '../components/CodeKnowledge.svelte';

  let { params } = $props();
  const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

  let rev = $state(params.rev || 'HEAD');
  let revInput = $state(rev);
  let selected = $state(params.path || null);
  let blame = $state(params.blame === '1');
  let query = $state('');
  let files = $state.raw(null);
  let treeError = $state(null);
  let expanded = $state(new Set(initialExpanded(params.path)));
  let view = $state.raw(null); // { loading | error | image | binary | content | blameHtml ... }
  let highlight = params.line ? +params.line : null;
  let knowledgePath = $state(null);
  let symbol = $state(null);
  let references = $state.raw(null);
  let referencesError = $state(null);
  let referencesLoading = $state(false);
  let trustedForReferences = false;
  let referencesRequest = 0;

  function initialExpanded(p) {
    if (!p) return [];
    const parts = p.split('/');
    return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
  }

  function buildTree(paths) {
    const root = { name: '', path: '', dirs: new Map(), files: [] };
    for (const p of paths) {
      const parts = p.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { name: parts[i], path: parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [] });
        node = node.dirs.get(parts[i]);
      }
      node.files.push(p);
    }
    return root;
  }

  const tree = $derived(files ? buildTree(files) : null);
  const matches = $derived(files && query.trim() ? files.filter((f) => f.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 500) : null);
  const sortedDirs = (n) => [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));

  async function loadFiles() {
    treeError = null;
    try {
      files = (await api('listFiles', { rev })).files;
      if (selected) openFile(selected);
    } catch (err) {
      treeError = err.message;
      files = [];
    }
  }

  function changeRev() {
    rev = revInput.trim() || 'HEAD';
    files = null;
    loadFiles();
  }

  function toggleDir(p) {
    const next = new Set(expanded);
    next.has(p) ? next.delete(p) : next.add(p);
    expanded = next;
  }

  let req = 0;
  async function openFile(f) {
    knowledgePath = null;
    symbol = null;
    references = null;
    referencesError = null;
    referencesRequest++;
    referencesLoading = false;
    selected = f;
    const my = ++req;
    if (IMAGE_RE.test(f)) return (view = { image: blobUrl(rev, f) });
    view = { loading: true };
    try {
      if (blame) {
        const r = await api('blame', { rev, path: f });
        if (my === req) view = { blameHtml: blameHtml(r) };
      } else {
        const r = await api('fileAt', { rev, path: f });
        if (my !== req) return;
        if (r.lfs) view = { message: `Large file stored in Git LFS (${fmtBytes(r.lfs.size)})`, sub: r.lfs.oid ? `Only a pointer is kept in git (oid ${r.lfs.oid.slice(0, 12)}…). Open Submodules & LFS to download large files.` : '' };
        else if (r.binary) view = { message: `Binary file (${r.size} bytes)` };
        else if (r.tooLarge) view = { message: `File too large to display (${r.size} bytes)` };
        else if (r.missing) view = { message: 'File does not exist at this revision' };
        else view = { content: r.content };
      }
    } catch (err) {
      if (my === req) view = { error: err.message };
    }
  }

  async function findReferences() {
    if (!symbol || !view?.content || rev !== 'WORKTREE' || referencesLoading) return;
    const current = symbol;
    const file = selected;
    const content = view.content;
    if (!trustedForReferences) {
      trustedForReferences = await confirmDialog('Analyze this repository?', 'Language servers read project files and may run project tooling or load project configuration. Only continue if you trust this repository.', { confirmLabel: 'Analyze' });
      if (!trustedForReferences) return;
    }
    if (selected !== file || rev !== 'WORKTREE' || view?.content !== content) {
      referencesError = 'The file changed; select the symbol again.';
      return;
    }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('symbolReferences', { path: file, line: current.line, column: current.column, content });
      if (my === referencesRequest) references = { ...result, symbol: current.value };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  function blameHtml(r) {
    const times = Object.values(r.commits).map((c) => c.time || 0);
    const min = Math.min(...times);
    const max = Math.max(...times);
    let prev = null;
    return r.lines.map((l) => {
      const c = r.commits[l.sha];
      const first = l.sha !== prev;
      prev = l.sha;
      const age = max > min ? (c.time - min) / (max - min) : 1;
      const uncommitted = /^0+$/.test(l.sha);
      const when = c.time ? new Date(c.time * 1000).toISOString() : '';
      const info = first
        ? `<span class="b-sha" data-sha="${l.sha}">${uncommitted ? 'uncommitted' : l.sha.slice(0, 7)}</span> <span>${esc(c.author || '')}</span> <span class="opacity-50">${when ? esc(relTime(when)) : ''}</span>`
        : '';
      const title = uncommitted ? 'Not committed yet' : `${c.summary || ''}\n${c.author} — ${when ? fmtDate(when) : ''}`;
      return `<tr class="${first ? 'b-first' : ''}"><td class="blame-info" title="${esc(title)}" style="--age:${age.toFixed(2)}">${info}</td><td class="ln">${l.line}</td><td class="code">${esc(l.text) || ' '}</td></tr>`;
    }).join('');
  }

  function onBlameClick(e) {
    const s = e.target.closest('.b-sha');
    if (s && !/^0+$/.test(s.dataset.sha)) navigate('history', { sha: s.dataset.sha, ref: rev === 'WORKTREE' ? 'HEAD' : rev });
  }

  function fileMenu(e, f) {
    contextMenu(e, [
      { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f, ref: rev === 'WORKTREE' ? undefined : rev }) },
      { label: 'Blame', onClick: () => { blame = true; openFile(f); } },
      { label: 'Code knowledge', onClick: () => { selected = f; knowledgePath = f; } },
      { label: 'Commits touching this file', onClick: () => navigate('history', { path: f }) },
      { label: 'Copy path', onClick: () => copyText(f) },
      rev === 'WORKTREE' ? { label: 'Open file', onClick: () => act('reveal', { path: f }, { refresh: false }) } : null,
    ]);
  }

  function dirMenu(e, d) {
    contextMenu(e, [
      { label: 'History of this folder', onClick: () => navigate('history', { path: d.path }) },
      { label: 'Code knowledge', onClick: () => { selected = null; knowledgePath = d.path; } },
      { label: 'Copy path', onClick: () => copyText(d.path) },
    ]);
  }

  onMount(loadFiles);
  useRefresh(() => { if (rev === 'WORKTREE') loadFiles(); });
</script>

{#snippet fileItem(f, depth, full)}
  <div class="tree-item {f === selected ? 'active' : ''}" role="button" tabindex="-1" style:padding-left="{22 + depth * 14}px" title={f}
    onclick={() => openFile(f)} oncontextmenu={(e) => fileMenu(e, f)}>
    {full ? f : f.slice(f.lastIndexOf('/') + 1)}
  </div>
{/snippet}

{#snippet node(n, depth)}
  {#each sortedDirs(n) as d (d.path)}
    <div class="tree-item" role="button" tabindex="-1" style:padding-left="{8 + depth * 14}px" onclick={() => toggleDir(d.path)} oncontextmenu={(e) => dirMenu(e, d)}>
      <span class="inline-block w-3 opacity-50">{expanded.has(d.path) ? '▾' : '▸'}</span> 📁 {d.name}
      <button class="btn btn-ghost btn-xs ml-auto" title="Code knowledge for {d.path}" onclick={(e) => { e.stopPropagation(); selected = null; knowledgePath = d.path; }}>Knowledge</button>
    </div>
    {#if expanded.has(d.path)}{@render node(d, depth + 1)}{/if}
  {/each}
  {#each [...n.files].sort((a, b) => a.localeCompare(b)) as f (f)}{@render fileItem(f, depth, false)}{/each}
{/snippet}

<SplitPane key="files" initial={320}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar">
        <input class="input input-xs w-36" list="files-revs" title="Revision (branch, tag, SHA, or WORKTREE)" bind:value={revInput} onchange={changeRev} />
        <datalist id="files-revs"><option value="WORKTREE"></option><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
        <input type="search" class="input input-xs flex-1" placeholder="Find file…" bind:value={query} />
        <button class="btn btn-xs" title="Knowledge for the whole repository" onclick={() => { selected = null; knowledgePath = ''; }}>Knowledge</button>
      </div>
      <div class="pane-scroll py-1 text-[12.5px]">
        {#if treeError}
          <ErrorBox message={treeError} />
        {:else if !files}
          <Spinner />
        {:else if matches}
          {#each matches as f (f)}{@render fileItem(f, 0, true)}{:else}<Empty text="No files match" />{/each}
        {:else if !files.length}
          <Empty text="No files" />
        {:else}
          {@render node(tree, 0)}
        {/if}
      </div>
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane">
      <div class="pane-toolbar">
        {#if knowledgePath !== null}
          <b class="truncate">Knowledge: {knowledgePath || 'repository'}</b><span class="flex-1"></span>
          {#if selected}<button class="btn btn-xs" onclick={() => openFile(selected)}>Back to file</button>{/if}
        {:else if selected}
          <b class="min-w-0 truncate">{selected}</b>
          <Badge>{rev}</Badge>
          <div class="flex-1"></div>
          <Toggle label="Blame" bind:checked={blame} onchange={() => openFile(selected)} />
          {#if rev === 'WORKTREE' && view?.content != null && !blame}
            <button class="btn btn-xs" disabled={!symbol || referencesLoading} title="Select a symbol in the file first" onclick={findReferences}>{referencesLoading ? 'Finding references…' : 'Find references'}</button>
          {/if}
          <button class="btn btn-xs" onclick={() => knowledgePath = selected}>Knowledge</button>
          <button class="btn btn-xs btn-soft btn-primary" onclick={() => navigate('filehistory', { path: selected, ref: rev === 'WORKTREE' ? undefined : rev })}>▶ Play history</button>
          <button class="btn btn-xs" onclick={() => navigate('history', { path: selected })}>Commits</button>
          <button class="btn btn-ghost btn-xs" title="Copy path" onclick={() => copyText(selected)}>⧉</button>
        {/if}
      </div>
      <div class="pane-scroll">
        {#if knowledgePath !== null}
          {#key `${rev}:${knowledgePath}`}<CodeKnowledge path={knowledgePath} {rev} onOpen={openFile} />{/key}
        {:else if !view}
          <Empty text="Select a file" />
        {:else if view.loading}
          <Spinner />
        {:else if view.error}
          <ErrorBox message={view.error} />
        {:else if view.message}
          <Empty text={view.message} sub={view.sub} />
        {:else if view.image}
          <div class="p-4 text-center"><img class="checker inline-block max-w-full max-h-[75vh] border border-base-300 rounded" src={view.image} alt={selected} /></div>
        {:else if view.blameHtml != null}
          <div class="diffview diff-single blame" role="presentation" onclick={onBlameClick}>
            <table class="diff-table">{@html view.blameHtml}</table>
          </div>
        {:else}
          {#if rev === 'WORKTREE'}
            <div class="p-2 text-xs opacity-70">Select a symbol and choose Find references. Results use the working tree and depend on the language server's project analysis.</div>
            {#if referencesError}<div class="p-2"><ErrorBox message={referencesError} /></div>{/if}
            {#if references}
              <div class="p-2 border-b border-base-300">
                <b>{references.truncated ? 'At least ' : ''}{references.references.length} reported reference{references.references.length === 1 ? '' : 's'} to {references.symbol}</b>
                {#if references.outside}<p>{references.outside} location(s) outside the repository or no longer available omitted.</p>{/if}
                {#if references.scope}<p>{references.scope}</p>{/if}
                <p class="text-xs opacity-70">References can include imports as well as calls. Declarations are excluded when supported; dynamic or unresolved uses may be missing.</p>
                <ul>{#each references.references as ref (`${ref.path}:${ref.line}:${ref.column}`)}
                  <li><button class="link text-left" onclick={() => navigate('files', { rev: 'WORKTREE', path: ref.path, line: ref.line })}>{ref.path}:{ref.line}:{ref.column}</button></li>
                {/each}</ul>
              </div>
            {/if}
          {/if}
          <ContentView text={view.content} {highlight} onSelect={rev === 'WORKTREE' ? (value) => symbol = value : null} />
        {/if}
      </div>
    </div>
  {/snippet}
</SplitPane>
