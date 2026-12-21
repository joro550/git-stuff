<script>
  import { ui, closeMenu } from '../lib/ui.svelte.js';
  let el = $state();

  // Keep the menu inside the viewport once it has been measured.
  $effect(() => {
    const m = ui.menu;
    if (!m || !el) return;
    const r = el.getBoundingClientRect();
    let x = m.x;
    let y = m.y;
    if (x + r.width > innerWidth) x = innerWidth - r.width - 8;
    if (y + r.height > innerHeight) y = Math.max(8, innerHeight - r.height - 8);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  });

  function onmousedown(e) {
    if (ui.menu && el && !el.contains(e.target)) closeMenu();
  }
</script>

<svelte:window {onmousedown} onkeydown={(e) => e.key === 'Escape' && closeMenu()} onblur={closeMenu} />

{#if ui.menu}
  <ul bind:this={el} class="ctx-menu menu menu-sm flex-nowrap bg-base-200 rounded-box border border-base-300 shadow-xl p-1" style="left:{ui.menu.x}px;top:{ui.menu.y}px">
    {#each ui.menu.items as it, i (i)}
      {#if it === '-'}
        <li class="my-1 border-t border-base-300 pointer-events-none"></li>
      {:else if it.header}
        <li class="menu-title truncate max-w-md">{it.header}</li>
      {:else}
        <li class={it.disabled ? 'menu-disabled' : ''}>
          <button
            class="flex justify-between gap-6 {it.danger ? 'text-error' : ''}"
            disabled={!!it.disabled}
            onclick={() => { const fn = it.onClick; closeMenu(); fn?.(); }}>
            <span class="whitespace-nowrap">{it.label}</span>
            {#if it.hint}<span class="text-xs opacity-50 truncate">{it.hint}</span>{/if}
          </button>
        </li>
      {/if}
    {/each}
  </ul>
{/if}
