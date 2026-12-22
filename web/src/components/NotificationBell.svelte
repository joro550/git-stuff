<script>
  import { notes, loadNotifications, openEvent, checkNow } from '../lib/notify.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { app } from '../lib/state.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';

  let { size = 'sm' } = $props();
  let open = $state(false);
  let box = $state();

  const ICON = { behind: '⇣', stack: '☰', merged: '✔', closed: '✕', review: '👀', checks: '⚙', comments: '💬' };
  const COLOR = { success: 'text-success', warning: 'text-warning', error: 'text-error', info: 'text-info' };

  function toggle() {
    open = !open;
    if (open) loadNotifications();
  }

  function close() {
    if (open && notes.unread) loadNotifications(true);
    open = false;
  }

  function onwindowclick(e) {
    if (open && box && !box.contains(e.target)) close();
  }

  function go(ev) {
    close();
    openEvent(ev);
  }
</script>

<svelte:window onclick={onwindowclick} onkeydown={(e) => e.key === 'Escape' && open && close()} />

<div class="relative" bind:this={box} data-bell>
  <button class="btn btn-ghost btn-{size} btn-square relative" title="Notifications{notes.lastCheck ? ` (last checked ${relTime(notes.lastCheck)})` : ''}" onclick={toggle}>
    <span class={notes.running ? 'animate-pulse' : ''}>🔔</span>
    {#if notes.unread}<span class="badge badge-xs badge-error absolute -top-0.5 -right-0.5 px-1" data-unread>{notes.unread}</span>{/if}
  </button>
  {#if open}
    <div class="absolute right-0 top-full mt-1 z-50 w-96 max-h-[70vh] flex flex-col card card-border bg-base-100 shadow-xl text-sm">
      <div class="flex items-center gap-2 px-3 py-2 border-b border-base-300">
        <b class="flex-1">Notifications</b>
        <button class="btn btn-ghost btn-xs" disabled={notes.running} title="Fetch every recent repository now" onclick={checkNow}>
          {#if notes.running}<span class="loading loading-spinner loading-xs"></span>{:else}⟳{/if} Check now
        </button>
        {#if app.repo}<button class="btn btn-ghost btn-xs" title="Notification settings" onclick={() => { close(); navigate('settings', { section: 'notifications' }); }}>⚙</button>{/if}
      </div>
      <div class="overflow-auto">
        {#each notes.events as ev (ev.id)}
          <button class="w-full text-left flex gap-2 px-3 py-2 border-b border-base-300 last:border-0 hover:bg-base-content/5 {ev.id > notes.readUpTo ? 'bg-primary/5' : ''}" onclick={() => go(ev)}>
            <span class="w-5 text-center {COLOR[ev.level] || ''}">{ICON[ev.kind] || '•'}</span>
            <span class="flex-1 min-w-0">
              <span class="block font-semibold truncate">{ev.title}</span>
              {#if ev.body}<span class="block text-xs opacity-70 line-clamp-2">{ev.body}</span>{/if}
              <span class="block text-xs opacity-50">{ev.repoName} · <span title={fmtDate(ev.time)}>{relTime(ev.time)}</span></span>
            </span>
          </button>
        {:else}
          <div class="px-3 py-6 text-center opacity-60">
            Nothing yet.
            <div class="text-xs mt-1">
              {#if notes.settings && !notes.settings.enabled}
                Background checks are off (Settings → Notifications).
              {:else}
                gitstuff checks your recent repositories every {notes.settings?.intervalMin ?? 10} minutes{notes.lastCheck ? `; last check ${relTime(notes.lastCheck)}` : ''}.
              {/if}
            </div>
          </div>
        {/each}
        {#each Object.entries(notes.errors || {}) as [repo, msg] (repo)}
          <div class="px-3 py-1.5 text-xs text-warning border-t border-base-300" title={msg}>⚠ Could not fetch {repo.split(/[\\/]/).pop()}: {msg}</div>
        {/each}
      </div>
    </div>
  {/if}
</div>
