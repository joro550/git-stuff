<script>
  // Home: open/clone/init a repository, and a live status dashboard of recent repositories + worktrees.
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { toast, formDialog } from '../lib/ui.svelte.js';
  import { relTime, shortPath } from '../lib/format.js';
  import { openRepo } from '../lib/session.js';
  import { browseFolder } from '../lib/actions.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import NotificationBell from '../components/NotificationBell.svelte';
  import { notes, openEvent } from '../lib/notify.svelte.js';

  let path = $state('');
  let repos = $state.raw(null);
  let error = $state(null);
  let loading = false;

  async function load() {
    if (loading) return;
    loading = true;
    try {
      repos = (await api('dashboard', {}, { repo: null })).repos;
      error = null;
    } catch (err) {
      error = err.message;
    }
    loading = false;
  }

  onMount(() => {
    load();
    const t = setInterval(() => document.visibilityState === 'visible' && load(), 30000);
    window.addEventListener('focus', load);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', load);
    };
  });

  const open = () => path.trim() && openRepo(path.trim());
  const go = (p, view) => openRepo(p, view ? { view } : {});

  async function browse() {
    const p = await browseFolder(path || undefined);
    if (p) openRepo(p);
  }

  async function forget(r) {
    await api('removeRecent', { path: r.path }, { repo: null });
    load();
  }

  async function clone() {
    const v = await formDialog('Clone repository', [
      { name: 'url', label: 'Repository URL', placeholder: 'https://github.com/user/repo.git' },
      { name: 'parent', label: 'Parent folder', placeholder: 'Defaults to your home folder' },
      { name: 'name', label: 'Folder name (optional)' },
      { name: 'branch', label: 'Branch (optional)' },
      { name: 'depth', label: 'Shallow clone depth (optional)', type: 'number' },
    ], { confirmLabel: 'Clone', validate: (x) => (!x.url.trim() ? 'URL is required' : null) });
    if (!v) return;
    const t = toast('Cloning… this may take a while', 'info', { ttl: 0 });
    try {
      const r = await api('cloneRepo', v, { repo: null });
      toast(`Cloned into ${r.path}`, 'success');
      openRepo(r.path);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      t.remove();
    }
  }

  async function init() {
    const v = await formDialog('Initialize repository', [
      { name: 'path', label: 'Folder (created if missing)' },
      { name: 'branch', label: 'Initial branch', value: 'main' },
    ], { confirmLabel: 'Initialize', validate: (x) => (!x.path.trim() ? 'Folder is required' : null) });
    if (!v) return;
    try {
      const r = await api('initRepo', v, { repo: null });
      toast(`Initialized ${r.path}`, 'success');
      openRepo(r.path);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // New background-check results change what the cards show.
  let seenEvents = notes.events.length;
  $effect(() => {
    const n = notes.events.length;
    if (n !== seenEvents) {
      seenEvents = n;
      load();
    }
  });
  const alertsFor = (p) => notes.events.filter((e) => e.repo.toLowerCase() === p.toLowerCase()).slice(0, 3);
  const LEVEL = { success: 'alert-success', warning: 'alert-warning', error: 'alert-error', info: 'alert-info' };

  const sameRepo = (p) => app.repo && p.toLowerCase() === app.repo.toLowerCase();
  const needsAttention = (r) => r.changes || r.conflicts || r.op || r.ahead || r.behind || r.stacks?.stale || r.cleanup?.length;
</script>

{#snippet status(s, p)}
  {#if s.op}<button onclick={() => go(p, 'changes')}><Badge kind="danger">{s.op} in progress</Badge></button>{/if}
  {#if s.conflicts}<button onclick={() => go(p, 'changes')}><Badge kind="danger">{s.conflicts} conflict{s.conflicts === 1 ? '' : 's'}</Badge></button>{/if}
  {#if s.changes}<button onclick={() => go(p, 'changes')}><Badge kind="tag">{s.changes} changed</Badge></button>{/if}
  {#if s.ahead}<span class="text-xs font-semibold text-success" title="Commits to push">↑{s.ahead}</span>{/if}
  {#if s.behind}<span class="text-xs font-semibold text-warning" title="Commits to pull">↓{s.behind}</span>{/if}
  {#if !s.upstream && s.branch}<span class="text-xs opacity-50">not pushed</span>{/if}
{/snippet}

<div class="pane-scroll">
  <div class="max-w-6xl mx-auto px-5 py-10 flex flex-col gap-5">
    <div class="flex flex-wrap items-end gap-4">
      <div class="flex-1 min-w-64">
        <h1 class="text-3xl font-bold"><span class="text-primary">◆</span> gitstuff</h1>
        <p class="opacity-60 mt-1">{repos?.length ? 'Your repositories at a glance.' : 'Point at a git folder to get started.'}</p>
      </div>
      <div class="flex gap-2">
        <button class="btn btn-sm btn-soft" onclick={clone}>⇣ Clone…</button>
        <button class="btn btn-sm btn-soft" onclick={init}>+ Init…</button>
        <button class="btn btn-sm btn-ghost" title="Refresh" onclick={load}>⟳</button>
        {#if !app.overview}<NotificationBell />{/if}
      </div>
    </div>

    <div class="join w-full">
      <input class="input join-item flex-1" placeholder="Open a repository: C:\path\to\repo  or  /home/me/project" bind:value={path}
        onkeydown={(e) => e.key === 'Enter' && open()} />
      <button class="btn join-item" onclick={browse}>Browse…</button>
      <button class="btn btn-primary join-item" onclick={open}>Open</button>
    </div>

    {#if error}
      <ErrorBox message={error} />
    {:else if !repos}
      <Spinner label="Checking your repositories…" />
    {:else if repos.length}
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {#each repos as r (r.path)}
          <div class="card card-border bg-base-200 {sameRepo(r.path) ? 'border-primary' : ''} {r.missing || r.error ? 'opacity-60' : ''}">
            <div class="card-body p-4 gap-2">
              <div class="flex items-start gap-2">
                <div class="flex-1 min-w-0">
                  <button class="text-lg font-semibold hover:underline text-left" disabled={r.missing || r.error} onclick={() => go(r.path)}>{r.name}</button>
                  {#if sameRepo(r.path)}<Badge kind="head" class="ml-1">open</Badge>{/if}
                  <div class="text-xs opacity-60 truncate" title={r.path}>{shortPath(r.path, 70)}</div>
                </div>
                <button class="btn btn-ghost btn-xs btn-circle" title="Remove from this list" onclick={() => forget(r)}>✕</button>
              </div>

              {#if r.missing}
                <div class="text-sm text-warning">Folder no longer exists.</div>
              {:else if r.error}
                <div class="text-sm text-error">{r.error}</div>
              {:else}
                <div class="flex flex-wrap items-center gap-1.5">
                  <Badge kind="branch">⑂ {r.detached ? 'detached HEAD' : r.branch}</Badge>
                  {@render status(r, r.path)}
                  {#if r.stacks?.stale}
                    <button onclick={() => go(r.path, 'stacks')}><Badge kind="tag">☰ {r.stacks.stale} stacked branch{r.stacks.stale === 1 ? '' : 'es'} to sync</Badge></button>
                  {/if}
                  {#if r.cleanup?.length}
                    <button title={r.cleanup.join(', ')} onclick={() => go(r.path, 'branches')}><Badge kind="info">{r.cleanup.length} branch{r.cleanup.length === 1 ? '' : 'es'} to clean up</Badge></button>
                  {/if}
                  {#if !needsAttention(r)}<span class="text-xs text-success">✓ clean & in sync</span>{/if}
                </div>
                {#if r.lastSubject}
                  <div class="text-xs opacity-60 truncate">Last commit {relTime(r.lastDate)} · {r.lastSubject}</div>
                {/if}
                {#each alertsFor(r.path) as ev (ev.id)}
                  <button class="alert {LEVEL[ev.level] || ''} alert-soft py-1 px-3 text-xs text-left justify-start" data-repo-alert onclick={() => openEvent(ev)}>
                    <span class="font-semibold">{ev.title}</span><span class="opacity-60">{relTime(ev.time)}</span>
                  </button>
                {/each}
                {#if r.worktrees.length}
                  <div class="mt-1 rounded-box border border-base-300 bg-base-100">
                    {#each r.worktrees as w (w.path)}
                      <div class="flex flex-wrap items-center gap-1.5 px-3 py-1.5 border-b border-base-300 last:border-0 text-sm">
                        <span class="opacity-60">⧉</span>
                        {#if w.prunable}
                          <span class="truncate opacity-60">{shortPath(w.path, 50)}</span><Badge kind="danger">stale</Badge>
                        {:else}
                          <button class="font-medium hover:underline" title={w.path} onclick={() => go(w.path)}>{w.branch || 'detached'}</button>
                          {@render status(w, w.path)}
                          {#if !w.changes && !w.ahead && !w.behind && !w.op && !w.conflicts}<span class="text-xs text-success">✓</span>{/if}
                          <span class="flex-1"></span>
                          <span class="text-xs opacity-50 truncate max-w-56" title={w.path}>{shortPath(w.path, 40)}</span>
                        {/if}
                      </div>
                    {/each}
                  </div>
                {/if}
                <div class="card-actions justify-end mt-1">
                  {#if !sameRepo(r.path)}<button class="btn btn-sm btn-primary" onclick={() => go(r.path)}>Open</button>{/if}
                </div>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {:else}
      <div class="text-sm opacity-60">Repositories you open show up here with their status.</div>
    {/if}
  </div>
</div>
