<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app, useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, confirmDialog, copyText, modal } from '../lib/ui.svelte.js';
  import ReleaseBuilder from '../components/ReleaseBuilder.svelte';
  import { relTime, fmtDate } from '../lib/format.js';
  import { createTag, checkout, createBranch } from '../lib/actions.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let tags = $state.raw(null);
  let error = $state(null);
  let filter = $state('');

  async function load() {
    try {
      tags = (await api('tags')).tags;
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  const list = $derived(tags ? tags.filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase())) : []);

  async function del(t, remote) {
    if (!(await confirmDialog(`Delete tag ${t.name}?`, remote ? `The tag will also be deleted from ${remote}.` : 'Only the local tag is deleted.', { danger: true, confirmLabel: 'Delete' }))) return;
    act('deleteTag', { name: t.name, remote }, { success: `Deleted ${t.name}` });
  }

  function menu(t) {
    const remotes = app.overview?.remotes || [];
    return [
      { header: t.name },
      { label: 'View history', onClick: () => navigate('history', { ref: t.name }) },
      { label: 'Browse files', onClick: () => navigate('files', { rev: t.name }) },
      { label: 'Checkout (detached)', onClick: () => checkout(t.name, { detach: true }) },
      { label: 'Create branch from tag…', onClick: () => createBranch(t.name) },
      { label: 'Compare with HEAD', onClick: () => navigate('compare', { base: t.name, head: 'HEAD' }) },
      '-',
      ...remotes.map((r) => ({ label: `Push to ${r}`, onClick: () => act('pushTags', { remote: r, name: t.name }, { success: `Pushed ${t.name} to ${r}` }) })),
      { label: 'Copy name', onClick: () => copyText(t.name) },
      '-',
      { label: 'Delete locally…', danger: true, onClick: () => del(t, null) },
      ...remotes.map((r) => ({ label: `Delete locally and on ${r}…`, danger: true, onClick: () => del(t, r) })),
    ];
  }
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Tags</b>
    <input type="search" class="input input-xs w-56" placeholder="Filter tags…" bind:value={filter} />
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={() => modal({ title: 'Build release', wide: true, component: ReleaseBuilder, actions: [{ label: 'Close', primary: true }] })}>Build release…</button>
    <button class="btn btn-xs" onclick={() => act('fetch', { all: true, tags: true }, { success: 'Fetched tags', label: 'Fetching' })}>Fetch tags</button>
    <button class="btn btn-xs" onclick={() => act('pushTags', {}, { success: 'All tags pushed', label: 'Pushing' })}>Push all tags</button>
    <button class="btn btn-xs btn-primary" onclick={() => createTag('HEAD')}>+ New tag</button>
  </div>
  <div class="pane-scroll p-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !tags}
      <Spinner />
    {:else if !list.length}
      <Empty text={tags.length ? 'No tags match' : 'No tags yet'} />
    {:else}
      <div class="rounded-box border border-base-300 overflow-x-auto">
        <table class="table table-sm table-zebra">
          <thead><tr><th>Tag</th><th>Commit</th><th>Message</th><th>Date</th><th></th></tr></thead>
          <tbody>
            {#each list as t (t.name)}
              <tr class="hover:bg-base-content/5" oncontextmenu={(e) => contextMenu(e, menu(t))}>
                <td class="whitespace-nowrap">
                  <button class="font-bold hover:underline" onclick={() => navigate('history', { ref: t.name })}>🏷 {t.name}</button>
                  {#if t.annotated}<Badge kind="tag" title="Annotated by {t.tagger}" class="ml-1">annotated</Badge>{/if}
                </td>
                <td><button class="sha hover:underline" onclick={() => navigate('history', { ref: t.name, sha: t.sha })}>{t.sha.slice(0, 7)}</button></td>
                <td class="max-w-md truncate" title={t.subject}>{t.subject}</td>
                <td class="text-xs opacity-60 whitespace-nowrap" title={fmtDate(t.date)}>{relTime(t.date)}</td>
                <td class="text-right"><button class="btn btn-ghost btn-xs" onclick={(e) => contextMenu(e, menu(t))}>⋯</button></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</div>
