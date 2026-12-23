<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { confirmDialog, formDialog, toast } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';
  import Spinner from './Spinner.svelte';

  let { number, sha } = $props();
  let result = $state.raw(null);
  let error = $state(null);
  let busy = $state(false);
  const label = $derived(result?.type === 'github' ? 'GitHub username' : result?.type === 'gitlab' ? 'GitLab numeric user ID' : 'Azure DevOps identity ID');

  async function load() {
    try {
      result = await api('prReviewers', { number });
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);

  async function change(action, id) {
    busy = true;
    try {
      await api('prSetReviewer', { number, sha, action, id });
      toast(`Reviewer ${action === 'add' ? 'requested' : 'removed'}`, 'success');
      await load();
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
  }

  async function add() {
    const v = await formDialog('Request reviewer', [{ name: 'id', label }], {
      confirmLabel: 'Request', validate: (v) => v.id.trim() ? null : `Enter a ${label}`,
    });
    if (v) await change('add', v.id.trim());
  }

  async function remove(reviewer) {
    if (await confirmDialog('Remove reviewer?', `Remove ${reviewer.name} from this review request?`, { danger: true, confirmLabel: 'Remove' })) await change('remove', reviewer.id);
  }
</script>

<div class="flex flex-col gap-2">
  {#if error}<ErrorBox message={error} />{/if}
  {#if !result && !error}<Spinner label="Loading reviewers…" />
  {:else if result}
    <p class="text-sm opacity-70">GitLab requires a numeric user ID; Azure DevOps requires an identity ID. Required or policy reviewers may not be removable.</p>
    {#each result.reviewers as reviewer (reviewer.id)}
      <div class="flex items-center gap-2 text-sm"><span class="flex-1">{reviewer.name} <span class="opacity-60">{reviewer.id}</span></span><button class="btn btn-xs" disabled={busy} onclick={() => remove(reviewer)}>Remove</button></div>
    {:else}<p class="text-sm opacity-60">No requested reviewers.</p>{/each}
    <div><button class="btn btn-sm" disabled={busy} onclick={add}>+ Request reviewer</button></div>
  {/if}
</div>
