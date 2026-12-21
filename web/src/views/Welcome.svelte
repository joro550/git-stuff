<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { toast, formDialog } from '../lib/ui.svelte.js';
  import { relTime } from '../lib/format.js';
  import { openRepo } from '../lib/session.js';
  import { browseFolder } from '../lib/actions.js';
  import Spinner from '../components/Spinner.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let path = $state('');
  let recent = $state(null);
  let error = $state(null);

  async function loadRecent() {
    try {
      recent = (await api('recentRepos', {}, { repo: null })).recent;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(loadRecent);

  const open = () => path.trim() && openRepo(path.trim());

  async function browse() {
    const p = await browseFolder(path || undefined);
    if (p) openRepo(p);
  }

  async function removeRecent(e, r) {
    e.stopPropagation();
    await api('removeRecent', { path: r.path }, { repo: null });
    loadRecent();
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
</script>

<div class="pane-scroll">
  <div class="max-w-2xl mx-auto px-5 py-14 flex flex-col gap-5">
    <div>
      <h1 class="text-3xl font-bold"><span class="text-primary">◆</span> gitstuff</h1>
      <p class="opacity-60 mt-1">Point at a git folder to get started.</p>
    </div>
    <div class="card card-border bg-base-200">
      <div class="card-body p-5">
        <h3 class="card-title text-base">Open a repository</h3>
        <div class="join w-full">
          <input class="input join-item flex-1" placeholder="C:\path\to\repo  or  /home/me/project" bind:value={path}
            onkeydown={(e) => e.key === 'Enter' && open()} />
          <button class="btn join-item" onclick={browse}>Browse…</button>
          <button class="btn btn-primary join-item" onclick={open}>Open</button>
        </div>
      </div>
    </div>
    <div class="card card-border bg-base-200">
      <div class="card-body p-5">
        <h3 class="card-title text-base">Recent</h3>
        {#if error}
          <ErrorBox message={error} />
        {:else if !recent}
          <Spinner />
        {:else}
          <ul class="menu w-full p-0">
            {#each recent as r (r.path)}
              <li class={r.exists ? '' : 'menu-disabled'}>
                <button class="flex items-center gap-3" onclick={() => r.exists && openRepo(r.path)}>
                  <div class="flex-1 min-w-0 text-left">
                    <div class="font-semibold">{r.name}</div>
                    <div class="text-xs opacity-60 truncate">{r.path}</div>
                  </div>
                  <span class="text-xs opacity-60">{r.exists ? relTime(r.openedAt) : 'missing'}</span>
                  <span role="button" tabindex="-1" class="btn btn-ghost btn-xs btn-circle" title="Remove from list" onclick={(e) => removeRecent(e, r)}>✕</span>
                </button>
              </li>
            {:else}
              <li class="opacity-60 text-sm">No recent repositories yet.</li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
    <div class="flex gap-2">
      <button class="btn btn-soft" onclick={clone}>⇣ Clone a repository…</button>
      <button class="btn btn-soft" onclick={init}>+ Initialize a new repository…</button>
    </div>
  </div>
</div>
