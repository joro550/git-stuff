<script>
  // Shows, before a merge / rebase / stack sync, which files would conflict.
  // method: predictMerge | predictRebase | predictStack
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';

  let { method, params, what = 'this' } = $props();
  let state = $state({ loading: true });

  onMount(async () => {
    try {
      const r = await api(method, params);
      if (r.unsupported) state = { unsupported: true };
      else if (r.steps) {
        const pending = r.steps.filter((s) => !s.upToDate);
        state = { steps: pending, conflicts: pending.filter((s) => s.conflicts?.length) };
      } else state = { files: r.conflicts || [] };
    } catch (err) {
      state = { error: err.message };
    }
  });
</script>

<div data-conflict-preview class="text-sm">
  {#if state.loading}
    <div class="flex items-center gap-2 opacity-60"><span class="loading loading-spinner loading-xs"></span> Checking for conflicts…</div>
  {:else if state.unsupported}
    <div class="opacity-60">Conflict preview needs git 2.40 or newer.</div>
  {:else if state.error}
    <div class="opacity-60">Could not check for conflicts: {state.error}</div>
  {:else if state.files}
    {#if state.files.length}
      <div role="alert" class="warn-box">
        <span class="font-semibold">⚠ {what} will stop with conflicts in {state.files.length} file{state.files.length === 1 ? '' : 's'}:</span>
        <ul class="list-disc pl-5 font-mono text-xs max-h-32 overflow-auto">{#each state.files as f (f)}<li>{f}</li>{/each}</ul>
      </div>
    {:else}
      <div class="text-success">✓ No conflicts expected.</div>
    {/if}
  {:else if state.steps}
    {#if state.conflicts.length}
      <div role="alert" class="warn-box">
        <span class="font-semibold">⚠ Expected conflicts:</span>
        <ul class="pl-1 text-xs max-h-40 overflow-auto">
          {#each state.conflicts as s (s.branch)}
            <li><span class="font-mono font-semibold">{s.branch}</span> ← {s.parent}: <span class="font-mono">{s.conflicts.join(', ')}</span></li>
          {/each}
        </ul>
        {#if state.steps.some((s) => s.unknown)}
          <span class="text-xs opacity-70">Branches above a conflict can only be checked once it is resolved.</span>
        {/if}
      </div>
    {:else if state.steps.length}
      <div class="text-success">✓ No conflicts expected.</div>
    {/if}
  {/if}
</div>

<style>
  .warn-box {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius-box);
    border: 1px solid color-mix(in oklab, var(--color-warning) 40%, transparent);
    background: color-mix(in oklab, var(--color-warning) 10%, transparent);
    color: var(--color-warning);
  }
</style>
