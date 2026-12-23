<script>
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';
  import ReviewImpact from './ReviewImpact.svelte';

  let { repo, head, base, mergeBase, headMatches, baseMatches, files, onOpenDiff } = $props();
  let result = $state.raw(null);
  let error = $state(null);
  let loading = $state(false);
  let semantic = $state(false);
  const ready = $derived(!!head && !!base && !!mergeBase && headMatches && baseMatches);

  async function analyze() {
    if (!ready || loading) return;
    const selectedHead = head;
    const selectedBase = base;
    const selectedMergeBase = mergeBase;
    loading = true;
    error = null;
    result = null;
    semantic = false;
    try {
      const next = await api('prImpactMap', { head: selectedHead, base: selectedBase }, { repo });
      if (head !== selectedHead || base !== selectedBase || mergeBase !== selectedMergeBase || !ready || next.mergeBase !== selectedMergeBase) {
        throw new Error('The PR revisions changed; reload the review and analyze again.');
      }
      result = next;
    } catch (err) { error = err.message; }
    finally { loading = false; }
  }

  async function analyzeCallers() {
    const selectedHead = head;
    const selectedBase = base;
    if (!(await confirmDialog('Analyze symbol callers?', 'Language servers may run project tooling. Angular snapshots link installed dependencies, which that tooling can access or modify. Only analyze repositories you trust.', { confirmLabel: 'Analyze' }))) return;
    if (!ready || head !== selectedHead || base !== selectedBase) { error = 'The PR changed; reload and analyze it again.'; return; }
    semantic = true;
  }

  function openLocation(revision, file, line) {
    navigate('files', { rev: revision, path: file, ...(line ? { line } : {}) });
  }
</script>

{#snippet evidence(item)}
  <div class="text-xs opacity-80">
    {#if item.source}
      {#if item.revision === head && files.some((file) => file.path === item.source)}
        Changed: <button class="link break-all text-left" onclick={() => onOpenDiff(item.source)}>{item.source}</button>
      {:else}
        Changed: <button class="link break-all text-left" onclick={() => openLocation(item.revision, item.source)}>{item.source}</button>
      {/if}
      {#if item.revision !== head}<span class="text-warning"> (base revision)</span>{/if}
    {/if}
    {#each item.chain as edge, i (i)}
      <div><button class="link text-left break-all" onclick={() => openLocation(item.revision, edge.path, edge.line)}>{edge.path}:{edge.line}</button> {edge.kind === 'template' ? 'uses template' : edge.kind === 'style' ? 'uses style' : 'imports'} <code class="break-all">{edge.imports}</code></div>
    {/each}
  </div>
{/snippet}

<section class="p-3 border-b border-base-300 text-sm space-y-2" data-pr-impact-map>
  <div class="flex flex-wrap gap-2 items-center">
    <b>PR impact map</b>
    <button class="btn btn-xs btn-primary" disabled={!ready || loading} onclick={analyze}>{loading ? 'Mapping…' : result ? 'Remap' : 'Map impact'}</button>
  </div>
  {#if !ready}<p class="text-xs text-warning">Exact PR head and base commits must be available locally; refresh the PR first.</p>{/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#if result && ready}
    <p class="text-xs opacity-70">Inferred from relative JS/TS imports and static Angular template/style links at <code>{head.slice(0, 12)}</code>, up to four levels. File dependencies are not necessarily callers. Angular routes and JSX/TSX components are candidates, not proof of runtime impact.</p>
    <details>
      <summary class="cursor-pointer">Dependent files ({result.importers.length})</summary>
      <div class="space-y-2 max-h-64 overflow-auto">
        {#each result.importers as item, i (i)}
          <div class="border-t border-base-300 pt-1">
            <button class="link text-xs text-left break-all" onclick={() => openLocation(item.revision, item.path, item.chain.at(-1)?.line)}>{item.path}</button>
            {@render evidence(item)}
          </div>
        {:else}<p class="text-xs opacity-70">No dependent files found within the scan.</p>{/each}
      </div>
    </details>
    <details>
      <summary class="cursor-pointer">Components ({result.components.length})</summary>
      <div class="space-y-2 max-h-64 overflow-auto">
        {#each result.components as item, i (i)}
          <div class="border-t border-base-300 pt-1">
            <button class="link text-xs text-left break-all" onclick={() => openLocation(item.revision, item.path, item.line)}>{item.name} — {item.path}:{item.line}</button>
            <span class="text-xs opacity-70"> · {item.kind}</span>
            {@render evidence(item)}
          </div>
        {:else}<p class="text-xs opacity-70">No component candidates found within the scan.</p>{/each}
      </div>
    </details>
    <details>
      <summary class="cursor-pointer">Angular routes ({result.routes.length})</summary>
      <div class="space-y-2 max-h-64 overflow-auto">
        {#each result.routes as item, i (i)}
          <div class="border-t border-base-300 pt-1">
            <button class="link text-xs text-left break-all" onclick={() => openLocation(item.revision, item.path, item.line)}>{item.name} — {item.path}:{item.line}</button>
            <p class="text-xs opacity-70">Candidate via {item.via}{#if item.component} · {item.component}{/if}</p>
            {@render evidence(item)}
          </div>
        {:else}<p class="text-xs opacity-70">No static Angular route candidates found within the scan.</p>{/each}
      </div>
    </details>
    <details>
      <summary class="cursor-pointer">Suggested tests ({result.tests.length})</summary>
      <div class="space-y-2 max-h-64 overflow-auto">
        {#each result.tests as item, i (i)}
          <div class="border-t border-base-300 pt-1">
            <button class="link text-xs text-left break-all" onclick={() => openLocation(item.revision, item.path, item.chain.at(-1)?.line)}>{item.path}</button>
            <span class="text-xs opacity-70"> · {item.reason}</span>
            {@render evidence(item)}
          </div>
        {:else}<p class="text-xs opacity-70">No suggested tests found.</p>{/each}
      </div>
      <p class="text-xs opacity-70">Import and filename matches are suggestions, not coverage or test results.</p>
    </details>
    {#if result.notices.length}
      <details><summary class="cursor-pointer text-warning">Limitations ({result.notices.length})</summary>{#each result.notices as notice, i (i)}<p class="text-xs">{notice}</p>{/each}</details>
    {/if}
    {#if !semantic}
      <button class="btn btn-xs" onclick={analyzeCallers}>Analyze symbol callers…</button>
      <p class="text-xs opacity-70">Optional language-server analysis finds direct callers and potential tests for changed methods.</p>
    {:else}
      <details open>
        <summary class="cursor-pointer font-semibold">Changed symbol callers</summary>
        <ReviewImpact {files} {head} base={mergeBase} close={() => {}} />
      </details>
    {/if}
  {/if}
</section>
