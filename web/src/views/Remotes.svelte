<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { contextMenu, formDialog, confirmDialog, copyText } from '../lib/ui.svelte.js';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let remotes = $state.raw(null);
  let error = $state(null);

  async function load() {
    try {
      remotes = (await api('remotes')).remotes;
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  /** Convert common git remote URLs into a browsable https URL. */
  function webUrl(url) {
    let m = url.match(/^git@([^:]+):(.+?)(\.git)?$/);
    if (m) return `https://${m[1]}/${m[2]}`;
    m = url.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+?)(\.git)?$/);
    if (m) return `https://${m[1]}/${m[2]}`;
    m = url.match(/^(https?:\/\/)(?:[^@/]+@)?(.+?)(\.git)?$/);
    if (m) return `${m[1]}${m[2]}`;
    return null;
  }

  async function add() {
    const v = await formDialog('Add remote', [
      { name: 'name', label: 'Name', value: 'origin' },
      { name: 'url', label: 'URL', placeholder: 'git@github.com:user/repo.git' },
      { name: 'fetch', label: 'Fetch immediately', type: 'checkbox', value: true },
    ], { confirmLabel: 'Add', validate: (x) => (!x.name.trim() || !x.url.trim() ? 'Name and URL are required' : null) });
    if (v) act('addRemote', { name: v.name.trim(), url: v.url.trim(), fetch: v.fetch }, { success: `Added ${v.name}` });
  }

  async function editUrl(r, push) {
    const v = await formDialog(`${push ? 'Push' : 'Fetch'} URL for ${r.name}`, [{ name: 'url', label: 'URL', value: push ? r.pushUrl : r.fetchUrl }], { confirmLabel: 'Save' });
    if (v?.url.trim()) act('setRemoteUrl', { name: r.name, url: v.url.trim(), push }, { success: 'URL updated' });
  }

  async function rename(r) {
    const v = await formDialog(`Rename ${r.name}`, [{ name: 'name', label: 'New name', value: r.name }], { confirmLabel: 'Rename' });
    if (v?.name.trim() && v.name.trim() !== r.name) act('renameRemote', { oldName: r.name, newName: v.name.trim() }, { success: 'Remote renamed' });
  }

  async function remove(r) {
    if (await confirmDialog(`Remove remote ${r.name}?`, 'Remote-tracking branches for this remote will be deleted locally. Nothing on the server changes.', { danger: true, confirmLabel: 'Remove' })) {
      act('removeRemote', { name: r.name }, { success: `Removed ${r.name}` });
    }
  }

  function menu(r) {
    return [
      { header: r.name },
      { label: 'Edit URL…', onClick: () => editUrl(r, false) },
      { label: 'Set separate push URL…', onClick: () => editUrl(r, true) },
      { label: 'Rename…', onClick: () => rename(r) },
      { label: 'Prune stale remote branches', onClick: () => act('pruneRemote', { name: r.name }, { success: 'Pruned', showOutput: true }) },
      '-',
      { label: 'Remove…', danger: true, onClick: () => remove(r) },
    ];
  }
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Remotes</b>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={() => act('fetch', { all: true, prune: true }, { success: 'Fetched all', label: 'Fetching' })}>⇣ Fetch all</button>
    <button class="btn btn-xs btn-primary" onclick={add}>+ Add remote</button>
  </div>
  <div class="pane-scroll p-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !remotes}
      <Spinner />
    {:else if !remotes.length}
      <Empty text="No remotes configured" sub={'Add a remote (e.g. "origin") to push and pull.'} />
    {:else}
      <div class="grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] gap-3">
        {#each remotes as r (r.name)}
          {@const web = webUrl(r.fetchUrl)}
          <div class="card card-border bg-base-200">
            <div class="card-body p-4 gap-2">
              <div class="flex items-center gap-2">
                <b class="flex-1">☁ {r.name}</b>
                <button class="btn btn-sm" onclick={() => act('fetch', { remote: r.name, prune: true }, { success: `Fetched ${r.name}`, label: `Fetching ${r.name}` })}>Fetch</button>
                <button class="btn btn-ghost btn-sm" onclick={(e) => contextMenu(e, menu(r))}>⋯</button>
              </div>
              <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                <span class="opacity-60">Fetch</span>
                <button class="font-mono break-all text-left hover:underline" title="Copy" onclick={() => copyText(r.fetchUrl)}>{r.fetchUrl}</button>
                {#if r.pushUrl !== r.fetchUrl}
                  <span class="opacity-60">Push</span>
                  <button class="font-mono break-all text-left hover:underline" onclick={() => copyText(r.pushUrl)}>{r.pushUrl}</button>
                {/if}
              </div>
              {#if web}<a href={web} target="_blank" rel="noopener" class="link link-primary text-xs">Open in browser ↗</a>{/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>
