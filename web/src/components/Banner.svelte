<script>
  // Banners for in-progress operations (merge/rebase/cherry-pick/revert), detached HEAD and bisect.
  import { act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { createBranch } from '../lib/actions.js';
  import { refreshOverview } from '../lib/session.js';

  const ov = $derived(app.overview);
  const op = $derived(ov.state.op);
  const detail = $derived(ov.state.detail);
  const conflicts = $derived(ov.status.conflicted.length);
  const stackSync = $derived(ov.stack?.sync);

  const text = $derived.by(() => {
    if (op === 'rebase') return `Rebase in progress${detail?.step ? ` (${detail.step}/${detail.total})` : ''}${detail?.headName ? ` on ${detail.headName}` : ''}${detail?.onto ? ` onto ${detail.onto.slice(0, 7)}` : ''}.`;
    if (op === 'merge') return `Merge in progress${detail?.message ? `: ${detail.message.split('\n')[0]}` : ''}.`;
    if (op === 'cherry-pick') return `Cherry-pick of ${detail?.head?.slice(0, 7)} in progress.`;
    if (op === 'revert') return `Revert of ${detail?.head?.slice(0, 7)} in progress.`;
    return `${op} in progress.`;
  });

  async function ctl(action) {
    const r = await act('opControl', { op, action }, { success: action === 'abort' || !stackSync ? `${op} ${action}` : undefined });
    // Part of a stack sync: once the stopped branch is done, carry on with the rest of the stack.
    if (r && stackSync && action !== 'abort') {
      await refreshOverview();
      if (!app.overview.state.op) act('stackSyncResume', {}, { success: 'Stack synced', label: 'Syncing the rest of the stack' });
    }
  }
  const resume = () => act('stackSyncResume', {}, { success: 'Stack synced', label: 'Syncing stack' });
  const cancelSync = () => act('stackSyncCancel', {}, { success: 'Stack sync cancelled' });
  const bisect = (verdict) => act('bisectMark', { verdict }, {});
  const cls = 'alert alert-soft rounded-none border-x-0 border-t-0 py-2';
</script>

{#if op}
  <div role="alert" class="{cls} {conflicts ? 'alert-error' : 'alert-warning'}">
    <span class="flex-1">
      {text}
      {#if stackSync}<b>Stack sync paused at {stackSync.branch} ({stackSync.remaining.length - 1} more after it).</b>{/if}
      {#if conflicts}<b>{conflicts} conflicted file{conflicts > 1 ? 's' : ''} — resolve, then continue.</b>{:else}No conflicts left — you can continue.{/if}
    </span>
    <div class="flex gap-2">
      {#if conflicts}<button class="btn btn-sm" onclick={() => navigate('changes')}>Resolve conflicts</button>{/if}
      <button class="btn btn-sm btn-primary" onclick={() => ctl('continue')}>Continue</button>
      {#if op !== 'merge'}<button class="btn btn-sm" onclick={() => ctl('skip')}>Skip</button>{/if}
      <button class="btn btn-sm btn-error" onclick={() => ctl('abort')}>Abort</button>
    </div>
  </div>
{:else if stackSync?.running}
  <div role="status" class="{cls} alert-info">
    <span class="loading loading-spinner loading-xs"></span>
    <span class="flex-1">Syncing stack{stackSync.branch ? ` — ${stackSync.branch}` : ''}…</span>
  </div>
{:else if stackSync}
  <div role="alert" class="{cls} alert-warning">
    <span class="flex-1">
      Stack sync paused{stackSync.branch ? ` at ${stackSync.branch}` : ''} — {stackSync.remaining.length} branch(es) left{stackSync.where && stackSync.where.toLowerCase() !== ov.top.toLowerCase() ? ` (stopped in worktree ${stackSync.where})` : ''}.
    </span>
    <div class="flex gap-2">
      <button class="btn btn-sm btn-primary" onclick={resume}>Resume</button>
      <button class="btn btn-sm" onclick={cancelSync}>Cancel sync</button>
    </div>
  </div>
{:else if ov.status.branch.detached && ov.status.branch.oid && !ov.state.bisecting}
  <div role="alert" class="{cls} alert-info">
    <span class="flex-1">HEAD is detached at {ov.status.branch.oid.slice(0, 7)}. Commits made here are not on any branch.</span>
    <button class="btn btn-sm" onclick={() => createBranch('HEAD')}>Create branch here</button>
  </div>
{/if}
{#if ov.state.bisecting}
  <div role="alert" class="{cls} alert-info">
    <span class="flex-1">Bisect in progress — test this commit and mark it.</span>
    <div class="flex gap-2">
      <button class="btn btn-sm btn-success" onclick={() => bisect('good')}>Good</button>
      <button class="btn btn-sm btn-warning" onclick={() => bisect('bad')}>Bad</button>
      <button class="btn btn-sm" onclick={() => bisect('skip')}>Skip</button>
      <button class="btn btn-sm" onclick={() => navigate('bisect')}>Open Bisect</button>
      <button class="btn btn-sm btn-error" onclick={() => act('bisectReset', {}, { success: 'Bisect ended' })}>End bisect</button>
    </div>
  </div>
{/if}
