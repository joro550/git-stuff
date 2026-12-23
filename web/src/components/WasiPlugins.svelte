<script>
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { confirmDialog, formDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { repo, path, content, revision } = $props();
  let expanded = $state(false);
  let plugins = $state([]);
  let selected = $state('');
  let busy = $state(false);
  let error = $state('');
  let result = $state.raw(null);
  let lastTarget;

  $effect(() => {
    const current = [repo, path, content, revision];
    if (lastTarget && current.some((value, i) => value !== lastTarget[i])) {
      result = null;
      error = '';
    }
    lastTarget = current;
  });

  async function refresh() {
    plugins = (await api('listWasiPlugins', {}, { repo: null })).plugins;
    if (!plugins.some((item) => item.id === selected)) selected = plugins[0]?.id || '';
  }
  async function toggle() {
    expanded = !expanded;
    if (expanded) {
      try { await refresh(); } catch (err) { error = err.message; }
    }
  }
  async function install() {
    const values = await formDialog('Install WASI plugin', [
      { name: 'name', label: 'Plugin name', value: '' },
      { name: 'path', label: 'Absolute path to a local .wasm file', value: '' },
    ], { confirmLabel: 'Install', intro: 'Only install plugins you trust. The file is not copied; changes require reinstalling it.', validate: (v) => v.name.trim() && v.path.trim() ? null : 'Enter a name and a path' });
    if (!values) return;
    busy = true;
    error = '';
    try {
      const item = await api('installWasiPlugin', { name: values.name.trim(), path: values.path.trim() }, { repo: null });
      await refresh();
      selected = item.id;
    } catch (err) { error = err.message; }
    finally { busy = false; }
  }
  async function remove() {
    const item = plugins.find((plugin) => plugin.id === selected);
    if (!item || item.builtin || !await confirmDialog('Remove plugin?', `Remove ${item.name} from the plugin list? The .wasm file will not be deleted.`, { confirmLabel: 'Remove', danger: true })) return;
    busy = true;
    error = '';
    try { await api('removeWasiPlugin', { id: selected }, { repo: null }); await refresh(); }
    catch (err) { error = err.message; }
    finally { busy = false; }
  }
  async function run() {
    const plugin = plugins.find((item) => item.id === selected);
    if (!plugin) return;
    const target = { repo, path, content, revision };
    if (!await confirmDialog('Run plugin on this file?', `Plugin: ${plugin.name}\nRepository: ${target.repo}\nRevision: ${target.revision}\nFile: ${target.path}\n\nThe complete selected file (up to 64 KiB) will be sent to this plugin. Plugin output can contain that content. Wasmtime is run without filesystem, environment or network grants, but no sandbox is perfect. Only run trusted plugins.`, { confirmLabel: 'Run plugin' })) return;
    if (repo !== target.repo || path !== target.path || content !== target.content || revision !== target.revision) {
      error = 'The selected file changed; choose the plugin and confirm again.';
      return;
    }
    busy = true;
    error = '';
    result = null;
    try {
      const data = await api('runWasiPlugin', { id: plugin.id, path: target.path, content: target.content, rev: target.revision }, { repo: target.repo });
      if (repo === target.repo && path === target.path && content === target.content && revision === target.revision) result = data;
      else error = 'The selected file changed while the plugin ran; its findings were not shown.';
    }
    catch (err) { error = err.message; }
    finally { busy = false; }
  }
</script>

<button class="btn btn-xs" onclick={toggle}>WASI plugins</button>
{#if expanded}
  <div class="w-full mt-2 rounded-box border border-base-300 p-2">
    <p class="opacity-70">Requires Wasmtime 52+ on PATH. The bundled Angular and TypeScript checks are lexical heuristics, not parsers, and can miss issues or report false positives. Plugins do not edit files.</p>
    <div class="flex flex-wrap gap-1 mt-1">
      <select class="select select-xs" aria-label="WASI plugin" bind:value={selected} disabled={busy}>
        {#each plugins as plugin (plugin.id)}<option value={plugin.id}>{plugin.name}</option>{/each}
      </select>
      <button class="btn btn-xs" disabled={busy || !selected} onclick={run}>Run on selected file</button>
      <button class="btn btn-xs" disabled={busy} onclick={install}>Install .wasm</button>
      <button class="btn btn-xs" disabled={busy || !selected || plugins.find((plugin) => plugin.id === selected)?.builtin} onclick={remove}>Remove</button>
    </div>
    {#if error}<div class="py-1"><ErrorBox message={error} /></div>{/if}
    {#if busy}<p>Working…</p>{/if}
    {#if result}
      <p class="mt-1"><b>{result.name}</b> — {result.findings.length} findings</p>
      {#if result.warning}<p class="whitespace-pre-wrap">{result.warning}</p>{/if}
      <ul>{#each result.findings as finding, i (i)}
        <li><button class="link text-left" onclick={() => navigate('files', { rev: result.revision, path, line: finding.line })}>{finding.severity}: line {finding.line}</button> — {finding.message}</li>
      {:else}<li>No findings.</li>{/each}</ul>
    {/if}
  </div>
{/if}
