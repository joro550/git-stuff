<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText } from '../lib/ui.svelte.js';
  import { esc } from '../lib/format.js';
  import { refNames } from '../lib/actions.js';
  import Toggle from '../components/Toggle.svelte';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  let q = $state(params.q || '');
  let glob = $state('');
  let rev = $state(params.rev || 'WORKTREE');
  let ignoreCase = $state(true);
  let regex = $state(false);
  let word = $state(false);
  let res = $state({ kind: 'idle' }); // idle | loading | error | done

  function highlight(text, re) {
    if (!re) return esc(text);
    let out = '';
    let last = 0;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!m[0]) {
        re.lastIndex++;
        continue;
      }
      out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }

  async function run() {
    const pattern = q;
    if (!pattern) return;
    res = { kind: 'loading' };
    const revValue = rev.trim() || 'WORKTREE';
    try {
      const r = await api('grep', { pattern, glob: glob.trim() || undefined, rev: revValue, ignoreCase, regex, word });
      let re = null;
      try {
        re = new RegExp(regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'gi' : 'g');
      } catch { /* not a valid JS regex; skip highlighting */ }
      const byFile = new Map();
      for (const m of r.results) {
        if (!byFile.has(m.path)) byFile.set(m.path, []);
        byFile.get(m.path).push(m);
      }
      const groups = [...byFile].map(([file, matches]) => ({
        file,
        count: matches.length,
        html: matches.map((m) => `<tr class="cursor-pointer hover:bg-base-content/5" data-line="${m.line}"><td class="ln">${m.line}</td><td class="code">${highlight(m.text, re)}</td></tr>`).join(''),
      }));
      res = { kind: 'done', total: r.results.length, truncated: r.truncated, groups, rev: revValue };
    } catch (err) {
      res = { kind: 'error', message: err.message };
    }
  }

  function openMatch(e, file) {
    const tr = e.target.closest('tr');
    if (tr) navigate('files', { rev: res.rev, path: file, line: tr.dataset.line });
  }

  const onEnter = (e) => e.key === 'Enter' && run();
  onMount(() => { if (params.q) run(); });
</script>

<div class="pane">
  <div class="pane-toolbar flex-wrap">
    <input type="search" class="input input-sm flex-1 min-w-60" placeholder="Search code (git grep)…" bind:value={q} onkeydown={onEnter} />
    <input class="input input-sm w-52" placeholder="Path filter e.g. *.js or src/" bind:value={glob} onkeydown={onEnter} />
    <input class="input input-sm w-36" list="search-revs" title="WORKTREE searches tracked files on disk; or a branch/tag/SHA" bind:value={rev} onkeydown={onEnter} />
    <datalist id="search-revs"><option value="WORKTREE"></option><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
    <Toggle label="Ignore case" bind:checked={ignoreCase} />
    <Toggle label="Regex" bind:checked={regex} />
    <Toggle label="Whole word" bind:checked={word} />
    <button class="btn btn-sm btn-primary" onclick={run}>Search</button>
  </div>
  <div class="pane-scroll p-4">
    {#if res.kind === 'idle'}
      <Empty text="Type a search term and press Enter" />
    {:else if res.kind === 'loading'}
      <Spinner label="Searching…" />
    {:else if res.kind === 'error'}
      <ErrorBox message={res.message} />
    {:else if !res.total}
      <Empty text="No matches" />
    {:else}
      <div class="text-xs opacity-60 pb-2">{res.total}{res.truncated ? '+' : ''} matches in {res.groups.length} files</div>
      {#each res.groups as g (g.file)}
        <div class="mb-3 rounded-box border border-base-300 overflow-hidden">
          <div class="flex items-center gap-2 px-3 py-1.5 bg-base-200 border-b border-base-300"
            oncontextmenu={(e) => contextMenu(e, [
              { label: 'File history / play back', onClick: () => navigate('filehistory', { path: g.file }) },
              { label: 'Copy path', onClick: () => copyText(g.file) },
            ])}>
            <b class="font-mono text-xs">{g.file}</b><Badge>{g.count}</Badge>
          </div>
          <div class="diffview diff-single" role="presentation" onclick={(e) => openMatch(e, g.file)}>
            <table class="diff-table">{@html g.html}</table>
          </div>
        </div>
      {/each}
    {/if}
  </div>
</div>
