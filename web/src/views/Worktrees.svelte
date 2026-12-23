<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app, useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, formDialog, confirmDialog, copyText, toast } from '../lib/ui.svelte.js';
  import { relTime } from '../lib/format.js';
  import { openRepo } from '../lib/session.js';
  import { refNames, localBranchNames } from '../lib/actions.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import TaskWorkspaces from '../components/TaskWorkspaces.svelte';

  let { params } = $props();
  let list = $state.raw(null);
  let error = $state(null);

  async function load() {
    try {
      list = (await api('worktrees')).worktrees;
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(() => {
    load();
    if (params.new) addWorktree(params.branch);
  });
  useRefresh(load);

  function menu(w, i) {
    return [
      { header: w.path },
      { label: 'Copy path', onClick: () => copyText(w.path) },
      i > 0 ? { label: w.locked ? 'Unlock' : 'Lock…', onClick: () => lock(w) } : null,
      i > 0 && !w.prunable ? { label: 'Move…', onClick: () => move(w) } : null,
      i > 0 ? '-' : null,
      i > 0 && !w.current ? { label: 'Remove worktree…', danger: true, onClick: () => remove(w) } : null,
      i > 0 && w.current ? { label: 'Cannot remove the open worktree', disabled: true } : null,
    ];
  }

  async function lock(w) {
    if (w.locked) return act('lockWorktree', { path: w.path, unlock: true }, { success: 'Unlocked' });
    const v = await formDialog('Lock worktree', [{ name: 'reason', label: 'Reason (optional)' }], { confirmLabel: 'Lock' });
    if (v) act('lockWorktree', { path: w.path, reason: v.reason }, { success: 'Locked' });
  }

  async function move(w) {
    const v = await formDialog('Move worktree', [{ name: 'newPath', label: 'New path', value: w.path }], { confirmLabel: 'Move' });
    if (v && v.newPath.trim() !== w.path) act('moveWorktree', { path: w.path, newPath: v.newPath.trim() }, { success: 'Worktree moved' });
  }

  async function remove(w) {
    const r = await confirmDialog(`Remove worktree ${w.branch || w.path}?`,
      `The folder ${w.path} will be deleted. The branch itself is kept.${w.changes ? `\n\nIt has ${w.changes} uncommitted change(s)!` : ''}`,
      { danger: true, confirmLabel: 'Remove', checkboxes: [{ name: 'force', label: 'Force (discard uncommitted changes / remove locked)' }] });
    if (r) act('removeWorktree', { path: w.path, force: r.force }, { success: 'Worktree removed' });
  }

  async function prune() {
    try {
      const preview = await api('pruneWorktrees', { dryRun: true });
      if (!preview.output) return toast('No stale worktree records to prune', 'info');
      const ok = await confirmDialog('Prune stale worktree records?', 'Git will remove stale worktree metadata. Existing worktree folders and branches are not deleted.', {
        danger: true, confirmLabel: 'Prune', details: preview.output,
      });
      if (ok) await act('pruneWorktrees', {}, { success: 'Pruned stale worktree records' });
    } catch (err) {
      error = err.message;
    }
  }

  async function addWorktree(preBranch) {
    const top = app.overview.top;
    const base = top.replace(/[\\/][^\\/]+$/, '');
    const sep = top.includes('\\') ? '\\' : '/';
    const suggest = (b) => `${base}${sep}${app.overview.name}-${(b || 'wt').replace(/[\\/]/g, '-')}`;
    const isRemote = preBranch && !localBranchNames().includes(preBranch) && refNames().includes(preBranch);
    const v = await formDialog('Add worktree', [
      {
        name: 'mode', label: 'Branch', type: 'radio', value: preBranch && !isRemote ? 'existing' : 'new', options: [
          { value: 'new', label: 'Create a new branch' },
          { value: 'existing', label: 'Use an existing local branch' },
          { value: 'detach', label: 'Detached HEAD at a commit' },
        ],
      },
      { name: 'newBranch', label: 'New branch name', value: isRemote ? preBranch.slice(preBranch.indexOf('/') + 1) : '', placeholder: 'feature/x' },
      { name: 'ref', label: 'Existing branch / start point', value: preBranch || app.overview.status.branch.head || 'HEAD', list: refNames() },
      { name: 'path', label: 'Folder', value: suggest(preBranch), hint: 'Created if it does not exist' },
      { name: 'open', label: 'Open the new worktree in gitstuff', type: 'checkbox', value: false },
    ], {
      confirmLabel: 'Add worktree',
      intro: 'For a new branch, "start point" is where the branch begins.',
      validate: (x) => (!x.path.trim() ? 'Folder is required' : x.mode === 'new' && !x.newBranch.trim() ? 'New branch name is required' : null),
    });
    if (!v) return;
    const r = await act('addWorktree', {
      path: v.path.trim(),
      newBranch: v.mode === 'new' ? v.newBranch.trim() : undefined,
      ref: v.ref.trim() || undefined,
      detach: v.mode === 'detach',
    }, { success: 'Worktree added' });
    if (r && v.open) openRepo(r.path);
  }
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Worktrees</b>
    <span class="text-xs opacity-60">Check out several branches at once in separate folders.</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={prune}>Prune stale…</button>
    <button class="btn btn-xs btn-primary" onclick={() => addWorktree()}>+ Add worktree</button>
  </div>
  <div class="pane-scroll p-4">
    <TaskWorkspaces />
    {#if error}
      <ErrorBox message={error} />
    {:else if !list}
      <Spinner />
    {:else if !list.length}
      <Empty text="No worktrees" />
    {:else}
      <div class="grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] gap-3">
        {#each list as w, i (w.path)}
          <div class="card card-border bg-base-200 {w.current ? 'border-primary' : ''} {w.prunable ? 'opacity-60' : ''}">
            <div class="card-body p-4 gap-2">
              <div class="flex items-start gap-3">
                <span class="text-xl text-primary">{i === 0 ? '◆' : '⧉'}</span>
                <div class="flex-1 min-w-0">
                  <div class="flex flex-wrap items-center gap-1">
                    <b>{w.branch || (w.detached ? `detached @ ${w.head?.slice(0, 7)}` : w.bare ? '(bare)' : '?')}</b>
                    {#if i === 0}<Badge>main</Badge>{/if}
                    {#if w.current}<Badge kind="head">open here</Badge>{/if}
                    {#if w.locked}<Badge kind="tag" title={w.locked}>🔒 locked</Badge>{/if}
                    {#if w.prunable}<Badge kind="danger" title={w.prunable}>stale</Badge>{/if}
                  </div>
                  <button class="text-xs opacity-60 truncate max-w-full hover:underline" title="Copy path" onclick={() => copyText(w.path)}>{w.path}</button>
                </div>
                <div class="text-right text-xs">
                  {#if w.changes != null}<div class={w.changes ? 'text-warning' : 'opacity-60'}>{w.changes ? `${w.changes} changed file(s)` : 'clean'}</div>{/if}
                  {#if w.date}<div class="opacity-60">{relTime(w.date)}</div>{/if}
                </div>
              </div>
              {#if w.subject}<div class="text-xs truncate"><code class="sha">{w.head?.slice(0, 7)}</code> {w.subject}</div>{/if}
              <div class="card-actions">
                {#if !w.current && !w.prunable}<button class="btn btn-sm btn-primary" onclick={() => openRepo(w.path)}>Open in gitstuff</button>{/if}
                {#if !w.prunable}<button class="btn btn-sm" onclick={() => act('reveal', { path: w.path }, { refresh: false })}>Reveal folder</button>{/if}
                {#if w.branch}<button class="btn btn-sm" onclick={() => navigate('history', { ref: w.branch })}>History</button>{/if}
                <button class="btn btn-sm" onclick={(e) => contextMenu(e, menu(w, i))}>More ▾</button>
              </div>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>
