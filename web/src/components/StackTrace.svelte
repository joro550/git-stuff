<script>
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { revision, close } = $props();
  const repo = app.repo;
  let trace = $state('');
  let buildDir = $state('');
  let result = $state.raw(null);
  let error = $state(null);
  let loading = $state(false);

  async function resolve() {
    if (!trace.trim() || loading) return;
    loading = true;
    result = null;
    error = null;
    try {
      result = await api('resolveStackTrace', { rev: revision, trace, buildDir: buildDir.trim() }, { repo });
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
    }
  }

  function open(target) {
    if (app.repo !== repo) { error = 'The repository changed; reopen the stack trace tool.'; return; }
    close();
    navigate('files', { rev: result.revision, path: target.path, line: target.line });
  }
</script>

<div class="space-y-2 text-sm">
  <p>Resolve JavaScript/Node, .NET and Python frames at {revision}. Only local files and source maps are read; URLs are never fetched. Suffix matches are approximate.</p>
  <label class="block">Build directory for browser URLs (relative to repository root, optional)
    <input class="input input-sm w-full" placeholder="dist" bind:value={buildDir} />
  </label>
  <textarea class="textarea w-full font-mono" rows="8" aria-label="Stack trace" placeholder="Paste a stack trace…" bind:value={trace}></textarea>
  <button class="btn btn-sm" disabled={!trace.trim() || loading} onclick={resolve}>{loading ? 'Resolving…' : 'Resolve stack trace'}</button>
  {#if error}<ErrorBox message={error} />{/if}
  {#if result}
    {#each result.notices as notice}<p>{notice}</p>{/each}
    <div class="max-h-80 overflow-auto bg-base-200 rounded-box p-2 font-mono text-xs">
      {#each result.lines as line, i (i)}
        <div class="whitespace-pre-wrap break-all">
          {#if line.target}<button class="link text-left whitespace-pre-wrap break-all" onclick={() => open(line.target)}>{line.raw}</button>
            <span> → {line.target.path}:{line.target.line}:{line.target.column}{line.mapped ? ' (source map)' : ''}</span>
          {:else}{line.raw}{/if}
          {#if line.note}<div class="text-warning">{line.note}</div>{/if}
        </div>
      {/each}
    </div>
  {/if}
</div>
