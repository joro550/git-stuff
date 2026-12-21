<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import Badge from './Badge.svelte';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { start = undefined, selectLabel = 'Open this folder', close } = $props();
  let cur = $state(null);
  let input = $state('');
  let loading = $state(true);
  let error = $state(null);

  async function load(p) {
    loading = true;
    error = null;
    try {
      cur = await api('listDir', { path: p }, { repo: null });
      input = cur.path;
    } catch (err) {
      error = err.message;
    }
    loading = false;
  }

  onMount(() => load(start));
</script>

<div class="join w-full">
  <input class="input input-sm join-item flex-1" bind:value={input}
    onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); load(input); } }} />
  <button class="btn btn-sm join-item" onclick={() => load(input)}>Go</button>
</div>
{#if cur}
  <div class="flex flex-wrap gap-1">
    <button class="btn btn-xs" onclick={() => load(cur.home)}>⌂ Home</button>
    {#each cur.drives as d (d)}<button class="btn btn-xs" onclick={() => load(d)}>{d}</button>{/each}
  </div>
{/if}
<ul class="menu menu-sm w-full flex-nowrap h-[50vh] overflow-auto bg-base-100 rounded-box border border-base-300">
  {#if loading}
    <Spinner />
  {:else if error}
    <ErrorBox message={error} />
  {:else if cur}
    {#if cur.parent}<li><button onclick={() => load(cur.parent)}>📁 ..</button></li>{/if}
    {#each cur.dirs as d (d.path)}
      <li>
        <button class={d.isRepo ? 'font-semibold' : ''} title={d.path} onclick={() => load(d.path)}>
          {#if d.isRepo}<span class="text-primary">◆</span>{:else}📁{/if}
          <span class="flex-1 truncate text-left">{d.name}</span>
          {#if d.isRepo}
            <Badge kind="branch">git</Badge>
            <span role="button" tabindex="-1" class="btn btn-xs btn-primary" onclick={(e) => { e.stopPropagation(); close(d.path); }}>Open</span>
          {/if}
        </button>
      </li>
    {:else}
      <li class="p-3 opacity-60">No sub-folders</li>
    {/each}
  {/if}
</ul>
<div class="modal-action mt-2">
  <button class="btn btn-sm" onclick={() => close(null)}>Cancel</button>
  <button class="btn btn-sm btn-primary" onclick={() => close(cur?.path || input)}>{selectLabel}</button>
</div>
