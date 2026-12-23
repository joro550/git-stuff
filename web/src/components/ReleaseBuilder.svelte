<script>
  import { api } from '../lib/api.js';
  import { confirmDialog, toast } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let from = $state('');
  let to = $state('HEAD');
  let tag = $state('');
  let title = $state('');
  let notes = $state('');
  let result = $state.raw(null);
  let error = $state(null);
  let busy = $state(false);

  async function generate() {
    busy = true;
    error = null;
    result = null;
    const previous = from.trim();
    const target = to.trim();
    try {
      const generated = await api('releaseNotes', { from: previous, to: target });
      if (previous !== from.trim() || target !== to.trim()) return;
      result = generated;
      notes = generated.notes;
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([notes], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'release-notes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function publish() {
    if (!result || !tag.trim() || !title.trim()) return;
    const description = result.type === 'azure'
      ? 'Azure DevOps will create a remote Git tag only. Release notes are not published; download them separately.'
      : 'This pushes a remote tag and publishes the release. If publishing fails after the tag is pushed, the tag remains.';
    if (!(await confirmDialog(`Publish ${tag.trim()}?`, `${description}\n\nTarget: ${result.toSha}\n${result.warnings.length ? '\nThe generated notes have warnings; check them before continuing.' : ''}`, { danger: true, confirmLabel: 'Publish' }))) return;
    busy = true;
    error = null;
    try {
      const published = await api('publishRelease', { tag: tag.trim(), title: title.trim(), sha: result.toSha, notes });
      toast(published.type === 'azure' ? 'Remote tag created; release notes were not published' : 'Release published', 'success');
      result = null;
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
  }
</script>

<div class="flex flex-col gap-3">
  <p class="text-sm">Generate notes from merged requests between two local revisions. Fetch the relevant commits first.</p>
  <div class="grid grid-cols-2 gap-2">
    <label class="fieldset"><span class="fieldset-legend">Previous tag or revision</span><input class="input input-sm w-full" bind:value={from} oninput={() => result = null} /></label>
    <label class="fieldset"><span class="fieldset-legend">Target revision</span><input class="input input-sm w-full" bind:value={to} oninput={() => result = null} /></label>
  </div>
  <div><button class="btn btn-sm" disabled={busy || !from.trim() || !to.trim()} onclick={generate}>Generate notes</button></div>
  {#if error}<ErrorBox message={error} />{/if}
  {#if result}
    <p class="text-xs opacity-70">{result.count} merged requests · target {result.toSha.slice(0, 8)}</p>
    {#each result.warnings as warning}<p class="text-warning text-xs">{warning}</p>{/each}
    <div class="grid grid-cols-2 gap-2">
      <label class="fieldset"><span class="fieldset-legend">New tag</span><input class="input input-sm w-full" bind:value={tag} /></label>
      <label class="fieldset"><span class="fieldset-legend">Release title</span><input class="input input-sm w-full" bind:value={title} /></label>
    </div>
    <label class="fieldset"><span class="fieldset-legend">Release notes</span><textarea class="textarea w-full font-mono" rows="10" bind:value={notes}></textarea></label>
    {#if result.type === 'azure'}<p class="text-warning text-sm">Azure creates only a Git tag. Download the notes before publishing.</p>{/if}
    <div class="flex gap-2"><button class="btn btn-sm" onclick={download}>Download notes</button><button class="btn btn-sm btn-primary" disabled={busy || !tag.trim() || !title.trim()} onclick={publish}>Publish…</button></div>
  {/if}
</div>
