<script>
  import { onMount, tick } from 'svelte';
  import { api, blobUrl } from '../lib/api.js';
  import { prefs, setPref } from '../lib/state.svelte.js';
  import { navigate, replaceHash } from '../lib/router.svelte.js';
  import { contextMenu, copyText, ui } from '../lib/ui.svelte.js';
  import { relTime, fmtDate, statusLabel, fmtBytes, lfsDiffInfo } from '../lib/format.js';
  import { renderDiff, contentAsDiff, diffStats, parseDiff } from '../lib/diff.js';
  import SplitPane from '../components/SplitPane.svelte';
  import Toggle from '../components/Toggle.svelte';
  import Segmented from '../components/Segmented.svelte';
  import Badge from '../components/Badge.svelte';
  import Avatar from '../components/Avatar.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();

  let pathInput = $state(params.path || '');
  let refInput = $state(params.ref || 'HEAD');
  let filePath = $state('');
  let ref = 'HEAD';
  let revs = $state.raw([]); // chronological: 0 = oldest
  let idx = $state(-1);
  let playing = $state(false);
  let listState = $state(params.path ? 'loading' : 'idle'); // idle | loading | ready | empty | error
  let listError = $state('');
  let content = $state({ kind: 'empty' }); // empty | loading | error | message | diff
  let stats = $state(null);
  let mode = $state(null);
  let speed = $state(prefs('playSpeed', 1500));
  let fold = $state(prefs('playFold', false));
  let follow = $state(prefs('playFollow', true));
  let ignoreWs = $state(prefs('playIgnoreWs', false));
  let renames = $state(true);
  let allFiles = $state.raw(null);
  let suggestIdx = $state(-1);
  let showSuggest = $state(false);
  let diffEl = $state();
  let scrollEl = $state();
  let listEl = $state();
  let timer = null;
  const cache = new Map();

  const current = $derived(idx >= 0 ? revs[idx] : null);
  const suggestions = $derived.by(() => {
    const q = pathInput.trim().toLowerCase();
    if (!q || !allFiles) return [];
    return allFiles.filter((f) => f.toLowerCase().includes(q)).sort((a, b) => a.length - b.length).slice(0, 30);
  });
  const span = $derived.by(() => {
    if (revs.length < 2) return '';
    const t0 = new Date(revs[0].date).getTime();
    const t1 = new Date(revs[revs.length - 1].date).getTime();
    return `${fmtDate(revs[0].date)} → ${fmtDate(revs[revs.length - 1].date)} (${Math.round((t1 - t0) / 86400000)} days)`;
  });

  async function ensureFiles() {
    if (allFiles) return;
    try {
      allFiles = (await api('listFiles', { rev: 'HEAD' })).files;
    } catch {
      allFiles = [];
    }
  }

  function pickSuggestion(f) {
    pathInput = f;
    showSuggest = false;
    loadHistory();
  }

  function onPathKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      showSuggest = true;
      suggestIdx = e.key === 'ArrowDown' ? Math.min(suggestIdx + 1, suggestions.length - 1) : Math.max(suggestIdx - 1, 0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (showSuggest && suggestions[suggestIdx]) pathInput = suggestions[suggestIdx];
      showSuggest = false;
      loadHistory();
    } else if (e.key === 'Escape') showSuggest = false;
  }

  async function loadHistory() {
    pause();
    filePath = pathInput.trim();
    ref = refInput.trim() || 'HEAD';
    if (!filePath) return;
    replaceHash('filehistory', { path: filePath, ref: ref !== 'HEAD' ? ref : undefined });
    cache.clear();
    listState = 'loading';
    content = { kind: 'loading' };
    try {
      const r = await api('fileHistory', { path: filePath, ref, follow: renames });
      revs = r.commits.slice().reverse();
      if (!revs.length) {
        listState = 'empty';
        idx = -1;
        content = { kind: 'message', text: 'No history', sub: 'Check the path (it is case-sensitive) and the revision.' };
        return;
      }
      listState = 'ready';
      go(params.at != null ? Math.min(+params.at, revs.length - 1) : revs.length - 1);
    } catch (err) {
      listState = 'error';
      listError = err.message;
      content = { kind: 'message', text: 'Failed to load history' };
    }
  }

  function fetchRev(i) {
    if (cache.has(i)) return cache.get(i);
    const c = revs[i];
    const prev = revs[i - 1];
    const p = api('fileRevision', {
      sha: c.sha,
      path: c.path || filePath,
      status: c.fileStatus,
      prevSha: prev?.sha,
      prevPath: prev ? prev.path || filePath : undefined,
      ignoreWs,
    }).catch((err) => ({ error: err.message }));
    cache.set(i, p);
    return p;
  }

  async function go(i) {
    if (!revs.length) return;
    idx = Math.max(0, Math.min(revs.length - 1, i));
    await tick();
    listEl?.querySelector('.rev-row.active')?.scrollIntoView({ block: 'nearest' });
    return show();
  }

  async function show() {
    const i = idx;
    if (i < 0) return;
    stats = null;
    mode = null;
    const r = await fetchRev(i);
    if (i !== idx) return;
    // Prefetch neighbours for smooth playback.
    for (let k = 1; k <= 3; k++) if (revs[i + k]) fetchRev(i + k);
    if (revs[i - 1]) fetchRev(i - 1);

    if (r.error) return (content = { kind: 'error', text: r.error });
    // Git LFS: git only stores a small pointer; show the real image, or say what changed.
    const lfs = r.lfs ? { newSize: r.lfs.size } : r.mode === 'diff' ? lfsDiffInfo(r.diff) : null;
    if (lfs) {
      const c = revs[i];
      const p = c.path || filePath;
      if (/\.(png|jpe?g|gif|webp|bmp|ico)$/i.test(p) && r.mode !== 'deleted') return (content = { kind: 'image', src: blobUrl(c.sha, p) });
      return (content = {
        kind: 'message',
        text: 'Large file stored in Git LFS',
        sub: lfs.oldSize && lfs.newSize ? `Size ${fmtBytes(lfs.oldSize)} → ${fmtBytes(lfs.newSize)}` : lfs.newSize ? `Size ${fmtBytes(lfs.newSize)}` : '',
      });
    }
    if (r.binary || r.tooLarge || r.missing) {
      return (content = { kind: 'message', text: r.binary ? `Binary file (${r.size} bytes)` : r.tooLarge ? 'File too large to display' : 'File not present at this revision' });
    }
    let files;
    if (r.mode === 'diff') files = parseDiff(r.diff);
    else if (r.mode === 'added') files = contentAsDiff(r.content, '+');
    else if (r.mode === 'deleted') files = contentAsDiff(r.content, '-');
    else files = contentAsDiff(r.content, ' ');
    stats = diffStats(files);
    mode = r.mode;
    const scroll = scrollEl?.scrollTop ?? 0;
    content = { kind: 'diff' };
    await tick();
    if (i !== idx || !diffEl) return;
    const ctl = renderDiff(diffEl, files, { path: revs[i].path || filePath, singleColumn: true, hideHunkHeaders: true, fold: fold ? 4 : null, emptyText: 'No textual changes in this revision' });
    if (follow && (stats.add || stats.del) && r.mode === 'diff') ctl.scrollToFirstChange();
    else if (!follow) scrollEl.scrollTop = scroll;
    else scrollEl.scrollTop = 0;
  }

  function play() {
    if (!revs.length) return;
    if (idx >= revs.length - 1) go(0);
    playing = true;
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (!playing) return;
    timer = setTimeout(async () => {
      if (!playing) return;
      if (idx >= revs.length - 1) return pause();
      await go(idx + 1);
      schedule();
    }, speed);
  }

  function pause() {
    playing = false;
    clearTimeout(timer);
  }

  function step(i) {
    pause();
    go(i);
  }

  function onkeydown(e) {
    const tag = document.activeElement?.tagName;
    if (/INPUT|TEXTAREA|SELECT/.test(tag) && document.activeElement?.type !== 'range') return;
    if (ui.dialogs.length) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(idx - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(idx + 1); }
    else if (e.key === ' ') { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === 'Home') { e.preventDefault(); step(0); }
    else if (e.key === 'End') { e.preventDefault(); step(revs.length - 1); }
  }

  function revMenu(e, c) {
    contextMenu(e, [
      { label: 'Show commit in history', onClick: () => navigate('history', { sha: c.sha, ref }) },
      { label: 'View file at this revision', onClick: () => navigate('files', { rev: c.sha, path: c.path }) },
      { label: 'Blame at this revision', onClick: () => navigate('files', { rev: c.sha, path: c.path, blame: '1' }) },
      { label: 'Copy SHA', onClick: () => copyText(c.sha) },
    ]);
  }

  onMount(() => {
    if (pathInput) loadHistory();
    else ensureFiles();
    return pause;
  });
