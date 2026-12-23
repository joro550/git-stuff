<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { formDialog, confirmDialog } from '../lib/ui.svelte.js';
  import Badge from '../components/Badge.svelte';
  import CodeHosting from '../components/CodeHosting.svelte';
  import NotificationSettings from '../components/NotificationSettings.svelte';
  import RepositoryHealth from '../components/RepositoryHealth.svelte';
  import { tick } from 'svelte';

  let { params = {} } = $props();
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  const USEFUL = [
    ['pull.rebase', 'true', 'Rebase instead of merge when pulling'],
    ['fetch.prune', 'true', 'Remove deleted remote branches on fetch'],
    ['push.autoSetupRemote', 'true', 'Automatically set upstream on first push'],
    ['rebase.autoStash', 'true', 'Stash local changes automatically before rebasing'],
    ['rerere.enabled', 'true', 'Remember how you resolved conflicts and reuse it'],
    ['init.defaultBranch', 'main', 'Default branch name for new repos'],
    ['core.autocrlf', 'input', 'Line ending conversion (Windows: true, others: input)'],
    ['merge.conflictStyle', 'zdiff3', 'Show the base version inside conflict markers'],
  ];

  let entries = $state.raw(null);
  let error = $state(null);
  let filter = $state('');
  let name = $state('');
  let email = $state('');
  let scope = $state('local');

  function get(key, sc) {
    const list = (entries || []).filter((e) => e.key === key && (!sc || e.scope === sc));
    return list.length ? list[list.length - 1].value : '';
  }

  async function load() {
    try {
      entries = (await api('config')).entries;
      error = null;
      name = get('user.name', 'local') || get('user.name');
      email = get('user.email', 'local') || get('user.email');
    } catch (err) {
      error = err.message;
    }
  }
  onMount(async () => {
    await load();
    if (params.section) {
      await tick();
      document.getElementById(params.section)?.scrollIntoView({ block: 'start' });
    }
  });

  const filtered = $derived((entries || []).filter((e) => !filter || e.key.includes(filter.toLowerCase()) || e.value.toLowerCase().includes(filter.toLowerCase())));

  async function saveIdentity() {
    await act('setConfig', { scope, key: 'user.name', value: name.trim() }, { refresh: false });
    await act('setConfig', { scope, key: 'user.email', value: email.trim() }, { success: 'Identity saved' });
    load();
  }

  async function set(key, value, sc) {
    await act('setConfig', { key, value, scope: sc }, { success: `Set ${key}`, refresh: false });
    load();
  }

  async function edit(e) {
    const v = await formDialog(e.key ? `Edit ${e.key}` : 'Add config entry', [
      { name: 'key', label: 'Key', value: e.key, placeholder: 'section.name' },
      { name: 'value', label: 'Value', value: e.value },
      { name: 'scope', label: 'Scope', type: 'select', options: ['local', 'global'], value: e.scope },
    ], { confirmLabel: 'Save', validate: (x) => (!/^[\w.-]+\.[\w-]+$/.test(x.key.trim()) ? 'Key must look like section.name' : null) });
    if (v) set(v.key.trim(), v.value, v.scope);
  }

  async function unset(e) {
    if (!(await confirmDialog(`Unset ${e.key}?`, `Removes it from ${e.scope} config.`, { danger: true, confirmLabel: 'Unset' }))) return;
    await act('setConfig', { key: e.key, scope: e.scope, unset: true }, { success: `Unset ${e.key}`, refresh: false });
    load();
  }
</script>

<div class="pane">
  <div class="pane-toolbar"><b>Settings</b></div>
  <div class="pane-scroll p-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !entries}
      <Spinner />
    {:else}
      <div class="flex flex-col gap-4 max-w-5xl">
        <div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
          <h3 class="card-title text-base">Commit identity</h3>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
            <fieldset class="fieldset"><legend class="fieldset-legend">Name</legend><input class="input input-sm w-full" bind:value={name} /></fieldset>
            <fieldset class="fieldset"><legend class="fieldset-legend">Email</legend><input class="input input-sm w-full" bind:value={email} /></fieldset>
            <fieldset class="fieldset"><legend class="fieldset-legend">Save to</legend>
              <select class="select select-sm w-full" bind:value={scope}>
                <option value="local">This repository only</option>
                <option value="global">Global (all repositories)</option>
              </select>
            </fieldset>
          </div>
          <div class="text-xs opacity-60">Currently committing as: {app.overview?.user.name || '(unset)'} &lt;{app.overview?.user.email || 'unset'}&gt;</div>
          <div class="card-actions"><button class="btn btn-primary btn-sm" onclick={saveIdentity}>Save identity</button></div>
        </div></div>

        <CodeHosting />

        <RepositoryHealth />

        <NotificationSettings />

        <div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
          <h3 class="card-title text-base">Recommended settings</h3>
          <div class="overflow-x-auto">
            <table class="table table-sm">
              <tbody>
                {#each USEFUL as [key, val, desc] (key)}
                  {@const cur = get(key)}
                  <tr>
                    <td><code>{key}</code></td>
                    <td class="text-xs opacity-70">{desc}</td>
                    <td>{#if cur}<code>{cur}</code>{:else}<span class="text-xs opacity-50">unset</span>{/if}</td>
                    <td class="text-right whitespace-nowrap">
                      {#if cur !== val}
                        <button class="btn btn-xs btn-soft btn-primary" onclick={() => set(key, val, 'global')}>Set {val} (global)</button>
                      {:else}
                        <span class="text-success">✓</span>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div></div>

        <div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
          <div class="flex items-center gap-2">
            <h3 class="card-title text-base flex-1">All configuration</h3>
            <input type="search" class="input input-sm w-56" placeholder="Filter…" bind:value={filter} />
            <button class="btn btn-sm" onclick={() => edit({ key: '', value: '', scope: 'local' })}>+ Add</button>
          </div>
          <div class="overflow-x-auto">
            <table class="table table-sm table-zebra">
              <tbody>
                {#each filtered as e, i (e.scope + e.key + i)}
                  <tr class="hover:bg-base-content/5">
                    <td><Badge kind={e.scope === 'local' ? 'info' : e.scope === 'global' ? 'branch' : 'neutral'}>{e.scope}</Badge></td>
                    <td><code>{e.key}</code></td>
                    <td class="max-w-md truncate" title="{e.value}&#10;{e.origin || ''}">{e.value}</td>
                    <td class="text-right whitespace-nowrap">
                      {#if e.scope === 'local' || e.scope === 'global'}
                        <button class="btn btn-ghost btn-xs" title="Edit" onclick={() => edit(e)}>✎</button>
                        <button class="btn btn-ghost btn-xs text-error" title="Unset" onclick={() => unset(e)}>✕</button>
                      {/if}
                    </td>
                  </tr>
                {:else}
                  <tr><td colspan="4"><Empty text="No matching entries" /></td></tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div></div>
      </div>
    {/if}
  </div>
</div>
