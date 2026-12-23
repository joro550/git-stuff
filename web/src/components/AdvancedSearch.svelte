<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { openRepo } from '../lib/session.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { mode } = $props();
  let language = $state('typescript');
  let pattern = $state('console.log($VALUE)');
  let revision = $state('WORKTREE');
  let query = $state('');
  let repos = $state([]);
  let selected = $state([]);
  let busy = $state(false);
  let error = $state('');
  let results = $state.raw(null);

  async function loadRepos() {
    const recent = (await api('recentRepos', {}, { repo: null })).recent;
    const all = [...new Map([{ path: app.repo, name: app.repo, exists: true }, ...recent].map((repo) => [repo.path, repo])).values()];
    repos = await Promise.all(all.map(async (repo) => {
      if (!repo.exists) return { ...repo, error: 'Repository folder no longer exists.' };
      try { return { ...repo, status: await api('searchIndexStatus', {}, { repo: repo.path }) }; }
      catch (err) { return { ...repo, error: err.message }; }
    }));
  }
  onMount(() => {
    selected = [app.repo];
    loadRepos().catch((err) => { error = err.message; });
  });

  async function indexes(action) {
    if (!selected.length || busy) return;
    const description = action === 'buildSearchIndex'
      ? 'Build or replace local snapshots of source code and commit messages for the selected repositories? These may contain sensitive data.'
      : 'Remove the local search indexes for the selected repositories?';
    if (!await confirmDialog(action === 'buildSearchIndex' ? 'Index selected repositories' : 'Remove selected indexes', description, { confirmLabel: action === 'buildSearchIndex' ? 'Build indexes' : 'Remove', danger: action !== 'buildSearchIndex' })) return;
    busy = true;
    error = '';
    results = null;
    const failures = [];
    try {
      for (const repo of selected) {
        try { await api(action, {}, { repo }); }
        catch (err) { failures.push(`${repo}: ${err.message}`); }
      }
      await loadRepos();
      if (failures.length) error = failures.join('\n');
    } catch (err) { error = err.message; }
    finally { busy = false; }
  }

  async function run() {
    if (busy) return;
    busy = true;
    error = '';
    results = null;
    try {
      results = mode === 'structural'
        ? await api('structuralSearch', { language, pattern, rev: revision.trim() || 'WORKTREE' })
        : await api('searchIndexes', { repositories: selected, query }, { repo: null });
    } catch (err) { error = err.message; }
    finally { busy = false; }
  }

  function open(repo, view, params) {
    if (repo === app.repo) navigate(view, params);
    else openRepo(repo, { view, params });
  }
</script>

<div class="pane-toolbar flex-wrap">
  {#if mode === 'structural'}
    <select class="select select-sm" aria-label="Structural search language" bind:value={language}>
      <option value="javascript">JavaScript / JSX</option><option value="typescript">TypeScript</option>
      <option value="tsx">TSX</option><option value="python">Python</option><option value="go">Go</option>
      <option value="rust">Rust</option><option value="html">HTML</option><option value="css">CSS</option>
    </select>
    <input class="input input-sm flex-1 min-w-60 font-mono" aria-label="Code pattern" placeholder="console.log($VALUE)" bind:value={pattern} onkeydown={(e) => e.key === 'Enter' && run()} />
    <input class="input input-sm w-36" aria-label="Revision" bind:value={revision} onkeydown={(e) => e.key === 'Enter' && run()} />
  {:else}
    <input class="input input-sm flex-1 min-w-60" type="search" aria-label="Indexed search phrase" placeholder="Search indexed code and commits" bind:value={query} onkeydown={(e) => e.key === 'Enter' && run()} />
  {/if}
  <button class="btn btn-sm btn-primary" disabled={busy} onclick={run}>Search</button>
</div>
<div class="pane-scroll p-4">
  {#if mode === 'structural'}
    <p class="text-sm opacity-70 mb-3">Tree-sitter syntax patterns: <code>console.log($VALUE)</code>, <code>foo($$$ARGS)</code>, or <code>print($VALUE)</code>. Metavariables match syntax, not text. Only files of the selected language are scanned; results are bounded and may be incomplete.</p>
  {:else}
    <p class="text-sm opacity-70 mb-2">Select repositories and explicitly build their indexes. Snapshots contain source and commit messages stored locally and can become stale. Search uses tokenized phrases, not substring matching; rebuild to refresh.</p>
    <div class="flex flex-wrap gap-2 mb-2">
      <button class="btn btn-sm" disabled={busy || !selected.length} onclick={() => indexes('buildSearchIndex')}>Build / rebuild selected</button>
      <button class="btn btn-sm" disabled={busy || !selected.length} onclick={() => indexes('clearSearchIndex')}>Remove selected indexes</button>
    </div>
    <div class="mb-4 space-y-2">
      {#each repos as repo (repo.path)}
        <div class="border border-base-300 rounded-box p-2 text-sm">
          <label class="flex gap-2 items-start"><input type="checkbox" class="checkbox checkbox-sm" value={repo.path} bind:group={selected} disabled={!repo.exists || busy} />
            <span><b>{repo.name || repo.path}</b> <span class="opacity-60">{repo.path}</span>
              {#if repo.status?.indexed}<br />Indexed {repo.status.indexedAt}: {repo.status.files} files, {repo.status.lines} lines, {repo.status.commits} commits.
              {:else}<br />Not indexed.{/if}
            </span>
          </label>
          {#if repo.error}<p class="text-error">{repo.error}</p>{/if}
          {#each repo.status?.notices || [] as notice}<p class="opacity-70">{notice}</p>{/each}
        </div>
      {/each}
    </div>
  {/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#if busy}<p class="text-sm">Working…</p>{/if}
  {#if results && mode === 'structural'}
    <p class="text-sm opacity-70 mb-2">Scanned {results.scanned} files at {results.revision}; {results.results.length}{results.truncated ? '+' : ''} matches.</p>
    {#each results.notices as notice}<p class="text-sm">{notice}</p>{/each}
    <ul class="space-y-2">{#each results.results as match, i (i)}
      <li><button class="link text-left text-sm" onclick={() => open(app.repo, 'files', { rev: results.revision, path: match.path, line: match.line })}>{match.path}:{match.line}:{match.column}</button><pre class="whitespace-pre-wrap break-all text-xs">{match.text}</pre></li>
    {:else}<li class="text-sm opacity-60">No matches found within the scan limits.</li>{/each}</ul>
  {:else if results && mode === 'indexed'}
    {#each results.groups as group (group.repo)}
      <section class="mb-4">
        <h2 class="font-semibold">{group.repo}</h2>
        {#if group.error}<ErrorBox message={group.error} />
        {:else}
          <p class="text-xs opacity-70">Snapshot: {group.indexedAt}. {group.results.length}{group.truncated ? '+' : ''} results; code locations may have changed.</p>
          {#each group.notices as notice}<p class="text-xs">{notice}</p>{/each}
          <ul class="space-y-2">{#each group.results as match, i (i)}
            <li><button class="link text-left text-sm" onclick={() => match.kind === 'commit'
              ? open(group.repo, 'history', { ref: match.path, sha: match.path })
              : open(group.repo, 'files', { rev: 'WORKTREE', path: match.path, line: match.line })}>{match.kind === 'commit' ? `Commit ${match.path.slice(0, 8)}` : `${match.path}:${match.line}`}</button>
              <pre class="whitespace-pre-wrap break-all text-xs">{match.text}</pre></li>
          {:else}<li class="text-sm opacity-60">No matches in this snapshot.</li>{/each}</ul>
        {/if}
      </section>
    {/each}
  {/if}
</div>
