<script>
  // Three-way conflict editor: for each conflict pick ours / theirs / both, or edit the result directly.
  import { onMount, tick } from 'svelte';
  import { api, act } from '../lib/api.js';
  import ErrorBox from './ErrorBox.svelte';
  import { parseConflicts, resolutionText, buildFile } from '../lib/conflicts.js';
  import { highlightCode, highlightLines } from '../lib/syntax.js';

  let { path, content } = $props();
  const parsed = parseConflicts(content);
  const conflicts = parsed.segments.filter((s) => s.type === 'conflict');
  // One entry per conflict: { choice, text } once resolved, else null.
  let res = $state(conflicts.map(() => null));
  let sides = $state({ ours: { title: 'Ours', sub: '' }, theirs: { title: 'Theirs', sub: '' } });
  let showBase = $state(false);
  let base = $state.raw(null);
  let loadError = $state(null);
  let root = $state();
  const hasBase = $derived(conflicts.some((c) => c.base) || base?.content != null);

  const resolvedCount = $derived(res.filter(Boolean).length);
  const done = $derived(resolvedCount === conflicts.length);

  onMount(async () => {
    try {
      const [labels, versions] = await Promise.all([api('conflictSides'), api('conflictVersions', { path })]);
      sides = labels;
      base = versions.base;
    } catch (err) {
      loadError = err.message;
    }
  });

  function choose(i, choice) {
    res[i] = { choice, text: resolutionText(conflicts[i], choice) };
  }

  function all(choice) {
    conflicts.forEach((_, i) => choose(i, choice));
  }

  async function nextUnresolved() {
    await tick();
    const i = res.findIndex((r) => !r);
    root?.querySelector(`[data-conflict="${i === -1 ? 0 : i}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  function save(markResolved) {
    const file = buildFile(parsed, res.map((r) => (r ? { text: r.text } : null)));
    return act('saveFile', { path, content: file, expected: content, markResolved }, { success: markResolved ? `${path} resolved` : `Saved ${path} (${conflicts.length - resolvedCount} conflict(s) left)` });
  }

  const lineCount = (t) => Math.max(1, t.split('\n').length);
  const preview = (lines) => (lines.length > 8 ? [...lines.slice(0, 3), null, ...lines.slice(-3)] : lines);

  const CHOICES = [
    ['ours', () => `Use ${sides.ours.title.toLowerCase()}`],
    ['theirs', () => `Use ${sides.theirs.title.toLowerCase()}`],
    ['ours+theirs', () => 'Both (ours first)'],
    ['theirs+ours', () => 'Both (theirs first)'],
  ];
</script>

<div bind:this={root} class="flex flex-col">
  {#if loadError}<ErrorBox message={loadError} />{/if}
  <div class="sticky top-0 z-[3] flex flex-wrap items-center gap-2 px-3 py-2 bg-base-200 border-b border-base-300">
    <b>{resolvedCount} / {conflicts.length} conflicts resolved</b>
    <progress class="progress {done ? 'progress-success' : 'progress-warning'} w-28" value={resolvedCount} max={conflicts.length}></progress>
    <button class="btn btn-xs" disabled={done} onclick={nextUnresolved}>Next unresolved ↓</button>
    <div class="join">
      <button class="btn btn-xs join-item" onclick={() => all('ours')}>All: {sides.ours.title.toLowerCase()}</button>
      <button class="btn btn-xs join-item" onclick={() => all('theirs')}>All: {sides.theirs.title.toLowerCase()}</button>
    </div>
    {#if hasBase}<label class="label text-xs gap-1"><input type="checkbox" class="toggle toggle-xs" bind:checked={showBase} /> Show base</label>{/if}
    <div class="flex-1"></div>
    <button class="btn btn-xs" title="Write the file, keeping markers for unresolved conflicts" onclick={() => save(false)}>Save</button>
    <button class="btn btn-xs btn-primary" disabled={!done} title={done ? '' : 'Resolve every conflict first'} onclick={() => save(true)}>Save & mark resolved</button>
  </div>

  {#if showBase && !conflicts.some((c) => c.base) && base?.content != null}
    <details class="m-3 border rounded-box" open>
      <summary class="p-2 font-semibold text-xs">Base version (whole file)</summary>
      <pre class="p-2 whitespace-pre-wrap break-all text-xs font-mono">{@html highlightCode(base.content, path)}</pre>
    </details>
  {/if}

  {#each parsed.segments as seg, si (si)}
    {#if seg.type === 'common'}
      {@const highlighted = highlightLines(seg.lines.join('\n'), path)}
      <pre class="px-3 py-1 text-xs opacity-60 whitespace-pre-wrap break-all font-mono">{#each preview(highlighted) as l, li (li)}{#if l === null}   ⋯ {seg.lines.length - 6} unchanged lines ⋯{'\n'}{:else}{@html l}{'\n'}{/if}{/each}</pre>
    {:else}
      {@const i = parsed.segments.slice(0, si).filter((s) => s.type === 'conflict').length}
      {@const r = res[i]}
      <div data-conflict={i} class="mx-3 my-2 rounded-box border {r ? 'border-success/50' : 'border-warning'} overflow-hidden scroll-mt-12">
        <div class="flex flex-wrap items-center gap-1 px-3 py-1.5 bg-base-200 border-b border-base-300 text-xs">
          <b class="mr-2">Conflict {i + 1}</b>
          {#if r}<span class="badge badge-xs badge-success badge-soft">resolved</span>{:else}<span class="badge badge-xs badge-warning badge-soft">unresolved</span>{/if}
          <div class="flex-1"></div>
          {#each CHOICES as [c, label] (c)}
            <button class="btn btn-xs {r?.choice === c ? 'btn-primary' : ''}" onclick={() => choose(i, c)}>{label()}</button>
          {/each}
          {#if seg.base}<button class="btn btn-xs {r?.choice === 'base' ? 'btn-primary' : ''}" onclick={() => choose(i, 'base')}>Use base</button>{/if}
          {#if r}<button class="btn btn-xs btn-ghost" title="Back to unresolved" onclick={() => (res[i] = null)}>↺</button>{/if}
        </div>
        <div class="grid grid-cols-3 divide-x divide-base-300 text-xs font-mono">
          <div class="cf-ours min-w-0">
            <div class="px-2 py-1 font-sans font-semibold border-b border-base-300">{sides.ours.title} <span class="font-normal opacity-60">{sides.ours.sub}</span></div>
            <pre class="p-2 whitespace-pre-wrap break-all">{@html highlightCode(seg.ours.join('\n'), path) || ' '}</pre>
          </div>
          <div class="min-w-0 bg-base-100">
            <div class="px-2 py-1 font-sans font-semibold border-b border-base-300">Result <span class="font-normal opacity-60">{r ? 'editable' : 'pick a side or type here'}</span></div>
            <textarea
              class="w-full p-2 bg-transparent outline-none resize-y font-mono text-xs leading-[1.45] {r ? '' : 'placeholder:opacity-40'}"
              rows={Math.min(30, Math.max(lineCount(seg.ours.join('\n')), lineCount(seg.theirs.join('\n')), r ? lineCount(r.text) : 1) + 1)}
              placeholder="Unresolved — the conflict markers stay in the file"
              value={r?.text ?? ''}
              oninput={(e) => (res[i] = { choice: 'custom', text: e.currentTarget.value })}></textarea>
            {#if r}
              <details class="px-2 pb-2"><summary class="cursor-pointer font-sans">Highlighted result preview</summary><pre class="whitespace-pre-wrap break-all">{@html highlightCode(r.text, path)}</pre></details>
            {/if}
          </div>
          <div class="cf-theirs min-w-0">
            <div class="px-2 py-1 font-sans font-semibold border-b border-base-300">{sides.theirs.title} <span class="font-normal opacity-60">{sides.theirs.sub}</span></div>
            <pre class="p-2 whitespace-pre-wrap break-all">{@html highlightCode(seg.theirs.join('\n'), path) || ' '}</pre>
          </div>
        </div>
        {#if showBase && seg.base}
          <div class="border-t border-base-300 text-xs font-mono">
            <div class="px-2 py-1 font-sans font-semibold">Base <span class="font-normal opacity-60">common ancestor</span></div>
            <pre class="p-2 whitespace-pre-wrap break-all opacity-70">{@html highlightCode(seg.base.join('\n'), path) || ' '}</pre>
          </div>
        {/if}
      </div>
    {/if}
  {/each}
</div>
