<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { toast } from '../lib/ui.svelte.js';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { path, rev } = $props();
  let result = $state.raw(null);
  let error = $state(null);
  let inactive = $state([]);
  let storageError = $state(null);
  const key = `knowledge-inactive:${JSON.stringify(app.repo)}`;
  const totalLines = $derived((result?.contributors || []).reduce((n, p) => n + p.lines, 0));
  const unknown = $derived((result?.contributors || []).reduce((n, p) => n + (inactive.includes(p.id) ? p.lines : 0), 0));

  async function load(all = false) {
    result = null;
    error = null;
    try {
      result = await api('codeKnowledge', { path, rev, all });
    } catch (err) {
      error = err.message;
    }
  }

  onMount(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || '[]');
      if (!Array.isArray(saved) || !saved.every((id) => typeof id === 'string')) throw new Error('Invalid inactive contributor list');
      inactive = saved;
    } catch (err) {
      storageError = `Could not load inactive contributors: ${err.message}`;
    }
    load();
  });

  function setInactive(id, checked) {
    if (storageError) return;
    const next = checked ? [...new Set([...inactive, id])] : inactive.filter((x) => x !== id);
    try {
      localStorage.setItem(key, JSON.stringify(next));
      inactive = next;
    } catch (err) {
      toast(`Could not save inactive contributors: ${err.message}`, 'error');
    }
  }
</script>

<div class="p-4 flex flex-col gap-3 max-w-4xl">
  <h2 class="font-bold text-lg">Code knowledge: {path || 'entire repository'}</h2>
  <p class="text-sm opacity-70">Git blame estimates who last changed current lines; history counts non-merge commits. Neither proves who understands the code. Contributors are grouped by Git email and markings are local to this browser and repository.</p>
  {#if rev === 'WORKTREE'}<p class="text-warning text-sm">Showing committed HEAD; uncommitted changes are not included.</p>{/if}
  {#if storageError}<ErrorBox message={storageError} />{/if}
  {#if error}<ErrorBox message={error} />
  {:else if !result}<Spinner label="Analyzing Git history and blame…" />
  {:else}
    <div class="text-sm">
      <b>{unknown.toLocaleString()} / {totalLines.toLocaleString()} lines</b>
      ({totalLines ? (100 * unknown / totalLines).toFixed(1) : '0.0'}%) attributed to inactive contributors.
      Analyzed {result.analyzed} of {result.totalFiles} files at {result.rev.slice(0, 8)}.
    </div>
    {#if result.omitted || result.skipped.length || result.nonFiles || result.historyTruncated}
      <div role="alert" class="alert alert-warning alert-soft text-sm">
        <div>
          Results are incomplete: {result.omitted} files beyond the initial 200-file limit, {result.skipped.length} skipped files,
          {result.nonFiles} non-regular entries{result.historyTruncated ? ', and history beyond 10,000 commits' : ''}.
          Excluded files are not included in the percentage.
          {#if result.omitted}<button class="btn btn-xs" onclick={() => load(true)}>Analyze all files</button>{/if}
          {#if result.skipped.length}<details><summary>Skipped files</summary>{#each result.skipped as file}<div>{file.path}: {file.reason}</div>{/each}</details>{/if}
        </div>
      </div>
    {/if}
    <div class="overflow-x-auto">
      <table class="table table-sm">
        <thead><tr><th>Contributor</th><th>Current lines</th><th>Commits</th><th>Inactive</th></tr></thead>
        <tbody>
          {#each result.contributors as person (person.id)}
            <tr>
              <td>{person.name}{#if person.email}<div class="text-xs opacity-60">{person.email}</div>{/if}</td>
              <td>{person.lines.toLocaleString()}</td>
              <td>{person.commits.toLocaleString()}</td>
              <td><input type="checkbox" class="checkbox checkbox-sm" aria-label="Mark {person.name} inactive" checked={inactive.includes(person.id)} disabled={!!storageError} onchange={(e) => setInactive(person.id, e.currentTarget.checked)} /></td>
            </tr>
          {:else}<tr><td colspan="4" class="opacity-60">No attributed lines or commits.</td></tr>{/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
