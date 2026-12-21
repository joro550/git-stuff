<script>
  import Check from './Check.svelte';
  let { f, value = $bindable(), autofocus = false } = $props();
  const listId = f.list ? `dl-${Math.random().toString(36).slice(2)}` : undefined;
</script>

{#if f.type === 'checkbox'}
  <div class="py-1">
    <Check label={f.label} bind:checked={value} />
    {#if f.hint}<p class="label text-xs">{f.hint}</p>{/if}
  </div>
{:else if f.type === 'radio'}
  <fieldset class="fieldset">
    <legend class="fieldset-legend">{f.label}</legend>
    <div class="flex flex-col gap-1.5">
      {#each f.options as o (o.value)}
        <label class="label cursor-pointer gap-2 text-sm text-base-content items-start whitespace-normal">
          <input type="radio" class="radio radio-sm radio-primary mt-0.5" value={o.value} bind:group={value} />
          <span>{o.label}{#if o.hint}<span class="text-base-content/60"> — {o.hint}</span>{/if}</span>
        </label>
      {/each}
    </div>
  </fieldset>
{:else}
  <fieldset class="fieldset">
    <legend class="fieldset-legend">{f.label}</legend>
    {#if f.type === 'textarea'}
      <textarea class="textarea w-full" rows={f.rows || 5} placeholder={f.placeholder || ''} bind:value></textarea>
    {:else if f.type === 'select'}
      <select class="select w-full" bind:value>
        {#each f.options as o (typeof o === 'string' ? o : o.value)}
          {@const opt = typeof o === 'string' ? { value: o, label: o } : o}
          <option value={opt.value}>{opt.label}</option>
        {/each}
      </select>
    {:else if f.type === 'number'}
      <input class="input w-full" type="number" placeholder={f.placeholder || ''} data-autofocus={autofocus ? '' : undefined} bind:value />
    {:else}
      <input class="input w-full" type="text" placeholder={f.placeholder || ''} list={listId} data-autofocus={autofocus ? '' : undefined} bind:value />
      {#if f.list}
        <datalist id={listId}>{#each f.list as v (v)}<option value={v}></option>{/each}</datalist>
      {/if}
    {/if}
    {#if f.hint}<p class="label text-xs">{f.hint}</p>{/if}
  </fieldset>
{/if}
