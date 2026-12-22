<script>
  // Dialog body: open a pull request for a local branch (pushes it first).
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { localBranchNames } from '../lib/actions.js';
  import { forgeLabel } from '../lib/stacks.js';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { branch: initialBranch = null, close } = $props();

  const branches = localBranchNames();
  let branch = $state(initialBranch || app.overview?.status.branch.head || branches[0] || '');
  let base = $state('');
  let title = $state('');
  let body = $state('');
  let draft = $state(false);
  let info = $state.raw(null);
  let error = $state(null);
  let loading = $state(false);
  let busy = $state(false);
  // Keep what the user typed when the branch or target changes; only fill in untouched fields.
  let edited = { title: false, body: false };

  let req = 0;
  async function refresh(keepBase = false) {
    const my = ++req;
    loading = true;
    error = null;
    try {
      const r = await api('prDraft', { branch, ...(keepBase && base ? { base } : {}) });
      if (my !== req) return;
      info = r;
      if (!keepBase || !base) base = r.base || '';
      if (!edited.title) title = r.title || '';
      if (!edited.body) body = r.body || '';
    } catch (err) {
      if (my === req) {
        error = err.message;
        info = null;
      }
    }
    if (my === req) loading = false;
  }

  onMount(() => refresh());

  const word = $derived(info?.forge?.type === 'gitlab' ? 'merge request' : 'pull request');
  const pushNote = $derived(!info ? '' : !info.pushed ? `${branch} is not on the remote yet; it will be pushed first.` : info.upToDate ? `${branch} is pushed and up to date.` : `${branch} has new commits; they will be pushed first.`);
  const canCreate = $derived(info && !info.existing && base && title.trim() && base !== info.head && info.commits.length > 0 && !busy);

  async function create() {
    busy = true;
    const r = await act('prCreate', { branch, base, title, body, draft }, { success: `Opened ${word}`, label: `Pushing ${branch} and opening the ${word}` });
    busy = false;
    if (r) close(r);
  }
</script>

<div class="flex flex-col gap-3 text-sm" data-new-pr>
  <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
    <fieldset class="fieldset">
      <legend class="fieldset-legend">Branch with your changes</legend>
      <select class="select select-sm w-full" bind:value={branch} onchange={() => refresh(false)}>
        {#each branches as b (b)}<option value={b}>{b}</option>{/each}
      </select>
    </fieldset>
    <fieldset class="fieldset">
      <legend class="fieldset-legend">Merge into</legend>
      <input class="input input-sm w-full" list="new-pr-bases" bind:value={base} onchange={() => refresh(true)} placeholder="main" />
      <datalist id="new-pr-bases">{#each info?.bases || [] as b (b)}<option value={b}></option>{/each}</datalist>
    </fieldset>
  </div>

  {#if error}
    <ErrorBox message={error} />
  {:else if !info}
    <Spinner />
  {:else}
    {#if info.existing}
      <div role="alert" class="alert alert-info alert-soft py-2">
        <span class="flex-1">{branch} already has an open {word}: <b>{info.existing.ref}</b> {info.existing.title}</span>
        <button class="btn btn-xs" onclick={() => close({ number: info.existing.number })}>Open it</button>
      </div>
    {/if}
    <fieldset class="fieldset">
      <legend class="fieldset-legend">Title</legend>
      <input class="input input-sm w-full" bind:value={title} oninput={() => (edited.title = true)} data-autofocus />
    </fieldset>
    <fieldset class="fieldset">
      <legend class="fieldset-legend">Description</legend>
      <textarea class="textarea w-full" rows="6" bind:value={body} oninput={() => (edited.body = true)} placeholder="What does this change and why?"></textarea>
    </fieldset>
    <label class="flex items-center gap-2"><input type="checkbox" class="checkbox checkbox-sm" bind:checked={draft} /> Open as a draft</label>

    <div class="text-xs flex flex-col gap-1">
      <div class="opacity-70">{pushNote}</div>
      {#if loading}
        <div class="opacity-60">Checking…</div>
      {:else if !info.commits.length}
        <div class="text-warning">{branch} has no commits that are not already in {base || 'the target'}.</div>
      {:else}
        <details>
          <summary class="cursor-pointer opacity-70">{info.commits.length} commit{info.commits.length === 1 ? '' : 's'} will be included</summary>
          <ul class="mt-1 max-h-32 overflow-auto font-mono">
            {#each info.commits as c (c.short)}<li><span class="opacity-60">{c.short}</span> {c.subject}</li>{/each}
          </ul>
        </details>
      {/if}
    </div>
  {/if}

  <div class="flex justify-end gap-2 mt-1">
    <button class="btn btn-sm" onclick={() => close(undefined)}>Cancel</button>
    <button class="btn btn-sm btn-primary" disabled={!canCreate} onclick={create}>Create {word}{info ? ` on ${forgeLabel(info.forge)}` : ''}</button>
  </div>
</div>
