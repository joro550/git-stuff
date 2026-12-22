<script>
  import { onMount, tick } from 'svelte';
  import { toast } from '../lib/ui.svelte.js';
  import { linkify } from '../lib/format.js';
  import Field from './Field.svelte';
  import Check from './Check.svelte';

  let { d } = $props();
  let box = $state();

  // Field + checkbox values, returned when a `submit` action is used.
  const values = $state({});
  for (const f of d.fields || []) values[f.name] = f.type === 'checkbox' ? !!f.value : (f.value ?? '');
  for (const c of d.checkboxes || []) values[c.name] = !!c.checked;

  const primary = $derived((d.actions || []).findLast((a) => a.submit || a.primary || a.danger));

  async function run(a) {
    if (a.submit) {
      const v = $state.snapshot(values);
      const err = d.validate?.(v);
      if (err) return toast(err, 'error');
      return d.close(v);
    }
    if (a.onClick) {
      const r = await a.onClick();
      if (r === false) return;
      if (r !== undefined) return d.close(r);
    }
    d.close(a.value);
  }

  function onkeydown(e) {
    const t = e.target;
    const plainEnter = t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio';
    if (e.key === 'Enter' && primary && (e.ctrlKey || e.metaKey || plainEnter)) {
      e.preventDefault();
      run(primary);
    }
  }

  onMount(async () => {
    await tick();
    const target = box.querySelector('[data-autofocus]') || box.querySelector('input:not([type=checkbox]):not([type=radio]), textarea, select') || box.querySelector('[data-primary]');
    target?.focus();
  });
</script>

<div class="modal modal-open" role="dialog">
  <div bind:this={box} class="modal-box {d.wide ? 'max-w-4xl' : 'max-w-lg'} max-h-[85vh] flex flex-col p-0" {onkeydown}>
    <div class="flex items-center gap-2 px-5 pt-4 pb-2">
      <h3 class="flex-1 truncate text-lg font-bold">{d.title}</h3>
      <button class="btn btn-sm btn-circle btn-ghost" title="Close" onclick={() => d.close(undefined)}>✕</button>
    </div>
    <div class="px-5 pb-2 overflow-auto flex flex-col gap-2">
      {#if d.component}
        {@const C = d.component}
        <C {...d.props} close={d.close} />
      {/if}
      {#if d.intro}<p class="text-sm text-base-content/70 whitespace-pre-wrap">{d.intro}</p>{/if}
      {#if d.message}<p class="whitespace-pre-wrap">{d.message}</p>{/if}
      {#if d.list?.length}
        <ul class="list-disc pl-5 max-h-56 overflow-auto font-mono text-xs">{#each d.list as item (item)}<li>{item}</li>{/each}</ul>
      {/if}
      {#if d.below}
        {@const B = d.below.component}
        <B {...d.below.props} />
      {/if}
      {#if d.details}<pre class="bg-base-200 rounded-box p-3 whitespace-pre-wrap max-h-60 overflow-auto">{d.details}</pre>{/if}
      {#if d.output != null}
        <pre class="bg-base-200 rounded-box p-3 whitespace-pre-wrap break-words max-h-[60vh] overflow-auto">{@html linkify(d.output)}</pre>
      {/if}
      {#each d.fields || [] as f, i (f.name)}
        <Field {f} bind:value={values[f.name]} autofocus={i === 0} />
      {/each}
      {#each d.checkboxes || [] as c (c.name)}
        <Check label={c.label} bind:checked={values[c.name]} />
      {/each}
    </div>
    {#if d.actions?.length}
      <div class="modal-action mt-2 px-5 pb-4">
        {#each d.actions as a (a.label)}
          <button
            class="btn btn-sm {a.primary ? 'btn-primary' : ''} {a.danger ? 'btn-error' : ''}"
            data-primary={a === primary ? '' : undefined}
            onclick={() => run(a)}>{a.label}</button>
        {/each}
      </div>
    {/if}
  </div>
  <div class="modal-backdrop" role="presentation" onclick={() => d.close(undefined)}></div>
</div>
