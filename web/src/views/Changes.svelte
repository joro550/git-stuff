<script>
  import { untrack } from 'svelte';
  import { api, act, blobUrl } from '../lib/api.js';
  import { app, prefs, setPref, useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, confirmDialog, toast, formDialog, copyText, modal } from '../lib/ui.svelte.js';
  import { splitPath, lfsDiffInfo, fmtBytes } from '../lib/format.js';
  import { highlightLines } from '../lib/syntax.js';
  import { openRepo } from '../lib/session.js';
  import AbsorbDialog from '../components/AbsorbDialog.svelte';
  import { undoLastCommit } from '../lib/actions.js';
  import SplitPane from '../components/SplitPane.svelte';
  import StatusIcon from '../components/StatusIcon.svelte';
  import Badge from '../components/Badge.svelte';
  import Segmented from '../components/Segmented.svelte';
  import Toggle from '../components/Toggle.svelte';
  import DiffView from '../components/DiffView.svelte';
  import Empty from '../components/Empty.svelte';
  import Spinner from '../components/Spinner.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import CommitBox from './CommitBox.svelte';
  import ConflictEditor from '../components/ConflictEditor.svelte';
  import { parseConflicts } from '../lib/conflicts.js';

  const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;
  const key = (f) => `${f.kind}:${f.path}`;

  let selected = $state(null); // { kind: staged|unstaged|untracked|conflicted, path, orig, status }
  let multi = $state([]); // keys of multi-selected files
  let lastClicked = null;
  let diffMode = $state(prefs('diffMode', 'unified'));
  let ignoreWs = $state(prefs('ignoreWs', false));
  let context = $state(prefs('context', 3));
  let selCount = $state(0);
  let ctl = $state(null);
  let result = $state.raw({ none: true });

  const s = $derived(app.overview?.status);
  const withKind = (list, kind) => list.map((f) => ({ ...f, kind }));
  const conflicted = $derived(s ? withKind(s.conflicted, 'conflicted') : []);
  const staged = $derived(s ? withKind(s.staged, 'staged') : []);
  const unstaged = $derived(s ? [...withKind(s.unstaged, 'unstaged'), ...withKind(s.untracked, 'untracked')] : []);
  const all = $derived([...conflicted, ...staged, ...unstaged]);
  const selKey = $derived(selected ? key(selected) : '');
  const selKind = $derived(selected?.kind ?? null);

  // Keep the selection when the status changes; follow a file to its other list (e.g. after staging it).
  $effect(() => {
    const list = all;
    untrack(() => {
      if (!selected || list.some((x) => key(x) === key(selected))) return;
      selected = list.find((x) => x.path === selected.path) ?? null;
    });
  });

  $effect(() => {
    selKey;
    ignoreWs;
    context;
    untrack(loadDiff);
  });
  useRefresh(() => loadDiff());

  let req = 0;
  async function loadDiff() {
    const f = selected;
    const my = ++req;
    selCount = 0;
    if (!f) return (result = { none: true });
    if (IMAGE_RE.test(f.path) && f.kind !== 'conflicted') return (result = { image: true, f });
    result = { loading: true, f };
    try {
      const r = await api('diffFile', { path: f.path, orig: f.orig, kind: f.kind, ignoreWs, context, submodule: f.submodule || undefined });
      if (my === req) result = { ...r, f };
    } catch (err) {
      if (my === req) result = { error: err.message, f };
    }
  }

  const applyPatch = (patch, opts) => act('applyPatch', { patch, ...opts }, {});

  function exportPatch() {
    const patch = selCount ? ctl?.selectionPatch(false) : result.diff;
    if (!patch) return toast('No text patch to export', 'error');
    const url = URL.createObjectURL(new Blob([patch], { type: 'text/x-patch' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(result.f?.path.split(/[\\/]/).pop() || 'changes').replace(/[<>:"/\\|?*]/g, '_')}.patch`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importPatch(event) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) return toast('Patch exceeds the 8 MiB limit', 'error');
    try {
      const patch = await file.text();
      if (!patch.trim()) return toast('Patch is empty', 'error');
      const values = await formDialog('Import patch', [
        { name: 'target', label: 'Apply to', type: 'radio', value: 'working', options: [
          { value: 'working', label: 'Working tree' },
          { value: 'index', label: 'Index (staged changes)' },
        ] },
      ], { confirmLabel: 'Check patch', intro: `Check ${file.name} before applying it.` });
      if (!values) return;
      const cached = values.target === 'index';
      await api('applyPatch', { patch, cached, check: true });
      if (!(await confirmDialog('Apply patch?', `${file.name} passed Git's applicability check. Apply it to the ${cached ? 'index' : 'working tree'}?`, { confirmLabel: 'Apply patch' }))) return;
      await act('applyPatch', { patch, cached }, { success: 'Patch applied' });
    } catch (err) {
      toast(`Could not import patch: ${err.message}`, 'error');
    }
  }

  const hunkActions = $derived(
    selKind === 'staged'
      ? [{ label: 'Unstage hunk', reverse: true, run: (patch) => applyPatch(patch, { cached: true, reverse: true }) }]
      : selKind === 'unstaged'
        ? [
            { label: 'Discard hunk', reverse: true, danger: true, run: async (patch, { lines }) => {
              if (await confirmDialog('Discard?', `Discard ${lines ? lines + ' selected line(s)' : 'this hunk'} from the working tree? This cannot be undone.`, { danger: true, confirmLabel: 'Discard' })) applyPatch(patch, { reverse: true });
            } },
            { label: 'Stage hunk', run: (patch) => applyPatch(patch, { cached: true }) },
          ]
        : [],
  );
  const diffOpts = $derived({ path: selected?.path, mode: diffMode, hunkActions, selectable: hunkActions.length > 0, onSelectionChange: (n) => (selCount = n) });

  // ----- selection & file actions ---------------------------------------------

  function clickRow(e, f, siblings) {
    if (e.ctrlKey || e.metaKey) {
      multi = multi.includes(key(f)) ? multi.filter((k) => k !== key(f)) : [...multi, key(f)];
      if (selected && !multi.length) multi = [key(selected)];
    } else if (e.shiftKey && lastClicked && lastClicked.kind === f.kind) {
      const a = siblings.findIndex((x) => x.path === lastClicked.path);
      const b = siblings.findIndex((x) => x.path === f.path);
      multi = siblings.slice(Math.min(a, b), Math.max(a, b) + 1).map(key);
    } else {
      multi = [];
      selected = f;
    }
    lastClicked = f;
  }

  /** Files an action applies to: the multi-selection if f is part of it, otherwise just f. */
  function targets(f) {
    if (multi.length > 1 && multi.includes(key(f))) return all.filter((x) => multi.includes(key(x)));
    return [f];
  }

  function primaryAction(f) {
    if (f.kind === 'staged') unstage([f]);
    else if (f.kind === 'conflicted') act('resolveConflict', { path: f.path }, {});
    else stage([f]);
  }

  function stage(fs) {
    multi = [];
    return act('stage', { paths: fs.map((f) => f.path) }, {});
  }

  function unstage(fs) {
    multi = [];
    return act('unstage', { paths: fs.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])) }, {});
  }

  async function discard(fs) {
    const untracked = fs.filter((f) => f.kind === 'untracked').map((f) => f.path);
    const ok = await confirmDialog(
      fs.length === 1 ? `Discard changes to ${fs[0].path}?` : `Discard changes to ${fs.length} files?`,
      untracked.length ? `${untracked.length} untracked file(s) will be deleted permanently.` : 'Unstaged changes will be lost permanently.',
      { danger: true, confirmLabel: 'Discard' },
    );
    if (!ok) return;
    multi = [];
    return act('discard', { paths: fs.map((f) => f.path), untracked }, { success: 'Changes discarded' });
  }

  async function discardAll() {
    const r = await confirmDialog('Discard ALL changes?', 'This resets all tracked files to HEAD (staged and unstaged). This cannot be undone.', {
      danger: true, confirmLabel: 'Discard all', checkboxes: [{ name: 'untracked', label: 'Also delete untracked files' }],
    });
    if (r) act('discardAll', { untracked: r.untracked }, { success: 'All changes discarded' });
  }

  async function cleanUntracked() {
    let preview;
    try {
      preview = await api('clean', { dryRun: true, dirs: true });
    } catch (err) {
      return toast(err.message, 'error');
    }
    if (!preview.files.length) return toast('Nothing to clean', 'info');
    const r = await confirmDialog(`Delete ${preview.files.length} untracked item(s)?`, '', {
      danger: true, confirmLabel: 'Delete', list: preview.files, checkboxes: [{ name: 'ignored', label: 'Also remove ignored files (-x)' }],
    });
    if (r) act('clean', { dirs: true, ignored: r.ignored }, { success: 'Cleaned untracked files' });
  }

  async function addToGitignore(p) {
    const v = await formDialog('Add to .gitignore', [{ name: 'pattern', label: 'Pattern', value: '/' + p }], { confirmLabel: 'Add' });
    if (v) act('appendGitignore', { pattern: v.pattern }, { success: `Added ${v.pattern} to .gitignore` });
  }

  // Fold changes into the earlier commits they belong to (see AbsorbDialog).
  const canAbsorb = $derived(!!s?.branch?.head && [...staged, ...unstaged].some((f) => f.kind !== 'untracked' && !f.submodule));
  function absorb(paths = null) {
    modal({ title: 'Fold changes into earlier commits', wide: true, component: AbsorbDialog, props: { paths } });
  }

  const lfsInfo = $derived(result.diff ? lfsDiffInfo(result.diff) : null);

  function moreMenu(e) {
    contextMenu(e, [
      { label: 'Fold changes into earlier commits (absorb)…', disabled: !canAbsorb, onClick: () => absorb() },
      '-',
      { label: 'Discard all changes…', danger: true, onClick: discardAll },
      { label: 'Clean untracked files…', danger: true, onClick: cleanUntracked },
      '-',
      { label: 'Stash all changes', onClick: () => act('stashSave', { untracked: true }, { success: 'Changes stashed' }) },
      { label: 'Stash staged changes only', onClick: () => act('stashSave', { staged: true }, { success: 'Staged changes stashed' }) },
      '-',
      { label: 'Undo last commit (keep changes staged)', onClick: undoLastCommit },
    ]);
  }

  function fileMenu(e, f) {
    const ts = targets(f);
    const many = ts.length > 1;
    const editable = f.kind === 'unstaged' || f.kind === 'untracked';
    contextMenu(e, [
      many ? { header: `${ts.length} files` } : null,
      f.kind === 'staged' ? { label: 'Unstage', onClick: () => unstage(ts) } : null,
      editable ? { label: 'Stage', onClick: () => stage(ts) } : null,
      editable ? { label: 'Discard changes…', danger: true, onClick: () => discard(ts) } : null,
      ts.every((x) => x.kind === 'staged' || x.kind === 'unstaged') && !f.submodule && s?.branch?.head ? { label: 'Fold into earlier commit…', onClick: () => absorb([...new Set(ts.map((x) => x.path))]) } : null,
      f.kind === 'conflicted' ? { label: 'Resolve using ours', onClick: () => act('resolveConflict', { path: f.path, side: 'ours' }, { success: 'Resolved with our version' }) } : null,
      f.kind === 'conflicted' ? { label: 'Resolve using theirs', onClick: () => act('resolveConflict', { path: f.path, side: 'theirs' }, { success: 'Resolved with their version' }) } : null,
      f.kind === 'conflicted' ? { label: 'Mark as resolved', onClick: () => act('resolveConflict', { path: f.path }, {}) } : null,
      { label: many ? 'Stash these files' : 'Stash this file', onClick: () => act('stashSave', { paths: ts.map((x) => x.path), untracked: ts.some((x) => x.kind === 'untracked'), message: `Stash of ${ts.map((x) => x.path).join(', ')}`.slice(0, 120) }, { success: 'Stashed' }) },
      '-',
      !many ? { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f.path }) } : null,
      !many && f.kind !== 'untracked' ? { label: 'Blame', onClick: () => navigate('files', { path: f.path, rev: 'WORKTREE', blame: '1' }) } : null,
      !many ? { label: 'Open file', onClick: () => act('reveal', { path: f.path }, { refresh: false }) } : null,
      !many ? { label: 'Reveal in folder', onClick: () => act('reveal', { path: f.path, parent: true }, { refresh: false }) } : null,
      !many ? { label: 'Copy path', onClick: () => copyText(f.path) } : null,
      f.kind === 'untracked' && !many ? { label: 'Add to .gitignore', onClick: () => addToGitignore(f.path) } : null,
    ]);
  }

  // ----- conflict view ----------------------------------------------------------

  const conflictHtml = $derived.by(() => {
    if (!result.conflicted || result.content == null) return '';
    let zone = null;
    const code = highlightLines(result.content, result.f.path);
    return result.content.split('\n').map((line, i) => {
      let cls = '';
      if (line.startsWith('<<<<<<<')) { zone = 'ours'; cls = 'marker'; }
      else if (line.startsWith('|||||||') && zone) { zone = 'base'; cls = 'marker'; }
      else if (line.startsWith('=======') && zone) { zone = 'theirs'; cls = 'marker'; }
      else if (line.startsWith('>>>>>>>') && zone) { zone = null; cls = 'marker'; }
      else if (zone) cls = `cf-${zone}`;
      return `<tr class="${cls}"><td class="ln">${i + 1}</td><td class="code">${code[i] || ' '}</td></tr>`;
    }).join('');
  });

  function scrollToMarker(node) {
    node.querySelector('tr.marker')?.scrollIntoView({ block: 'center' });
  }

  const imageBefore = (f) => (f.kind === 'untracked' || f.status === 'A' ? null : blobUrl(f.kind === 'staged' ? 'HEAD' : ':0', f.path));
  const imageAfter = (f) => (f.status === 'D' ? null : f.kind === 'staged' ? blobUrl(':0', f.path) : blobUrl('WORKTREE', f.path));
