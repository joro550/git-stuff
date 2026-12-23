<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import DiffView from './DiffView.svelte';
  import ErrorBox from './ErrorBox.svelte';
  import Spinner from './Spinner.svelte';

  let { oldSha, newSha } = $props();
  let files = $state.raw(null);
  let active = $state(null);
  let diff = $state.raw(null);
  let error = $state(null);
  let requestId = 0;

  onMount(async () => {
    try {
      files = (await api('compare', { base: oldSha, head: newSha, direct: true })).files;
    } catch (err) {
      error = `Could not compare the saved revision: ${err.message}`;
    }
  });

  async function select(file) {
    const id = ++requestId;
    active = file.path;
    diff = null;
    error = null;
    try {
      const result = await api('commitFileDiff', { parent: oldSha, sha: newSha, path: file.path, oldPath: file.oldPath });
      if (id === requestId) diff = result.diff;
    } catch (err) {
      if (id === requestId) error = err.message;
    }
  }
</script>

<div class="flex flex-col gap-3">
  <p class="text-sm">Direct comparison of {oldSha.slice(0, 8)} → {newSha.slice(0, 8)}. Return to the PR diff to leave line comments.</p>
  {#if error}<ErrorBox message={error} />{/if}
  {#if !files && !error}<Spinner label="Comparing revisions…" />
  {:else if files}
    <div class="flex flex-wrap gap-1">
      {#each files as file (file.path)}<button class="btn btn-xs {active === file.path ? 'btn-primary' : ''}" onclick={() => select(file)}>{file.path}</button>
      {:else}<span class="text-sm opacity-60">No file changes.</span>{/each}
    </div>
    {#if active && diff == null && !error}<Spinner label="Loading diff…" />
    {:else if diff != null}<DiffView {diff} opts={{ path: active }} />{/if}
  {/if}
</div>
