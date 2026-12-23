<script>
  import { api } from '../lib/api.js';
  import CodeInsights from './CodeInsights.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { repo, path, head, base, oldPath = null } = $props();
  let content = $state(null);
  let error = $state(null);
  let loading = $state(false);

  async function load() {
    loading = true;
    error = null;
    try {
      const file = await api('fileAt', { rev: head, path }, { repo });
      if (typeof file.content !== 'string') throw new Error('This file is unavailable as text at the PR head');
      content = file.content;
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
    }
  }
</script>

<div class="border-b border-base-300">
  {#if content !== null}
    <CodeInsights {repo} {path} {content} revision={head} baseRevision={base} basePath={oldPath} />
  {:else}
    <div class="p-2 text-xs">
      <button class="btn btn-xs" disabled={loading} onclick={load}>{loading ? 'Loading…' : 'Analyze changed code'}</button>
      {#if error}<ErrorBox message={error} />{/if}
    </div>
  {/if}
</div>
