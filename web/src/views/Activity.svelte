<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { copyText, confirmDialog } from '../lib/ui.svelte.js';
  import { undoLast } from '../lib/undo.js';
  import { relTime } from '../lib/format.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  const quote = (a) => (/[\s"'$`\\]/.test(a) || a === '' ? `"${a.replace(/(["\\$`])/g, '\\$1')}"` : a);
  let entries = $state.raw(null);
  let error = $state(null);
  let open = $state({});
  let undos = $state.raw(null);

  async function load() {
    try {
      [entries, undos] = await Promise.all([api('activity').then((r) => r.entries), api('undoList')]);
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  async function clear() {
    await api('clearActivity');
    load();
  }

  async function forgetUndo() {
    if (!(await confirmDialog('Clear undo history?', 'Operations done so far can no longer be undone from gitstuff (the reflog still has them).', { confirmLabel: 'Clear' }))) return;
    await api('undoClear');
    load();
  }
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Activity</b>
    <span class="text-xs opacity-60">Git commands executed by gitstuff that changed something (or failed).</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={clear}>Clear</button>
  </div>
  <div class="pane-scroll">
    {#if undos?.entries.length}
      <div class="m-3 card card-border bg-base-200">
        <div class="card-body p-3 gap-1">
          <div class="flex items-center gap-2">
            <h3 class="font-semibold flex-1">Undo history <span class="text-xs font-normal opacity-60">newest first · undo one step at a time with Ctrl+Z</span></h3>
            <button class="btn btn-ghost btn-xs" onclick={forgetUndo}>Clear</button>
          </div>
          {#each undos.entries.slice(0, 15) as u, i (u.id)}
            <div class="flex items-center gap-2 text-sm {i ? 'opacity-60' : ''}">
              <span class="flex-1 truncate">{u.label}</span>
              <span class="text-xs opacity-60">{relTime(u.time)}</span>
              {#if i === 0}<button class="btn btn-xs btn-primary" onclick={() => undoLast(u.id)}>↶ Undo</button>{/if}
            </div>
          {/each}
          {#if undos.pending}<div class="text-xs text-warning">Paused: {undos.pending.label} (undoable once it finishes)</div>{/if}
        </div>
      </div>
    {/if}
    {#if error}
      <ErrorBox message={error} />
    {:else if !entries}
      <Spinner />
    {:else}
      {#each entries as e (e.id)}
        {@const cmd = 'git ' + e.args.map(quote).join(' ')}
        <div class="border-b border-base-300">
          <div class="lrow border-0" role="button" tabindex="-1" onclick={() => (open[e.id] = !open[e.id])}>
            {#if e.code}<Badge kind="danger">exit {e.code}</Badge>{:else}<Badge kind="branch">ok</Badge>{/if}
            <code class="flex-1 min-w-0 truncate {e.code ? 'text-error' : ''}" title={cmd}>{cmd}</code>
            <span class="text-xs opacity-60 whitespace-nowrap">{e.ms} ms · {relTime(e.time)}</span>
            <button class="btn btn-ghost btn-xs" title="Copy command" onclick={(ev) => { ev.stopPropagation(); copyText(cmd); }}>⧉</button>
          </div>
          {#if open[e.id]}
            <div class="px-3 pb-2 flex flex-col gap-1">
              {#if e.stdout}<pre class="bg-base-200 rounded-box p-2 whitespace-pre-wrap max-h-60 overflow-auto">{e.stdout}</pre>{/if}
              {#if e.stderr}<pre class="bg-base-200 rounded-box p-2 whitespace-pre-wrap max-h-60 overflow-auto {e.code ? 'text-error' : ''}">{e.stderr}</pre>{/if}
            </div>
          {/if}
        </div>
      {:else}
        <Empty text="Nothing yet" />
      {/each}
    {/if}
  </div>
</div>
