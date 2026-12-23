<script>
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { path, revision, line, symbol, close } = $props();
  const key = `investigations:${JSON.stringify(app.repo)}`;
  let title = $state(symbol || path || '');
  let notes = $state('');
  let entries = $state.raw([]);
  let error = $state(null);

  try {
    const stored = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(stored) || !stored.every((item) => item && typeof item.id === 'string'
      && typeof item.title === 'string' && typeof item.notes === 'string'
      && typeof item.path === 'string' && typeof item.revision === 'string'
      && (item.line == null || Number.isInteger(item.line)))) throw new Error('Invalid saved investigation data');
    entries = stored;
  } catch (err) {
    error = `Could not load investigations: ${err.message}`;
  }

  function save() {
    if (!path || !title.trim() || error) return;
    const next = [{ id: crypto.randomUUID(), title: title.trim(), notes, path, revision, line: line || null }, ...entries];
    try {
      localStorage.setItem(key, JSON.stringify(next));
      entries = next;
      title = '';
      notes = '';
    } catch (err) {
      error = `Could not save investigation: ${err.message}`;
    }
  }

  async function remove(item) {
    if (!(await confirmDialog('Delete investigation?', `Delete "${item.title}" from this browser?`, { confirmLabel: 'Delete', danger: true }))) return;
    try {
      const next = entries.filter((entry) => entry.id !== item.id);
      localStorage.setItem(key, JSON.stringify(next));
      entries = next;
    } catch (err) {
      error = `Could not delete investigation: ${err.message}`;
    }
  }
</script>

<div class="space-y-3 text-sm">
  <p>Investigations are private to this browser and are not shared with the repository.</p>
  {#if error}<ErrorBox message={error} />{/if}
  {#if path}
    <p>Current location: {path}{line ? `:${line}` : ''} at {revision}</p>
    <input class="input input-sm w-full" aria-label="Investigation title" placeholder="Title" bind:value={title} />
    <textarea class="textarea w-full" aria-label="Investigation notes" placeholder="Notes" bind:value={notes}></textarea>
    <button class="btn btn-sm" disabled={!title.trim() || !!error} onclick={save}>Save location</button>
  {:else}
    <p>Open a file to save a location.</p>
  {/if}
  <h4 class="font-bold">Saved locations</h4>
  {#each entries as item (item.id)}
    <div class="border border-base-300 rounded-box p-2">
      <button class="link font-semibold" onclick={() => { close(); navigate('files', { rev: item.revision, path: item.path, line: item.line }); }}>{item.title}</button>
      <span class="text-xs opacity-70"> — {item.path}{item.line ? `:${item.line}` : ''} ({item.revision})</span>
      {#if item.notes}<p class="whitespace-pre-wrap">{item.notes}</p>{/if}
      <button class="btn btn-ghost btn-xs" onclick={() => remove(item)}>Delete</button>
    </div>
  {:else}
    <p>No saved locations.</p>
  {/each}
</div>
