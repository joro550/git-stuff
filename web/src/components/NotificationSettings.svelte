<script>
  // Settings card: background fetch + notifications.
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { toast } from '../lib/ui.svelte.js';
  import { relTime } from '../lib/format.js';
  import { notes, checkNow, requestBrowserPermission } from '../lib/notify.svelte.js';
  import Toggle from './Toggle.svelte';

  let s = $state(null);
  let permission = $state(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);

  onMount(async () => {
    s = await api('notifySettings', {}, { repo: null }).catch(() => null);
  });

  async function save(patch) {
    try {
      s = await api('notifySettings', patch, { repo: null });
      notes.settings = s;
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function askPermission() {
    permission = await requestBrowserPermission();
    if (permission === 'denied') toast('Notifications are blocked for this site in your browser settings.', 'warn');
  }
</script>

<div class="card card-border bg-base-200" id="notifications"><div class="card-body p-5 gap-3">
  <h3 class="card-title text-base">Notifications</h3>
  <p class="text-sm opacity-70">
    gitstuff can fetch your recent repositories in the background and tell you when a branch has new commits on its remote,
    a stacked branch needs a sync, a review is requested or updated, or a pull request is approved, gets comments, fails its checks or is merged.
  </p>
  {#if s}
    <div class="flex flex-col gap-2">
      <Toggle label="Check in the background" checked={s.enabled} onchange={(v) => save({ enabled: v })} />
      <Toggle label="Fetch from remotes while checking" title="When off, only pull request changes and local stack state are noticed" checked={s.fetch} onchange={(v) => save({ fetch: v })} />
      <label class="flex items-center gap-2 text-sm">
        Every
        <input class="input input-sm w-20" type="number" min="1" max="1440" value={s.intervalMin}
          onchange={(e) => save({ intervalMin: +e.currentTarget.value })} />
        minutes
      </label>
      <label class="flex items-center gap-2 text-sm">
        Alert after
        <input class="input input-sm w-20" type="number" min="1" max="3650" value={s.staleDays}
          onchange={(e) => save({ staleDays: +e.currentTarget.value })} />
        days without detected PR activity
      </label>
    </div>
  {/if}
  <div class="flex flex-wrap items-center gap-2 text-sm">
    {#if permission === 'granted'}
      <span class="text-success">✓ Desktop notifications allowed</span>
    {:else if permission === 'unsupported'}
      <span class="opacity-60">This browser can't show desktop notifications; alerts appear inside gitstuff.</span>
    {:else}
      <button class="btn btn-sm" onclick={askPermission}>Allow desktop notifications</button>
      {#if permission === 'denied'}<span class="text-warning text-xs">Blocked in the browser's site settings</span>{/if}
    {/if}
    <div class="flex-1"></div>
    <span class="text-xs opacity-60">{notes.lastCheck ? `Last check ${relTime(notes.lastCheck)}` : 'Not checked yet'}</span>
    <button class="btn btn-sm" disabled={notes.running} onclick={checkNow}>{#if notes.running}<span class="loading loading-spinner loading-xs"></span>{/if} Check now</button>
  </div>
  <p class="text-xs opacity-60">Background fetches never ask for passwords; repositories that need one are skipped and shown in the 🔔 list. Only repositories in your recent list are checked.</p>
</div></div>
