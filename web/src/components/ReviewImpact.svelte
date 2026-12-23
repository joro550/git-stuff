<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { changedSymbols } from '../lib/review-impact.js';
  import ErrorBox from './ErrorBox.svelte';

  let { files, head, base, close } = $props();
  let results = $state.raw([]);
  let notices = $state.raw([]);
  let loading = $state(true);
  let error = $state(null);
  let cancelled = false;
  const maxFiles = 20;
  const maxSymbols = 10;

  onMount(() => {
    run();
    return () => { cancelled = true; };
  });

  async function run() {
    let remaining = maxSymbols;
    const notes = [];
    try {
      const candidates = files.filter((f) => /\.(?:[cm]?[jt]sx?|py|cs|html)$/i.test(f.path));
      if (candidates.length < files.length) notes.push(`${files.length - candidates.length} unsupported files were not analyzed.`);
      if (candidates.length > maxFiles) notes.push(`Only the first ${maxFiles} supported files were examined.`);
      for (const file of candidates.slice(0, maxFiles)) {
        if (cancelled) return;
        if (remaining <= 0) { notes.push(`Only the first ${maxSymbols} changed methods or functions were analyzed.`); break; }
        try {
          const [contents, diff] = await Promise.all([
            api('fileAt', { rev: head, path: file.path }),
            api('commitFileDiff', { sha: head, parent: base, path: file.path, oldPath: file.oldPath, context: 0 }),
          ]);
          if (cancelled) return;
          if (contents.content == null) { notes.push(`${file.path}: file is deleted, binary, unavailable or too large.`); continue; }
          const changes = changedSymbols(diff.diff, []);
          if (changes.hasRemoved) notes.push(`${file.path}: removed-only code may not map to a symbol in the head revision.`);
          if (!changes.hasAdded) continue;
          const outline = await api('symbolReferences', { rev: head, path: file.path, content: contents.content, operation: 'outline' });
          if (outline.truncated) notes.push(`${file.path}: outline was truncated.`);
          const changed = changedSymbols(diff.diff, outline.symbols);
          for (const symbol of changed.symbols) {
            if (cancelled) return;
            if (remaining <= 0) { notes.push(`Only the first ${maxSymbols} changed methods or functions were analyzed.`); break; }
            remaining--;
            const params = { rev: head, path: file.path, content: contents.content, line: symbol.line, column: symbol.column };
            const item = { ...symbol, path: file.path, count: null, tests: null, truncated: false, warnings: [] };
            try {
              const refs = await api('symbolReferences', { ...params, operation: 'references' });
              item.count = refs.references.length;
              item.truncated = refs.truncated;
              if (refs.truncated || refs.outside) item.warnings.push(`References may be incomplete${refs.outside ? `; ${refs.outside} outside the snapshot` : ''}.`);
              if (refs.scope) item.warnings.push(refs.scope);
            } catch (err) {
              item.warnings.push(`References unavailable: ${err.message}`);
            }
            try {
              const tests = await api('symbolReferences', { ...params, operation: 'tests' });
              item.tests = tests.references;
              if (tests.truncated || tests.outside) item.warnings.push('Potential tests may be incomplete.');
            } catch (err) {
              item.warnings.push(`Potential tests unavailable: ${err.message}`);
            }
            results = [...results, item];
          }
        } catch (err) {
          notes.push(`${file.path}: ${err.message}`);
        }
      }
      if (!candidates.length) notes.push('No supported source files were found in this PR.');
      notices = notes;
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
    }
  }
</script>

<div class="text-sm space-y-3">
  <p>Approximate impact at {head.slice(0, 12)}. Only methods or functions containing added lines are analyzed; tests are inferred from names and references, not coverage.</p>
  {#if loading}<p>Analyzing changed symbols…</p>{/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#each results as item, i (i)}
    <div class="border border-base-300 rounded-box p-2">
      <button class="link font-semibold" onclick={() => { close(); navigate('files', { rev: head, path: item.path, line: item.line }); }}>{item.name} — {item.path}:{item.line}</button>
      <p>{item.count == null ? 'References unavailable' : `${item.truncated ? 'At least ' : ''}${item.count} references`}; {item.tests == null ? 'potential tests unavailable' : `${item.tests.length} potential test locations`}</p>
      {#each item.tests || [] as test, j (j)}<div><button class="link text-xs" onclick={() => { close(); navigate('files', { rev: head, path: test.path, line: test.line }); }}>{test.path}:{test.line}</button></div>{/each}
      {#each item.warnings as warning, j (j)}<p class="text-xs opacity-70">{warning}</p>{/each}
    </div>
  {:else}
    {#if !loading && !error}<p>No changed methods or functions were identified.</p>{/if}
  {/each}
  {#if notices.length}<details><summary>Limitations and skipped files ({notices.length})</summary><ul class="text-xs">{#each notices as note, i (i)}<li>{note}</li>{/each}</ul></details>{/if}
</div>
