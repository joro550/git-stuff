<script>
  // Collapsible file entry with a lazily loaded diff (commit details, stashes).
  import { splitPath } from '../lib/format.js';
  import StatusIcon from './StatusIcon.svelte';
  import StatBar from './StatBar.svelte';
  import DiffView from './DiffView.svelte';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  /** load(ignoreWs) -> Promise<diff text> */
  let { f, load, mode = 'unified', ignoreWs = false, open = $bindable(), oncontextmenu = undefined } = $props();
  let diff = $state.raw(null);
  let error = $state(null);
  const parts = $derived(splitPath(f.path));

  $effect(() => {
    if (!open) {
      diff = null;
      return;
    }
    const ws = ignoreWs;
    let cancelled = false;
    diff = null;
    error = null;
    load(ws).then(
      (d) => { if (!cancelled) diff = d; },
      (e) => { if (!cancelled) error = e.message; },
    );
    return () => { cancelled = true; };
  });
</script>

<div class="cf-item {open ? 'open' : ''}">
  <div class="cf-row" role="button" tabindex="-1" onclick={() => (open = !open)} {oncontextmenu}>
    <span class="caret">▸</span>
    <StatusIcon s={f.status} />
    <span class="flex-1 min-w-0 truncate">
      {#if f.oldPath}<span class="opacity-60">{f.oldPath} → </span>{/if}{parts.name}{#if parts.dir}<span class="file-dir"> {parts.dir}</span>{/if}
    </span>
    {#if f.binary}
      <span class="text-xs opacity-60">binary</span>
    {:else if f.added != null}
      <span class="text-xs"><span class="text-success">+{f.added}</span> <span class="text-error">−{f.deleted ?? 0}</span></span>
      <StatBar add={f.added || 0} del={f.deleted || 0} />
    {/if}
  </div>
  {#if open}
    {#if error}
      <ErrorBox message={error} />
    {:else if diff == null}
      <Spinner />
    {:else}
      <DiffView {diff} opts={{ mode, path: f.path }} />
    {/if}
  {/if}
</div>
