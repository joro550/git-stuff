<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { changedSymbols, addedLineCoverage } from '../lib/review-impact.js';
  import { formDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { files, head, base, close } = $props();
  let results = $state.raw([]);
  let notices = $state.raw([]);
  let loading = $state(true);
  let error = $state(null);
  let analyzedFiles = $state.raw([]);
  let coverageResult = $state.raw(null);
  let coverageLoading = $state(false);
  let coverageError = $state(null);
  let dependencyResult = $state.raw(null);
  let dependencyLoading = $state(false);
  let dependencyError = $state(null);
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
          analyzedFiles = [...analyzedFiles, { path: file.path, content: contents.content, diff: diff.diff }];
          const outline = await api('symbolReferences', { rev: head, path: file.path, content: contents.content, operation: 'outline' });
          if (outline.truncated) notes.push(`${file.path}: outline was truncated.`);
          const changed = changedSymbols(diff.diff, outline.symbols);
          for (const symbol of changed.symbols) {
            if (cancelled) return;
            if (remaining <= 0) { notes.push(`Only the first ${maxSymbols} changed methods or functions were analyzed.`); break; }
            remaining--;
            const params = { rev: head, path: file.path, content: contents.content, line: symbol.line, column: symbol.column };
            const item = { ...symbol, path: file.path, count: null, callers: null, tests: null, truncated: false, warnings: [] };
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
              const callers = await api('symbolReferences', { ...params, operation: 'callers' });
              item.callers = callers.references.slice(0, 20);
              if (callers.truncated || callers.outside || callers.references.length > 20) item.warnings.push('Caller locations may be incomplete; at most 20 are shown.');
            } catch (err) {
              item.warnings.push(`Callers unavailable: ${err.message}`);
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

  async function loadCoverage() {
    const values = await formDialog('Load PR coverage', [{ name: 'report', label: 'LCOV report path', value: 'coverage/lcov.info' }], {
      confirmLabel: 'Load',
      intro: 'Uses a local report only for files whose local contents match the PR head. The report itself may be stale.',
      validate: (v) => v.report.trim() ? null : 'Enter a report path',
    });
    if (!values || cancelled) return;
    coverageLoading = true;
    coverageError = null;
    const summary = { covered: 0, uncovered: 0, unknown: 0, errors: [] };
    try {
      for (const file of analyzedFiles) {
        if (cancelled) return;
        try {
          const result = await api('fileCoverage', { path: file.path, content: file.content, report: values.report.trim() });
          const counts = addedLineCoverage(file.diff, result.lines);
          for (const key of ['covered', 'uncovered', 'unknown']) summary[key] += counts[key];
        } catch (err) {
          summary.unknown += addedLineCoverage(file.diff, {}).unknown;
          summary.errors.push(`${file.path}: ${err.message}`);
        }

      }
      if (!cancelled) coverageResult = summary;
    } catch (err) {
      if (!cancelled) coverageError = err.message;
    } finally {
      if (!cancelled) coverageLoading = false;
    }
  }

  async function loadDependencies() {
    const candidates = analyzedFiles.filter((file) => /\.(?:[cm]?[jt]sx?)$/i.test(file.path));
    if (!candidates.length) return;
    dependencyLoading = true;
    dependencyError = null;
    try {
      const first = candidates[0];
      const result = await api('dependencyGraph', {
        rev: head, path: first.path, content: first.content, paths: candidates.map((file) => file.path),
      });
      if (!cancelled) dependencyResult = result;
    } catch (err) {
      if (!cancelled) dependencyError = err.message;
    } finally {
      if (!cancelled) dependencyLoading = false;
    }
  }
</script>

<div class="text-sm space-y-3">
  <p>Approximate impact at {head.slice(0, 12)}. Only methods or functions containing added lines are analyzed; tests are inferred from names and references, not coverage.</p>
  <p>Risk signals: {results.length} changed symbols analyzed.
    {#if results.some((item) => item.count != null)}
      {results.filter((item) => item.count != null).reduce((sum, item) => sum + item.count, 0)} reported references across {results.filter((item) => item.count != null).length} symbols; references can overlap and are not an exhaustive dependency graph.
    {:else}
      No reference data is available yet.
    {/if}
  </p>
  <button class="btn btn-xs" disabled={loading || coverageLoading || !analyzedFiles.length} onclick={loadCoverage}>{coverageLoading ? 'Loading coverage…' : 'Load local LCOV coverage'}</button>
  {#if coverageError}<ErrorBox message={coverageError} />{/if}
  {#if coverageResult}
    <p>Added lines: {coverageResult.covered} covered, {coverageResult.uncovered} uncovered, {coverageResult.unknown} unknown. The report may be stale; files outside the analysis cap are excluded.</p>
    {#if coverageResult.errors.length}<details><summary>Coverage unavailable for {coverageResult.errors.length} files</summary><ul>{#each coverageResult.errors as notice, i (i)}<li>{notice}</li>{/each}</ul></details>{/if}
  {/if}
  <button class="btn btn-xs" disabled={loading || dependencyLoading || !analyzedFiles.some((file) => /\.(?:[cm]?[jt]sx?)$/i.test(file.path))} onclick={loadDependencies}>{dependencyLoading ? 'Scanning dependencies…' : 'Load dependency impact'}</button>
  {#if dependencyError}<ErrorBox message={dependencyError} />{/if}
  {#if dependencyResult}
    <p>Static relative JS/TS imports at the PR head; aliases, packages and dynamic patterns are not resolved. {dependencyResult.unresolved} relative import(s) could not be resolved. Counts and cycles may be incomplete.</p>
    <ul class="text-xs">{#each dependencyResult.files as file}<li>{file.path}: {file.scanned ? `${file.importers} direct importers; ${file.cycles} detected cycles` : 'not scanned'}</li>{/each}</ul>
    {#each dependencyResult.notices as notice}<p class="text-xs">{notice}</p>{/each}
  {/if}
  {#if loading}<p>Analyzing changed symbols…</p>{/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#each results as item, i (i)}
    <div class="border border-base-300 rounded-box p-2">
      <button class="link font-semibold" onclick={() => { close(); navigate('files', { rev: head, path: item.path, line: item.line }); }}>{item.name} — {item.path}:{item.line}</button>
      <p>{item.count == null ? 'References unavailable' : `${item.truncated ? 'At least ' : ''}${item.count} references`}; {item.tests == null ? 'potential tests unavailable' : `${item.tests.length} potential test locations`}</p>
      {#if item.callers}
        <div class="text-xs font-semibold">Direct callers ({item.callers.length})</div>
        <p class="text-xs opacity-70">Locations identify caller declarations, not individual call sites.</p>
        {#each item.callers as caller, j (j)}<div><button class="link text-xs text-left break-all" onclick={() => { close(); navigate('files', { rev: head, path: caller.path, line: caller.line }); }}>{caller.name} — {caller.path}:{caller.line}</button></div>{:else}<div class="text-xs opacity-70">No direct callers reported.</div>{/each}
      {/if}
      {#each item.tests || [] as test, j (j)}<div><button class="link text-xs" onclick={() => { close(); navigate('files', { rev: head, path: test.path, line: test.line }); }}>{test.path}:{test.line}</button></div>{/each}
      {#each item.warnings as warning, j (j)}<p class="text-xs opacity-70">{warning}</p>{/each}
    </div>
  {:else}
    {#if !loading && !error}<p>No changed methods or functions were identified.</p>{/if}
  {/each}
  {#if notices.length}<details><summary>Limitations and skipped files ({notices.length})</summary><ul class="text-xs">{#each notices as note, i (i)}<li>{note}</li>{/each}</ul></details>{/if}
</div>