</script>

<svelte:window {onkeydown} />

<div class="pane">
  <div class="pane-toolbar">
    <b>File</b>
    <div class="relative flex-1">
      <input class="input input-sm w-full font-mono" placeholder="Path of a file in the repository…" autocomplete="off"
        bind:value={pathInput}
        onfocus={ensureFiles}
        oninput={() => { showSuggest = true; suggestIdx = -1; }}
        onblur={() => setTimeout(() => (showSuggest = false), 150)}
        onkeydown={onPathKey} />
      {#if showSuggest && suggestions.length}
        <ul class="menu menu-sm flex-nowrap absolute top-full left-0 right-0 z-50 mt-1 max-h-80 overflow-auto bg-base-200 rounded-box border border-base-300 shadow-xl">
          {#each suggestions as s, i (s)}
            <li><button class="font-mono text-xs {i === suggestIdx ? 'menu-active' : ''}" onmousedown={(e) => { e.preventDefault(); pickSuggestion(s); }}>{s}</button></li>
          {/each}
        </ul>
      {/if}
    </div>
    <span class="text-xs opacity-60">at</span>
    <input class="input input-sm w-36" title="Start from this branch / revision" bind:value={refInput} onchange={loadHistory} />
    <Toggle label="Follow renames" bind:checked={renames} onchange={loadHistory} />
    <button class="btn btn-sm btn-primary" onclick={loadHistory}>Load</button>
  </div>

  <SplitPane key="filehistory" initial={320}>
    {#snippet a()}
      <div class="pane-scroll" bind:this={listEl}>
        {#if listState === 'loading'}
          <Spinner />
        {:else if listState === 'error'}
          <ErrorBox message={listError} />
        {:else if listState === 'empty'}
          <Empty text="No history found for this path" />
        {:else}
          {#each [...revs.keys()].reverse() as i (revs[i].sha + i)}
            {@const c = revs[i]}
            <div class="lrow rev-row items-start {i === idx ? 'active' : ''}" role="button" tabindex="-1" onclick={() => step(i)} oncontextmenu={(e) => revMenu(e, c)}>
              <span class="st st-{c.fileStatus || 'M'} mt-0.5" title={statusLabel(c.fileStatus || 'M')}>{c.fileStatus || 'M'}</span>
              <div class="flex-1 min-w-0">
                <div class="truncate">{c.subject}</div>
                <div class="text-xs opacity-60 truncate"><code>{c.short}</code> · {c.author} · {relTime(c.date)}</div>
              </div>
              <span class="text-xs opacity-50">#{i + 1}</span>
            </div>
          {/each}
        {/if}
      </div>
    {/snippet}
    {#snippet b()}
      <div class="pane">
        <div class="flex items-center gap-1 px-3 py-2 border-b border-base-300 bg-base-200">
          <div class="join">
            <button class="btn btn-ghost btn-sm btn-square text-base" title="First revision (Home)" onclick={() => step(0)}>⏮</button>
            <button class="btn btn-ghost btn-sm btn-square text-base" title="Previous revision (←)" onclick={() => step(idx - 1)}>◀</button>
          </div>
          <button class="btn btn-primary btn-sm w-24" title="Play / pause (Space)" onclick={() => (playing ? pause() : play())}>{playing ? '⏸ Pause' : '▶ Play'}</button>
          <div class="join">
            <button class="btn btn-ghost btn-sm btn-square text-base" title="Next revision (→)" onclick={() => step(idx + 1)}>▶</button>
            <button class="btn btn-ghost btn-sm btn-square text-base" title="Latest revision (End)" onclick={() => step(revs.length - 1)}>⏭</button>
          </div>
          <div class="flex flex-1 flex-col px-2">
            <input type="range" class="range range-xs range-primary w-full" min="0" max={Math.max(0, revs.length - 1)} value={Math.max(0, idx)} oninput={(e) => go(+e.currentTarget.value)} />
            <div class="ptimeline" title={span}>
              {#if revs.length > 1}
                {#each revs as c, i (c.sha + i)}
                  <i class="tick tick-{c.fileStatus || 'M'} {i === idx ? 'on' : ''}" style:left="{(i / (revs.length - 1)) * 100}%" title="{c.short} {c.subject}" role="presentation" onclick={() => step(i)}></i>
                {/each}
              {/if}
            </div>
          </div>
          <span class="badge badge-ghost font-mono whitespace-nowrap">{idx + 1} / {revs.length}</span>
          <select class="select select-sm w-28" title="Delay between revisions" bind:value={speed} onchange={() => setPref('playSpeed', speed)}>
            {#each [[400, 'Very fast'], [800, 'Fast'], [1500, 'Normal'], [3000, 'Slow'], [6000, 'Very slow']] as [v, l] (v)}<option value={v}>{l}</option>{/each}
          </select>
        </div>
        <div class="flex flex-wrap items-center gap-3 px-3 py-1.5 border-b border-base-300">
          <Segmented options={[[false, 'Whole file'], [true, 'Changes only']]} bind:value={fold} onchange={(v) => { setPref('playFold', v); show(); }} />
          <Toggle label="Scroll to changes" bind:checked={follow} onchange={(v) => setPref('playFollow', v)} />
          <Toggle label="Ignore whitespace" bind:checked={ignoreWs} onchange={(v) => { setPref('playIgnoreWs', v); cache.clear(); show(); }} />
          <div class="flex-1"></div>
          <span class="text-xs opacity-60"><kbd class="kbd kbd-xs">←</kbd> <kbd class="kbd kbd-xs">→</kbd> step · <kbd class="kbd kbd-xs">Space</kbd> play/pause</span>
        </div>
        <div class="flex items-center gap-3 px-3 py-2 min-h-12 border-b border-base-300 bg-base-200">
          {#if current}
            <Avatar name={current.author} email={current.email} />
            <div class="flex-1 min-w-0">
              <div class="truncate"><b>{current.subject}</b></div>
              <div class="text-xs opacity-70">
                {current.author} · {fmtDate(current.date)} ({relTime(current.date)}) ·
                <button class="sha hover:underline" title="Open in history" onclick={() => navigate('history', { sha: current.sha, ref })}>{current.short}</button>
                {#if current.oldPath && current.oldPath !== current.path}<span class="text-warning">  renamed from {current.oldPath}</span>{/if}
                {#if current.path && current.path !== filePath && !current.oldPath}<span class="opacity-60">  (as {current.path})</span>{/if}
              </div>
            </div>
            {#if stats}
              <div class="flex items-center gap-2 text-xs whitespace-nowrap">
                {#if mode === 'added'}<Badge kind="branch">created</Badge>{/if}
                {#if mode === 'deleted'}<Badge kind="danger">deleted</Badge>{/if}
                <span class="text-success font-semibold">+{stats.add}</span><span class="text-error font-semibold">−{stats.del}</span>
              </div>
            {/if}
          {/if}
        </div>
        <div class="pane-scroll" bind:this={scrollEl}>
          {#if content.kind === 'empty'}
            <Empty text="Choose a file to play its history" sub="Tip: right-click any file elsewhere in gitstuff and pick “File history”." />
          {:else if content.kind === 'loading'}
            <Spinner />
          {:else if content.kind === 'error'}
            <ErrorBox message={content.text} />
          {:else if content.kind === 'message'}
            <Empty text={content.text} sub={content.sub} />
          {:else if content.kind === 'image'}
            <div class="p-4 text-center"><img class="checker inline-block max-w-full max-h-[75vh] border border-base-300 rounded" src={content.src} alt={filePath} /></div>
          {/if}
          <div bind:this={diffEl} class={content.kind === 'diff' ? '' : 'hidden'}></div>
        </div>
      </div>
    {/snippet}
  </SplitPane>
</div>
