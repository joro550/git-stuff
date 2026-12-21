<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { copyText } from '../lib/ui.svelte.js';
  import { relTime } from '../lib/format.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  const quote = (a) => (/[\s"'$`\\]/.test(a) || a === '' ? `"${a.replace(/(["\\$`])/g, '\\$1')}"` : a);
  let entries = $state.raw(null);
  let error = $state(null);
  let open = $state({});

  async function load() {
    try {
      entries = (await api('activity')).entries;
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
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Activity</b>
    <span class="text-xs opacity-60">Git commands executed by gitstuff that changed something (or failed).</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={clear}>Clear</button>
  </div>
  <div class="pane-scroll">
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
