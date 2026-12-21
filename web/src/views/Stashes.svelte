<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app, useRefresh } from '../lib/state.svelte.js';
  import { contextMenu, formDialog, confirmDialog } from '../lib/ui.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';
  import SplitPane from '../components/SplitPane.svelte';
  import FileDiffRow from '../components/FileDiffRow.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  let stashes = $state.raw(null);
  let error = $state(null);
  let selected = $state.raw(null);
  let files = $state.raw(null);
  let filesError = $state(null);
  let opens = $state({});

  async function load() {
    try {
      stashes = (await api('stashes')).stashes;
      error = null;
      if (selected && !stashes.some((s) => s.sha === selected.sha)) selected = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(() => {
    load();
    if (params.new) newStash();
  });
  useRefresh(load);

  async function select(s) {
    selected = s;
    files = null;
    filesError = null;
    opens = {};
    try {
      const r = await api('stashFiles', { ref: s.ref });
      if (selected !== s) return;
      files = r.files;
      if (r.files.length <= 3) opens = Object.fromEntries(r.files.map((f) => [f.path, true]));
    } catch (err) {
      filesError = err.message;
    }
  }

  const apply = (s, pop) => act('stashApply', { ref: s.ref, pop }, { success: pop ? 'Stash popped' : 'Stash applied' });
  const title = (s) => s.message.replace(/^(WIP on|On) [^:]+: /, '') || s.message;
  const branchOf = (s) => s.message.match(/^(?:WIP on|On) ([^:]+):/)?.[1] || '';

  async function drop(s) {
    if (await confirmDialog(`Drop ${s.ref}?`, s.message, { danger: true, confirmLabel: 'Drop' })) act('stashDrop', { ref: s.ref }, { success: 'Stash dropped' });
  }

  async function clearAll() {
    if (!stashes?.length) return;
    if (await confirmDialog('Drop ALL stashes?', `${stashes.length} stash(es) will be deleted.`, { danger: true, confirmLabel: 'Clear all' })) act('stashClear', {}, { success: 'All stashes dropped' });
  }

  async function newStash() {
    const s = app.overview?.status;
    const v = await formDialog('Stash changes', [
      { name: 'message', label: 'Message (optional)' },
      { name: 'untracked', label: 'Include untracked files', type: 'checkbox', value: true },
      { name: 'keepIndex', label: 'Keep staged changes in the working tree (--keep-index)', type: 'checkbox' },
      { name: 'staged', label: 'Only stash staged changes (--staged)', type: 'checkbox' },
    ], { confirmLabel: 'Stash', intro: s ? `${s.staged.length} staged, ${s.unstaged.length} unstaged, ${s.untracked.length} untracked.` : '' });
    if (v) act('stashSave', v, { success: 'Changes stashed' });
  }

  function menu(s) {
    return [
      { header: s.ref },
      { label: 'Apply', onClick: () => apply(s, false) },
      { label: 'Apply (restore staged state too)', onClick: () => act('stashApply', { ref: s.ref, index: true }, { success: 'Stash applied' }) },
      { label: 'Pop', onClick: () => apply(s, true) },
      { label: 'Create branch from stash…', onClick: async () => {
        const v = await formDialog('Branch from stash', [{ name: 'name', label: 'Branch name' }], { confirmLabel: 'Create', intro: 'Checks out a new branch at the commit the stash was made on, applies the stash and drops it.' });
        if (v?.name.trim()) act('stashBranch', { ref: s.ref, name: v.name.trim() }, { success: `Created ${v.name}` });
      } },
      '-',
      { label: 'Drop…', danger: true, onClick: () => drop(s) },
    ];
  }
</script>

<SplitPane key="stashes" initial={380}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar">
        <b>Stashes</b>
        <div class="flex-1"></div>
        <button class="btn btn-xs btn-ghost text-error" onclick={clearAll}>Clear all</button>
        <button class="btn btn-xs btn-primary" onclick={newStash}>+ Stash changes</button>
      </div>
      <div class="pane-scroll">
        {#if error}
          <ErrorBox message={error} />
        {:else if !stashes}
          <Spinner />
        {:else}
          {#each stashes as s (s.sha)}
            <div class="lrow {selected?.sha === s.sha ? 'active' : ''}" role="button" tabindex="-1" onclick={() => select(s)} oncontextmenu={(e) => contextMenu(e, menu(s))}>
              <div class="flex-1 min-w-0">
                <div class="truncate">{title(s)}</div>
                <div class="text-xs opacity-60"><code>{s.ref}</code> · {branchOf(s)} · {relTime(s.date)}{s.hasUntracked ? ' · +untracked' : ''}</div>
              </div>
              <div class="row-actions">
                <button class="btn btn-xs" title="Apply and keep stash" onclick={(e) => { e.stopPropagation(); apply(s, false); }}>Apply</button>
                <button class="btn btn-xs" title="Apply and drop stash" onclick={(e) => { e.stopPropagation(); apply(s, true); }}>Pop</button>
              </div>
            </div>
          {:else}
            <Empty text="No stashes" sub="Stash lets you shelve changes and come back to them later." />
          {/each}
        {/if}
      </div>
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane-scroll">
      {#if !selected}
        <Empty text="Select a stash" />
      {:else}
        <div class="flex flex-col gap-2 p-4 border-b border-base-300">
          <h2 class="text-base font-semibold">{selected.message}</h2>
          <div class="text-xs opacity-60">{selected.ref} · {fmtDate(selected.date)}</div>
          <div class="flex gap-1">
            <button class="btn btn-sm btn-primary" onclick={() => apply(selected, true)}>Pop</button>
            <button class="btn btn-sm" onclick={() => apply(selected, false)}>Apply</button>
            <button class="btn btn-sm btn-ghost text-error" onclick={() => drop(selected)}>Drop</button>
          </div>
        </div>
        {#if filesError}
          <ErrorBox message={filesError} />
        {:else if !files}
          <Spinner />
        {:else}
          {#each files as f (f.path + (f.untracked ? ':u' : ''))}
            <FileDiffRow {f} bind:open={opens[f.path]}
              load={(ws) => api('stashFileDiff', { ref: selected.ref, path: f.path, oldPath: f.oldPath, untracked: f.untracked, ignoreWs: ws }).then((r) => r.diff)} />
          {/each}
        {/if}
      {/if}
    </div>
  {/snippet}
</SplitPane>
