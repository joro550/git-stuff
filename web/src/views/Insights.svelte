<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { fmtDate, relTime } from '../lib/format.js';
  import Avatar from '../components/Avatar.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let r = $state.raw(null);
  let error = $state(null);

  async function load() {
    r = null;
    error = null;
    try {
      r = await api('insights');
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);

  const months = $derived(r && !r.empty ? Object.keys(r.byMonth).sort().slice(-36) : []);
  const maxM = $derived(Math.max(1, ...months.map((m) => r.byMonth[m])));
  const maxH = $derived(r?.heat ? Math.max(1, ...r.heat.flat()) : 1);
  const maxC = $derived(r?.contributors ? Math.max(1, ...r.contributors.map((c) => c.commits)) : 1);
  const maxS = $derived(r?.hotspots ? Math.max(1, ...r.hotspots.map((x) => x.changes)) : 1);
</script>

{#snippet stat(label, value, desc)}
  <div class="stat" title={desc}>
    <div class="stat-title">{label}</div>
    <div class="stat-value text-2xl">{value}</div>
    {#if desc}<div class="stat-desc truncate">{desc}</div>{/if}
  </div>
{/snippet}

<div class="pane">
  <div class="pane-toolbar">
    <b>Insights</b><span class="text-xs opacity-60">for the current branch</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={() => act('gc', {}, { success: 'Garbage collection finished', label: 'Running git gc' }).then(load)}>Run git gc</button>
  </div>
  <div class="pane-scroll p-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !r}
      <Spinner label="Crunching history…" />
    {:else if r.empty}
      <Empty text="No commits yet" />
    {:else}
      <div class="flex flex-col gap-4">
        <div class="stats stats-vertical lg:stats-horizontal w-full bg-base-200 border border-base-300">
          {@render stat('Commits', r.commitCount.toLocaleString())}
          {@render stat('Contributors', r.contributors.length)}
          {@render stat('First commit', r.firstCommit ? relTime(r.firstCommit) : '—', r.firstCommit ? fmtDate(r.firstCommit) : '')}
          {@render stat('Repository size', r.objects['size-pack'] || '?', `${r.objects['in-pack'] || 0} packed objects, ${r.objects.count || 0} loose (${r.objects.size || '0'})`)}
        </div>

        <div class="card card-border bg-base-200"><div class="card-body p-4 gap-3">
          <h3 class="card-title text-sm">Commits per month</h3>
          <div class="flex items-end gap-[3px] h-40 pb-5">
            {#each months as m (m)}
              <div class="bar-col tooltip" data-tip="{m}: {r.byMonth[m]} commits">
                <div class="bar" style:height="{(r.byMonth[m] / maxM) * 100}%"></div>
                <div class="absolute -bottom-5 text-[10px] opacity-50 whitespace-nowrap">{m.endsWith('-01') || months.length < 13 ? m.slice(2) : ''}</div>
              </div>
            {/each}
          </div>
        </div></div>

        <div class="card card-border bg-base-200"><div class="card-body p-4 gap-3">
          <h3 class="card-title text-sm">When commits happen (author local time)</h3>
          <div class="flex flex-col gap-0.5 overflow-x-auto">
            <div class="flex gap-0.5 items-center">
              <span class="w-9 flex-none"></span>
              {#each Array.from({ length: 24 }, (_, i) => i) as h (h)}<span class="w-[18px] flex-none text-center text-[10px] opacity-50">{h % 3 === 0 ? h : ''}</span>{/each}
            </div>
            {#each r.heat as row, d (d)}
              <div class="flex gap-0.5 items-center">
                <span class="w-9 flex-none text-[11px] opacity-50">{DAYS[d]}</span>
                {#each row as n, hr (hr)}
                  <span class="hm-cell" title="{DAYS[d]} {hr}:00 — {n} commits" style:opacity={n ? 0.15 + (n / maxH) * 0.85 : 0.05}></span>
                {/each}
              </div>
            {/each}
          </div>
        </div></div>

        <div class="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <div class="card card-border bg-base-200"><div class="card-body p-4 gap-3">
            <h3 class="card-title text-sm">Top contributors</h3>
            <ul class="list">
              {#each r.contributors.slice(0, 25) as c (c.name + c.email)}
                <li class="flex items-center gap-3 py-1.5 cursor-pointer hover:bg-base-content/5 rounded-box px-1" role="presentation" onclick={() => navigate('history', { author: c.email || c.name, ref: 'HEAD' })}>
                  <Avatar name={c.name} email={c.email} />
                  <div class="flex-1 min-w-0">
                    <div class="truncate">{c.name} <span class="text-xs opacity-50">{c.email}</span></div>
                    <progress class="progress progress-primary h-1 w-full" value={c.commits} max={maxC}></progress>
                  </div>
                  <b>{c.commits}</b>
                </li>
              {/each}
            </ul>
          </div></div>
          <div class="card card-border bg-base-200"><div class="card-body p-4 gap-3">
            <h3 class="card-title text-sm">Hotspots <span class="text-xs font-normal opacity-60">(most changed files, last 3000 commits)</span></h3>
            <ul class="list">
              {#each r.hotspots as s (s.path)}
                <li class="flex items-center gap-3 py-1.5 cursor-pointer hover:bg-base-content/5 rounded-box px-1" role="presentation" title="Play file history" onclick={() => navigate('filehistory', { path: s.path })}>
                  <div class="flex-1 min-w-0">
                    <div class="truncate font-mono text-xs">{s.path}</div>
                    <progress class="progress progress-warning h-1 w-full" value={s.changes} max={maxS}></progress>
                  </div>
                  <b>{s.changes}</b>
                </li>
              {/each}
            </ul>
          </div></div>
        </div>
      </div>
    {/if}
  </div>
</div>
