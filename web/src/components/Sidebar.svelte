<script>
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { NAV } from '../lib/nav.js';
  import { openPalette } from '../lib/commands.js';

  let { view } = $props();

  const counts = $derived.by(() => {
    const ov = app.overview;
    if (!ov) return {};
    const s = ov.status;
    const changes = s.staged.length + s.unstaged.length + s.untracked.length + s.conflicted.length;
    return {
      changes: [changes, s.conflicted.length ? 'badge-error' : 'badge-primary'],
      stashes: [ov.stashCount, 'badge-ghost'],
      branches: [app.refs.filter((r) => r.type === 'branch').length, 'badge-ghost'],
    };
  });
</script>

<aside class="w-52 flex-none flex flex-col overflow-y-auto bg-base-200 border-r border-base-300 max-lg:w-14">
  <button class="px-4 pt-4 pb-2 text-base font-bold text-left max-lg:hidden flex items-center gap-1" title="All repositories" onclick={() => navigate('home')}>
    <span class="text-primary">◆</span> gitstuff
    <span class="ml-auto badge badge-xs {app.live ? 'badge-success badge-soft' : 'badge-ghost'}" title={app.live ? 'Live: updates as soon as files or branches change' : 'Not watching for changes (refreshes on focus)'}>{app.live ? 'live' : 'idle'}</span>
  </button>
  <ul class="menu menu-sm w-full flex-nowrap">
    {#each NAV as g (g.group)}
      <li class="menu-title mt-1 max-lg:hidden">{g.group}</li>
      {#each g.items as [id, label, icon, title] (id)}
        <li>
          <a href="#/{id}" {title} class={view === id ? 'menu-active' : ''}>
            <span class="w-5 text-center font-mono text-xs opacity-80">{icon}</span>
            <span class="flex-1 max-lg:hidden">{label}</span>
            {#if counts[id]?.[0]}<span class="badge badge-xs {counts[id][1]} max-lg:hidden">{counts[id][0]}</span>{/if}
          </a>
        </li>
      {/each}
    {/each}
  </ul>
  <div class="mt-auto p-4 max-lg:hidden">
    <button class="btn btn-ghost btn-xs w-full justify-between" title="Command palette" onclick={openPalette}>
      Commands <span><kbd class="kbd kbd-xs">Ctrl</kbd> <kbd class="kbd kbd-xs">K</kbd></span>
    </button>
  </div>
</aside>
