<script>
  import { api, act } from '../lib/api.js';
  import { app, prefs, setPref } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { fmtDate, relTime, linkify } from '../lib/format.js';
  import { checkout, createBranch, commitMenuItems } from '../lib/actions.js';
  import Avatar from './Avatar.svelte';
  import Badge from './Badge.svelte';
  import RefBadges from './RefBadges.svelte';
  import Segmented from './Segmented.svelte';
  import Toggle from './Toggle.svelte';
  import FileDiffRow from './FileDiffRow.svelte';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { sha, onSelectCommit = undefined } = $props();
  let c = $state.raw(null);
  let error = $state(null);
  let contains = $state.raw(null);
  let containsState = $state('idle');
  let opens = $state({});
  let mode = $state(prefs('diffMode', 'unified'));
  let ignoreWs = $state(prefs('ignoreWs', false));

  $effect(() => {
    const s = sha;
    c = null;
    error = null;
    contains = null;
    containsState = 'idle';
    opens = {};
    api('commitDetails', { sha: s }).then(
      (r) => {
        if (s !== sha) return;
        c = r;
        // Auto-expand when the commit touches only a few files.
        if (r.files.length <= 3) opens = Object.fromEntries(r.files.map((f) => [f.path, true]));
      },
      (e) => { if (s === sha) error = e.message; },
    );
  });

  const subject = $derived(c ? c.message.split('\n')[0] : '');
  const body = $derived(c ? c.message.split('\n').slice(1).join('\n').trim() : '');
  const totalAdd = $derived(c ? c.files.reduce((s, f) => s + (f.added || 0), 0) : 0);
  const totalDel = $derived(c ? c.files.reduce((s, f) => s + (f.deleted || 0), 0) : 0);

  async function loadContains() {
    containsState = 'loading';
    try {
      contains = await api('commitBranches', { sha: c.sha });
      containsState = 'done';
    } catch (e) {
      contains = { error: e.message };
      containsState = 'done';
    }
  }

  function fileMenu(e, f) {
    contextMenu(e, [
      { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f.path }) },
      { label: 'View file at this commit', disabled: f.status === 'D', onClick: () => navigate('files', { rev: c.sha, path: f.path }) },
      { label: 'Blame at this commit', disabled: f.status === 'D', onClick: () => navigate('files', { rev: c.sha, path: f.path, blame: '1' }) },
      { label: 'Copy path', onClick: () => copyText(f.path) },
    ]);
  }

  const setAll = (v) => (opens = Object.fromEntries(c.files.map((f) => [f.path, v])));
</script>

{#if error}
  <ErrorBox message={error} />
{:else if !c}
  <Spinner />
{:else}
  <div class="pb-10">
    <div class="flex flex-col gap-3 px-4 py-4 border-b border-base-300">
      <h2 class="text-base font-semibold break-words">{subject}</h2>
      {#if c.refs.length}<div class="flex flex-wrap gap-1"><RefBadges refs={c.refs} head={app.overview?.status.branch.head} /></div>{/if}
      {#if body}<pre class="whitespace-pre-wrap break-words font-sans text-[13px] bg-base-200 border border-base-300 rounded-box p-3">{@html linkify(body)}</pre>{/if}
      <div class="flex items-center gap-3">
        <Avatar name={c.author} email={c.email} size="w-9" />
        <div>
          <b>{c.author}</b> <span class="text-xs opacity-60">&lt;{c.email}&gt;</span>
          <div class="text-xs opacity-60" title={c.date}>authored {fmtDate(c.date)} ({relTime(c.date)})</div>
          {#if c.committer !== c.author || c.committerEmail !== c.email}
            <div class="text-xs opacity-60">committed by {c.committer} {fmtDate(c.committerDate)}</div>
          {/if}
        </div>
      </div>
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 items-baseline text-xs">
        <span class="opacity-60">SHA</span>
        <button class="sha text-left break-all hover:underline" title="Copy" onclick={() => copyText(c.sha)}>{c.sha}</button>
        <span class="opacity-60">{c.parents.length > 1 ? 'Parents' : 'Parent'}</span>
        <span class="flex gap-2">
          {#each c.parents as p (p)}
            <button class="sha hover:underline" title="Go to parent" onclick={() => onSelectCommit?.(p)}>{p.slice(0, 7)}</button>
          {:else}
            <span class="opacity-60">none (root commit)</span>
          {/each}
        </span>
        {#if c.signature}
          <span class="opacity-60">Signature</span>
          <span>{c.signature.status === 'G' ? '✔ good' : c.signature.status} {c.signature.signer || ''}</span>
        {/if}
      </div>
      <div class="text-xs">
        {#if containsState === 'idle'}
          <button class="link link-primary" onclick={loadContains}>Show branches & tags containing this commit</button>
        {:else if containsState === 'loading'}
          <Spinner />
        {:else if contains.error}
          <span class="text-error">{contains.error}</span>
        {:else if contains.local.length || contains.remote.length || contains.tags.length}
          <div class="flex flex-wrap gap-1">
            {#each contains.local as b (b)}<Badge kind="branch">{b}</Badge>{/each}
            {#each contains.remote as b (b)}<Badge kind="remote">{b}</Badge>{/each}
            {#each contains.tags as t (t)}<Badge kind="tag">{t}</Badge>{/each}
          </div>
        {:else}
          <span class="opacity-60">Not contained in any branch or tag (dangling)</span>
        {/if}
      </div>
      <div class="flex flex-wrap gap-1">
        <button class="btn btn-sm" onclick={() => checkout(c.sha, { detach: true })}>Checkout</button>
        <button class="btn btn-sm" onclick={() => createBranch(c.sha)}>Branch…</button>
        <button class="btn btn-sm" onclick={() => navigate('docker', { rev: c.sha })}>Run in Docker</button>
        <button class="btn btn-sm" onclick={() => act('cherryPick', { shas: [c.sha], mainline: c.parents.length > 1 ? 1 : undefined }, { success: 'Cherry-picked' })}>Cherry-pick</button>
        <button class="btn btn-sm" onclick={(e) => contextMenu(e, commitMenuItems(c, navigate))}>More ▾</button>
      </div>
    </div>
    <div class="pane-toolbar sticky top-0 z-[2]">
      <b>{c.files.length} file{c.files.length === 1 ? '' : 's'} changed</b>
      <span class="text-xs text-success">+{totalAdd}</span><span class="text-xs text-error">−{totalDel}</span>
      {#if c.parents.length > 1}<span class="text-xs opacity-60">(vs first parent)</span>{/if}
      <div class="flex-1"></div>
      <Segmented options={[['unified', 'Unified'], ['split', 'Split']]} bind:value={mode} onchange={(m) => setPref('diffMode', m)} />
      <Toggle label="Ignore ws" bind:checked={ignoreWs} onchange={(v) => setPref('ignoreWs', v)} />
      <button class="btn btn-xs btn-ghost" onclick={() => setAll(true)}>Expand all</button>
      <button class="btn btn-xs btn-ghost" onclick={() => setAll(false)}>Collapse all</button>
    </div>
    {#each c.files as f (f.path)}
      <FileDiffRow
        {f}
        {mode}
        {ignoreWs}
        bind:open={opens[f.path]}
        oncontextmenu={(e) => fileMenu(e, f)}
        load={(ws) => api('commitFileDiff', { sha: c.sha, parent: c.parents[0], path: f.path, oldPath: f.oldPath, ignoreWs: ws }).then((r) => r.diff)} />
    {/each}
  </div>
{/if}
