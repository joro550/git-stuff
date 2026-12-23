<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { highlightLines, matchRanges } from '../lib/syntax.js';
  import { refNames } from '../lib/actions.js';
  import { app } from '../lib/state.svelte.js';
  import { openRepo } from '../lib/session.js';
  import Toggle from '../components/Toggle.svelte';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import AdvancedSearch from '../components/AdvancedSearch.svelte';

  let { params } = $props();
  let mode = $state('grep');
  let q = $state(params.q || '');
  let glob = $state('');
  let rev = $state(params.rev || 'WORKTREE');
  let ignoreCase = $state(true);
  let regex = $state(false);
  let word = $state(false);
  let allRepos = $state(false);
  let res = $state({ kind: 'idle' }); // idle | loading | error | done
  let searchId = 0;

  async function run() {
    const pattern = q;
    if (!pattern) return;
    const id = ++searchId;
    const searchAll = allRepos;
    res = { kind: 'loading' };
    const revValue = rev.trim() || 'WORKTREE';
    try {
      let re = null;
      try {
        re = new RegExp(regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'gi' : 'g');
      } catch { /* not a valid JS regex; skip highlighting */ }
      const currentRepo = app.repo;
      const recent = searchAll ? (await api('recentRepos', {}, { repo: null })).recent : [{ path: currentRepo, name: currentRepo, exists: true }];
      const repos = [...new Map([{ path: currentRepo, name: currentRepo, exists: true }, ...recent].map((r) => [r.path, r])).values()];
      const results = [];
      for (let i = 0; i < repos.length; i += 4) {
        results.push(...await Promise.all(repos.slice(i, i + 4).map(async (repo) => {
          if (!repo.exists) return { repo, error: 'Repository folder no longer exists.' };
          try {
            const r = await api('grep', { pattern, glob: glob.trim() || undefined, rev: revValue, ignoreCase, regex, word }, { repo: repo.path });
            const byFile = new Map();
            for (const m of r.results) {
              if (!byFile.has(m.path)) byFile.set(m.path, []);
              byFile.get(m.path).push(m);
            }
            const groups = [...byFile].map(([file, matches]) => ({
              file, count: matches.length,
              html: matches.map((m) => `<tr class="cursor-pointer hover:bg-base-content/5" data-line="${m.line}"><td class="ln">${m.line}</td><td class="code">${highlightLines(m.text, file, [matchRanges(m.text, re)])[0]}</td></tr>`).join(''),
            }));
            return { repo, groups, total: r.results.length, truncated: r.truncated };
          } catch (err) {
            return { repo, error: err.message };
          }
        })));
      }
      if (id === searchId) res = { kind: 'done', repos: results, rev: revValue, allRepos: searchAll };
    } catch (err) {
      if (id === searchId) res = { kind: 'error', message: err.message };
    }
  }

  function openMatch(e, file, repo) {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const params = { rev: res.rev, path: file, line: tr.dataset.line };
    if (repo === app.repo) navigate('files', params);
    else openRepo(repo, { view: 'files', params });
  }

  const onEnter = (e) => e.key === 'Enter' && run();
  onMount(() => { if (params.q) run(); });
</script>

<div class="pane">
  <div class="pane-toolbar">
    <button class={['btn btn-sm', { 'btn-active': mode === 'grep' }]} onclick={() => mode = 'grep'}>Git grep</button>
    <button class={['btn btn-sm', { 'btn-active': mode === 'indexed' }]} onclick={() => mode = 'indexed'}>Indexed search</button>
    <button class={['btn btn-sm', { 'btn-active': mode === 'structural' }]} onclick={() => mode = 'structural'}>Structural search</button>
  </div>
  {#if mode !== 'grep'}
    {#key mode}<AdvancedSearch {mode} />{/key}
  {:else}
  <div class="pane-toolbar flex-wrap">
    <input type="search" class="input input-sm flex-1 min-w-60" placeholder="Search code (git grep)…" bind:value={q} onkeydown={onEnter} />
    <input class="input input-sm w-52" placeholder="Path filter e.g. *.js or src/" bind:value={glob} onkeydown={onEnter} />
    <input class="input input-sm w-36" list="search-revs" title="WORKTREE searches tracked files on disk; or a branch/tag/SHA" bind:value={rev} onkeydown={onEnter} />
    <datalist id="search-revs"><option value="WORKTREE"></option><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
    <Toggle label="Ignore case" bind:checked={ignoreCase} />
    <Toggle label="Regex" bind:checked={regex} />
    <Toggle label="Whole word" bind:checked={word} />
    <Toggle label="Recent repositories" bind:checked={allRepos} />
    <button class="btn btn-sm btn-primary" onclick={run}>Search</button>
  </div>
  <div class="pane-scroll p-4">
    {#if res.kind === 'idle'}
      <Empty text="Type a search term and press Enter" />
    {:else if res.kind === 'loading'}
      <Spinner label="Searching…" />
    {:else if res.kind === 'error'}
      <ErrorBox message={res.message} />
    {:else}
      {#each res.repos as group (group.repo.path)}
        <section class="mb-4">
          {#if res.allRepos}<h2 class="font-semibold">{group.repo.name || group.repo.path} <span class="text-xs opacity-60">{group.repo.path}</span></h2>{/if}
          {#if group.error}
            <ErrorBox message={group.error} />
          {:else if !group.total}
            <p class="text-sm opacity-60">No matches</p>
          {:else}
            <div class="text-xs opacity-60 pb-2">{group.total}{group.truncated ? '+' : ''} matches in {group.groups.length} files</div>
            {#each group.groups as g (g.file)}
              <div class="mb-3 rounded-box border border-base-300 overflow-hidden">
                <div class="flex items-center gap-2 px-3 py-1.5 bg-base-200 border-b border-base-300"
                  oncontextmenu={(e) => contextMenu(e, [
                    { label: 'File history / play back', onClick: () => group.repo.path === app.repo ? navigate('filehistory', { path: g.file }) : openRepo(group.repo.path, { view: 'filehistory', params: { path: g.file } }) },
                    { label: 'Copy path', onClick: () => copyText(g.file) },
                  ])}>
                  <b class="font-mono text-xs">{g.file}</b><Badge>{g.count}</Badge>
                </div>
                <div class="diffview diff-single" role="presentation" onclick={(e) => openMatch(e, g.file, group.repo.path)}>
                  <table class="diff-table">{@html g.html}</table>
                </div>
              </div>
            {/each}
          {/if}
        </section>
      {/each}
    {/if}
  </div>
  {/if}
</div>
