<script>
  import { onDestroy } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { repo, revision, close } = $props();
  const checks = [
    { id: 'angular-subscriptions', name: 'Angular: review subscriptions' },
    { id: 'typescript-unsafe', name: 'TypeScript: review unsafe types' },
    { id: 'typescript-debug', name: 'TypeScript: debug leftovers' },
    { id: 'typescript-switch', name: 'TypeScript: review switch exhaustiveness' },
  ];
  let selected = $state(checks.map((check) => check.id));
  let busy = $state(false);
  let error = $state('');
  let result = $state.raw(null);
  let lastIds = '';
  let destroyed = false;
  onDestroy(() => { destroyed = true; });

  async function run(next = false) {
    if (busy || !selected.length) return;
    const ids = [...selected];
    if (next && ids.slice().sort().join(',') !== lastIds) {
      error = 'Select the same checks to continue, or start a new scan.';
      return;
    }
    const scanRevision = next ? result.revision : revision;
    const after = next ? result.nextAfter : null;
    const names = checks.filter((check) => ids.includes(check.id)).map((check) => check.name).join('\n');
    const confirmed = await confirmDialog('Scan this repository?', `Repository: ${repo}\nRevision: ${scanRevision}\n\nPlugins:\n${names}\n\nUp to 200 matching JavaScript/TypeScript files (64 KiB each, 8 MiB total) will be sent to these plugins in this batch. Source and plugin output may contain sensitive data. Wasmtime receives no filesystem, network or environment grants, but no sandbox is perfect. Only run trusted plugins.`, { confirmLabel: 'Run scan' });
    if (!confirmed || destroyed) return;
    if (app.repo !== repo) { error = 'The selected repository changed; reopen the scan.'; return; }
    busy = true;
    error = '';
    result = null;
    try {
      const data = await api('scanWasiRepository', { ids, rev: scanRevision, after }, { repo });
      if (!destroyed) {
        result = data;
        lastIds = ids.slice().sort().join(',');
      }
    } catch (err) {
      if (!destroyed) error = err.message;
    } finally {
      if (!destroyed) busy = false;
    }
  }
</script>

<div class="space-y-3 text-sm">
  <p>Scan the current repository at {revision}. These lexical checks are review candidates, not type-aware proofs; comments and strings are skipped, but some syntax can be missed or misidentified.</p>
  <p class="opacity-70">Each batch is limited to 200 files, 8 MiB and a 60-second processing budget; slow Git or file reads can take longer. Continue to scan remaining files. Each batch replaces the previous results. Working-tree files may change during the scan. Closing this dialog does not stop a running scan.</p>
  <div class="space-y-1">
    {#each checks as check (check.id)}
      <label class="flex items-center gap-2"><input class="checkbox checkbox-sm" type="checkbox" value={check.id} bind:group={selected} disabled={busy} /> {check.name}</label>
    {/each}
  </div>
  <button class="btn btn-sm btn-primary" disabled={busy || !selected.length} onclick={() => run(false)}>Start new scan</button>
  {#if result?.hasMore}<button class="btn btn-sm" disabled={busy || !selected.length} onclick={() => run(true)}>Scan next files</button>{/if}
  {#if busy}<p>Scanning…</p>{/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#if result}
    <p>{result.scanned} files read at {result.revision}; {result.findings.length} findings.</p>
    {#each result.notices as notice}<p class="whitespace-pre-wrap">{notice}</p>{/each}
    <ul class="space-y-2">{#each result.findings as finding, i (i)}
      <li><button class="link text-left" onclick={() => { close(); navigate('files', { rev: result.revision, path: finding.path, line: finding.line }); }}>{finding.path}:{finding.line}</button>
        — {finding.plugin}: {finding.message}</li>
    {:else}<li>No findings within the scan limits.</li>{/each}</ul>
  {/if}
</div>