</script>

{#snippet fileRow(f, siblings)}
  {@const parts = splitPath(f.path)}
  <div
    class="file-row {selKey === key(f) ? 'active' : ''} {multi.includes(key(f)) ? 'multi' : ''}"
    role="button"
    tabindex="-1"
    title={f.orig ? `${f.orig} → ${f.path}` : f.path}
    onclick={(e) => clickRow(e, f, siblings)}
    ondblclick={() => primaryAction(f)}
    oncontextmenu={(e) => fileMenu(e, f)}>
    <StatusIcon s={f.kind === 'conflicted' ? 'U' : f.status} />
    <span class="flex-1 min-w-0 truncate">{parts.name}{#if parts.dir}<span class="file-dir"> {parts.dir}</span>{/if}</span>
    {#if f.kind === 'conflicted'}<Badge kind="danger" title={f.kind}>{f.status}</Badge>{/if}
    <span class="row-actions">
      {#if f.kind === 'staged'}
        <button class="btn btn-ghost btn-xs btn-square" title="Unstage" onclick={(e) => { e.stopPropagation(); unstage(targets(f)); }}>−</button>
      {:else if f.kind === 'conflicted'}
        <button class="btn btn-ghost btn-xs btn-square text-success" title="Mark resolved" onclick={(e) => { e.stopPropagation(); act('resolveConflict', { path: f.path }, { success: `Resolved ${f.path}` }); }}>✓</button>
      {:else}
        <button class="btn btn-ghost btn-xs btn-square text-error" title="Discard changes" onclick={(e) => { e.stopPropagation(); discard(targets(f)); }}>↶</button>
        <button class="btn btn-ghost btn-xs btn-square text-success" title="Stage" onclick={(e) => { e.stopPropagation(); stage(targets(f)); }}>+</button>
      {/if}
    </span>
  </div>
{/snippet}

{#snippet section(title, files, actions, danger)}
  <div>
    <div class="section-head {danger ? 'text-error!' : ''}">
      <span>{title}</span>
      <span class="badge badge-xs {danger ? 'badge-error' : 'badge-ghost'}">{files.length}</span>
      <div class="flex-1"></div>
      {#each actions as a (a.label)}
        <button class="btn btn-ghost btn-xs normal-case font-normal tracking-normal {a.danger ? 'text-error' : ''}" onclick={a.onClick}>{a.label}</button>
      {/each}
    </div>
    <div class="py-0.5">
      {#each files as f (key(f))}{@render fileRow(f, files)}{/each}
    </div>
  </div>
{/snippet}

<SplitPane key="changes" initial={400}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar">
        <b>Changes</b>
        <div class="flex-1"></div>
        <label class="btn btn-xs">Import patch…<input type="file" accept=".patch,.diff,text/plain" class="hidden" onchange={importPatch} /></label>
        <button class="btn btn-xs" title="Stage everything" onclick={() => act('stageAll', {}, {})}>Stage all</button>
        <button class="btn btn-xs" title="Unstage everything" onclick={() => act('unstageAll', {}, {})}>Unstage all</button>
        {#if canAbsorb}<button class="btn btn-xs" data-absorb-button title="Fold these changes into the earlier commits (or lower stacked branches) they belong to" onclick={() => absorb()}>⤵ Absorb</button>{/if}
        <button class="btn btn-ghost btn-xs" title="More" onclick={moreMenu}>⋯</button>
      </div>
      <div class="pane-scroll">
        {#if !all.length}<Empty text="Working tree clean" sub="Nothing to commit." />{/if}
        {#if conflicted.length}
          {@render section('Conflicts', conflicted, [{ label: 'Mark all resolved', onClick: () => act('stage', { paths: conflicted.map((f) => f.path) }, { success: 'Marked all resolved' }) }], true)}
        {/if}
        {#if staged.length}
          {@render section('Staged', staged, [{ label: 'Unstage all', onClick: () => act('unstageAll', {}, {}) }], false)}
        {/if}
        {#if unstaged.length}
          {@render section('Unstaged', unstaged, [{ label: 'Stage all', onClick: () => act('stageAll', {}, {}) }, { label: 'Discard all', danger: true, onClick: discardAll }], false)}
        {/if}
      </div>
      <CommitBox oncommitted={() => (selected = null)} />
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane">
      {#if result.f}
        {@const f = result.f}
        {@const parts = splitPath(f.path)}
        <div class="pane-toolbar">
          <span class="min-w-0 truncate"><b>{parts.name}</b>{#if parts.dir}<span class="file-dir"> {parts.dir}</span>{/if}</span>
          <Badge kind={f.kind === 'staged' ? 'branch' : f.kind === 'conflicted' ? 'danger' : 'neutral'}>{f.kind}</Badge>
          <div class="flex-1"></div>
          {#if result.diff && f.kind !== 'conflicted'}
            <button class="btn btn-xs" title={selCount ? 'Export selected lines' : 'Export this file diff'} onclick={exportPatch}>Export patch{selCount ? ` (${selCount} lines)` : ''}</button>
          {/if}
          {#if selCount && f.kind === 'unstaged'}
            <button class="btn btn-xs btn-primary" onclick={() => applyPatch(ctl.selectionPatch(false), { cached: true })}>Stage {selCount} line(s)</button>
          {/if}
          {#if selCount && f.kind === 'staged'}
            <button class="btn btn-xs btn-primary" onclick={() => applyPatch(ctl.selectionPatch(true), { cached: true, reverse: true })}>Unstage {selCount} line(s)</button>
          {/if}
          {#if f.kind !== 'conflicted'}
            <Segmented options={[['unified', 'Unified'], ['split', 'Split']]} bind:value={diffMode} onchange={(m) => setPref('diffMode', m)} />
            <Toggle label="Ignore whitespace" bind:checked={ignoreWs} onchange={(v) => setPref('ignoreWs', v)} />
            <select class="select select-xs w-24" title="Context lines" bind:value={context} onchange={() => setPref('context', context)}>
              {#each [3, 10, 25, 100000] as n (n)}<option value={n}>{n === 100000 ? 'Full file' : `${n} lines`}</option>{/each}
            </select>
          {/if}
          {#if f.kind === 'staged'}
            <button class="btn btn-xs" onclick={() => unstage([f])}>Unstage file</button>
          {:else if f.kind === 'unstaged' || f.kind === 'untracked'}
            <button class="btn btn-xs btn-ghost text-error" onclick={() => discard([f])}>Discard</button>
            <button class="btn btn-xs btn-soft btn-success" onclick={() => stage([f])}>Stage file</button>
          {/if}
          <button class="btn btn-ghost btn-xs" title="File history" onclick={() => navigate('filehistory', { path: f.path })}>▶</button>
        </div>
      {:else}
        <div class="pane-toolbar"></div>
      {/if}
      <div class="pane-scroll">
        {#if result.none}
          <Empty text="Select a file to see its changes" />
        {:else if result.loading}
          <Spinner />
        {:else if result.error}
          <ErrorBox message={result.error} />
        {:else if result.image}
          <div class="flex flex-wrap gap-4 p-4">
            {#each [['Before', imageBefore(result.f)], ['After', imageAfter(result.f)]] as [label, src] (label)}
              <div class="flex-1 min-w-52 text-center">
                <div class="text-xs opacity-60 mb-1">{label}</div>
                {#if src}<img class="checker max-w-full max-h-[70vh] mx-auto border border-base-300 rounded" {src} alt={label} />{:else}<div class="opacity-60">(none)</div>{/if}
              </div>
            {/each}
          </div>
        {:else if result.conflicted}
          {@const f = result.f}
          <div class="flex flex-wrap items-center gap-2 p-3">
            <span class="opacity-70">Conflict: {f.status} ({s?.conflicted.find((c) => c.path === f.path)?.kind || ''})</span>
            <div class="flex-1"></div>
            <button class="btn btn-sm" onclick={() => act('resolveConflict', { path: f.path, side: 'ours' }, { success: 'Used our version' })}>Whole file: ours</button>
            <button class="btn btn-sm" onclick={() => act('resolveConflict', { path: f.path, side: 'theirs' }, { success: 'Used their version' })}>Whole file: theirs</button>
            <button class="btn btn-sm" onclick={() => act('reveal', { path: f.path }, { refresh: false })}>Open in editor</button>
            <button class="btn btn-sm btn-primary" onclick={() => act('resolveConflict', { path: f.path }, { success: 'Marked resolved' })}>Mark resolved</button>
          </div>
          {#if result.content == null}
            <Empty text={result.binary ? 'Binary file — choose ours or theirs.' : result.missing ? 'File deleted on one side — choose a version.' : 'Cannot display file'} />
          {:else if parseConflicts(result.content)}
            {#key result.f.path + result.content}
              <ConflictEditor path={result.f.path} content={result.content} />
            {/key}
          {:else}
            <div class="px-3 pb-2 text-xs opacity-70">No conflict markers left in this file. Check it, then mark it resolved.</div>
            {#key conflictHtml}
              <div class="diffview diff-single conflict-view" use:scrollToMarker>
                <table class="diff-table">{@html conflictHtml}</table>
              </div>
            {/key}
          {/if}
        {:else if result.note && !result.diff}
          <Empty text={result.note} />
        {:else if result.submodule}
          {@const sm = result.submodule}
          <div class="p-4 flex flex-col gap-3" data-submodule-diff>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-lg">▣</span>
              <b>Submodule {sm.path}</b>
              {#if sm.dirty}<Badge kind="tag" title="Uncommitted changes inside the submodule">{sm.dirty} changed inside</Badge>{/if}
              <div class="flex-1"></div>
              <button class="btn btn-sm" onclick={() => navigate('modules')}>Submodules…</button>
              <button class="btn btn-sm btn-primary" onclick={() => openRepo(sm.abs)}>Open submodule</button>
            </div>
            <p class="text-sm opacity-70">A submodule is recorded as a single commit id. {sm.dirty ? 'It also has uncommitted changes of its own; open it to commit them there first.' : ''}</p>
            {#if sm.summary}<pre class="bg-base-200 rounded-box p-3 text-xs whitespace-pre-wrap">{sm.summary}</pre>{:else}<div class="text-sm opacity-60">The recorded commit did not change.</div>{/if}
          </div>
        {:else if result.lfs || lfsInfo}
          {@const li = lfsInfo || { newSize: result.lfs.size }}
          <div class="p-4 flex flex-col gap-2" data-lfs-diff>
            <div><b>Large file stored in Git LFS</b></div>
            <div class="text-sm opacity-70">
              Git keeps only a small pointer to it.
              {#if li.oldSize && li.newSize}Size {fmtBytes(li.oldSize)} → {fmtBytes(li.newSize)}.{:else if li.newSize}Size {fmtBytes(li.newSize)}.{/if}
            </div>
            <details class="text-xs"><summary class="cursor-pointer opacity-60">Pointer change</summary><DiffView diff={result.diff || ''} opts={{ path: result.f.path }} /></details>
          </div>
        {:else}
          <DiffView diff={result.diff} opts={diffOpts} bind:ctl />
        {/if}
      </div>
    </div>
  {/snippet}
</SplitPane>
