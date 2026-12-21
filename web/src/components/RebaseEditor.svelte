<script>
  import { toast } from '../lib/ui.svelte.js';
  import Check from './Check.svelte';

  let { commits, autostash = true, close } = $props();
  const ACTIONS = [['pick', 'Pick'], ['reword', 'Reword'], ['edit', 'Edit (stop)'], ['squash', 'Squash'], ['fixup', 'Fixup'], ['drop', 'Drop']];
  let items = $state(commits.map((c) => ({ sha: c.sha, short: c.short, subject: c.subject, author: c.author, action: 'pick', message: c.subject })));
  let stash = $state(autostash);
  let dragIdx = $state(null);

  function swap(i, j) {
    [items[i], items[j]] = [items[j], items[i]];
  }

  function drop(idx) {
    if (dragIdx == null || dragIdx === idx) return;
    const [moved] = items.splice(dragIdx, 1);
    items.splice(idx, 0, moved);
    dragIdx = null;
  }

  function start() {
    const first = items.find((i) => i.action !== 'drop');
    if (first && (first.action === 'squash' || first.action === 'fixup')) {
      toast('The first commit cannot be squashed/fixup — there is nothing above it.', 'error');
      return;
    }
    close({ items: $state.snapshot(items), autostash: stash });
  }
</script>

<p class="text-xs opacity-60">Oldest commit at the top. Squash/fixup meld a commit into the one above it. Drag rows to reorder.</p>
<div class="flex flex-col gap-1 max-h-[50vh] overflow-auto">
  {#each items as it, idx (it.sha)}
    <div
      class="rebase-row act-{it.action} {dragIdx === idx ? 'dragging' : ''}"
      draggable="true"
      ondragstart={() => (dragIdx = idx)}
      ondragend={() => (dragIdx = null)}
      ondragover={(e) => e.preventDefault()}
      ondrop={(e) => { e.preventDefault(); drop(idx); }}>
      <span class="cursor-grab opacity-40" title="Drag to reorder">⋮⋮</span>
      <select class="select select-xs w-28" bind:value={it.action}>
        {#each ACTIONS as [v, l] (v)}<option value={v}>{l}</option>{/each}
      </select>
      <code class="sha">{it.short}</code>
      {#if it.action === 'reword'}
        <input class="input input-xs flex-1" bind:value={it.message} />
      {:else}
        <span class="flex-1 truncate {it.action === 'drop' ? 'line-through opacity-60' : ''}">{it.subject}</span>
      {/if}
      <span class="text-xs opacity-60 whitespace-nowrap">{it.author}</span>
      <button class="btn btn-ghost btn-xs" title="Move up" disabled={idx === 0} onclick={() => swap(idx - 1, idx)}>↑</button>
      <button class="btn btn-ghost btn-xs" title="Move down" disabled={idx === items.length - 1} onclick={() => swap(idx + 1, idx)}>↓</button>
    </div>
  {/each}
</div>
<Check label="Auto-stash local changes" bind:checked={stash} />
<div class="modal-action mt-2">
  <button class="btn btn-sm" onclick={() => close(null)}>Cancel</button>
  <button class="btn btn-sm btn-primary" onclick={start}>Start rebase</button>
</div>
