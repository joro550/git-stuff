<script>
  // Filterable list with keyboard navigation, shown inside a modal.
  import { tick } from 'svelte';
  import Badge from './Badge.svelte';

  /** items: [{ label, hint, badge: [text, kind], run }] */
  let { filter, placeholder = '', emptyText = undefined, onEmptyEnter = undefined, extra = undefined, close } = $props();
  let q = $state('');
  let idx = $state(0);
  let list = $state();
  const filtered = $derived(filter(q.trim()));

  function run(it) {
    close();
    it.run();
  }

  async function move(delta) {
    idx = Math.max(0, Math.min(filtered.length - 1, idx + delta));
    await tick();
    list?.querySelector('.menu-active')?.scrollIntoView({ block: 'nearest' });
  }

  function onkeydown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const text = q.trim();
      if (onEmptyEnter && text && (e.ctrlKey || !filtered.length)) {
        close();
        onEmptyEnter(text);
      } else if (filtered[idx]) run(filtered[idx]);
    }
  }
</script>

<input class="input w-full" {placeholder} bind:value={q} oninput={() => (idx = 0)} {onkeydown} data-autofocus />
<ul bind:this={list} class="menu menu-sm w-full flex-nowrap max-h-[50vh] overflow-auto p-0 mt-2">
  {#each filtered.slice(0, 200) as it, i (it.label + i)}
    <li>
      <button class="flex gap-2 {i === idx ? 'menu-active' : ''}" onclick={() => run(it)}>
        {#if it.badge}<Badge kind={it.badge[1]}>{it.badge[0]}</Badge>{/if}
        <span class="flex-1 truncate text-left">{it.label}</span>
        {#if it.hint}<span class="text-xs opacity-50">{it.hint}</span>{/if}
      </button>
    </li>
  {:else}
    <li class="p-3 text-sm opacity-60">{emptyText?.(q) || 'No match'}</li>
  {/each}
</ul>
{#if extra}
  <div class="modal-action mt-2">
    <button class="btn btn-sm" onclick={() => { close(); extra.run(); }}>{extra.label}</button>
  </div>
{/if}
