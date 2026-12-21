<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, formDialog, confirmDialog, toast, copyText } from '../lib/ui.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';
  import { checkout, createBranch, deleteBranches, mergeInto, rebaseOnto, interactiveRebase, refNames } from '../lib/actions.js';
  import { syncStack, setStackParent, removeFromStack } from '../lib/stacks.js';
  import Badge from '../components/Badge.svelte';
  import Toggle from '../components/Toggle.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  let data = $state.raw(null);
  let error = $state(null);
  let filter = $state(params.filter || '');
  let mergedOnly = $state(false);

  async function load() {
    try {
      data = await api('branches');
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  const match = (b) => (!filter || b.name.toLowerCase().includes(filter.toLowerCase())) && (!mergedOnly || b.merged);
  const local = $derived(data ? data.local.filter(match) : []);
  const remote = $derived(data ? data.remote.filter(match) : []);
  const byRemote = $derived.by(() => {
    const groups = {};
    for (const b of remote) (groups[b.remote] ||= []).push(b);
    return Object.entries(groups);
  });

  function checkoutRemote(b, tracked) {
    if (tracked) return checkout(tracked.name);
    return act('checkoutRemote', { remoteBranch: b.name }, { success: `Checked out ${b.branch} tracking ${b.name}` });
  }

  const trackedBy = (b) => data.local.find((l) => l.upstream === b.name);

  function localMenu(b) {
    const cur = data.head;
    return [
      { header: b.name },
      !b.current ? { label: 'Checkout', onClick: () => checkout(b.name) } : null,
      { label: 'View history', onClick: () => navigate('history', { ref: b.name }) },
      { label: 'New branch from here…', onClick: () => createBranch(b.name) },
      { label: 'New worktree from this branch…', disabled: !!b.worktree, onClick: () => navigate('worktrees', { new: '1', branch: b.name }) },
      '-',
      { label: 'Stack a new branch on top…', onClick: () => createBranch(b.name) },
      b.stackParent ? { label: `Sync with ${b.stackParent} (and branches above)…`, onClick: () => syncStack(b.name) } : null,
      { label: b.stackParent ? 'Change stack parent…' : 'Add to a stack…', onClick: () => setStackParent(b.name, b.stackParent) },
      b.stackParent ? { label: 'Remove from stack…', onClick: () => removeFromStack({ name: b.name, parent: b.stackParent, children: data.local.filter((x) => x.stackParent === b.name), gone: b.gone, current: b.current }) } : null,
      '-',
      cur && !b.current ? { label: `Merge ${b.name} into ${cur}…`, onClick: () => mergeInto(b.name) } : null,
      cur && !b.current ? { label: `Rebase ${cur} onto ${b.name}…`, onClick: () => rebaseOnto(b.name) } : null,
      b.current && b.upstream ? { label: `Interactive rebase onto ${b.upstream}…`, onClick: () => interactiveRebase(b.upstream) } : null,
      cur && !b.current ? { label: `Compare with ${cur}`, onClick: () => navigate('compare', { base: cur, head: b.name }) } : null,
      b.upstream ? { label: `Compare with ${b.upstream}`, onClick: () => navigate('compare', { base: b.upstream, head: b.name }) } : null,
      '-',
      { label: b.current ? 'Push' : 'Push this branch', onClick: () => act('push', { branch: b.name }, { success: `Pushed ${b.name}`, label: 'Pushing' }) },
      b.upstream && b.behind && !b.ahead ? { label: `Fast-forward to ${b.upstream}`, onClick: () => act('fastForward', { branch: b.name }, { success: `${b.name} fast-forwarded` }) } : null,
      { label: 'Set upstream…', onClick: () => setUpstream(b) },
      b.upstream ? { label: 'Unset upstream', onClick: () => act('setUpstream', { branch: b.name }, { success: 'Upstream removed' }) } : null,
      '-',
      { label: 'Rename…', onClick: () => rename(b) },
      { label: 'Copy name', onClick: () => copyText(b.name) },
      !b.current ? { label: 'Delete…', danger: true, onClick: () => deleteBranches([b.name], { mergedHint: b.merged }) } : null,
      b.upstream && !b.gone ? { label: `Delete remote branch ${b.upstream}…`, danger: true, onClick: () => deleteRemote(b.upstream) } : null,
    ];
  }

  function remoteMenu(b) {
    const cur = data.head;
    const tracked = trackedBy(b);
    return [
      { header: b.name },
      { label: tracked ? `Switch to ${tracked.name}` : 'Checkout as local tracking branch', onClick: () => checkoutRemote(b, tracked) },
      { label: 'Checkout as new local branch…', onClick: async () => {
        const v = await formDialog('Checkout remote branch', [{ name: 'name', label: 'Local branch name', value: b.branch }], { confirmLabel: 'Checkout' });
        if (v) act('checkoutRemote', { remoteBranch: b.name, localName: v.name.trim() }, { success: `Checked out ${v.name}` });
      } },
      { label: 'View history', onClick: () => navigate('history', { ref: b.name }) },
      cur ? { label: `Merge into ${cur}…`, onClick: () => mergeInto(b.name) } : null,
      cur ? { label: `Rebase ${cur} onto this…`, onClick: () => rebaseOnto(b.name) } : null,
      cur ? { label: `Compare with ${cur}`, onClick: () => navigate('compare', { base: b.name, head: cur }) } : null,
      { label: 'New worktree from this branch…', onClick: () => navigate('worktrees', { new: '1', branch: b.name }) },
      '-',
      { label: 'Copy name', onClick: () => copyText(b.name) },
      { label: 'Delete from remote…', danger: true, onClick: () => deleteRemote(b.name) },
    ];
  }

  async function deleteRemote(full) {
    const i = full.indexOf('/');
    const remoteName = full.slice(0, i);
    const branch = full.slice(i + 1);
    if (!(await confirmDialog(`Delete ${branch} on ${remoteName}?`, `This runs "git push ${remoteName} --delete ${branch}" and removes the branch for everyone.`, { danger: true, confirmLabel: 'Delete remote branch' }))) return;
    act('deleteRemoteBranch', { remote: remoteName, branch }, { success: `Deleted ${full}`, label: 'Deleting' });
  }

  async function rename(b) {
    const v = await formDialog(`Rename ${b.name}`, [{ name: 'name', label: 'New name', value: b.name }], { confirmLabel: 'Rename' });
    if (v && v.name.trim() && v.name.trim() !== b.name) act('renameBranch', { oldName: b.name, newName: v.name.trim() }, { success: 'Branch renamed' });
  }

  async function setUpstream(b) {
    const remotes = refNames({ tags: false }).filter((n) => data.remote.some((r) => r.name === n));
    const v = await formDialog(`Set upstream for ${b.name}`, [
      { name: 'upstream', label: 'Upstream branch', value: b.upstream || `origin/${b.name}`, list: remotes },
    ], { confirmLabel: 'Set upstream' });
    if (v) act('setUpstream', { branch: b.name, upstream: v.upstream.trim() }, { success: 'Upstream set' });
  }

  async function pickAndDelete(title, intro, candidates, force = false) {
    const r = await confirmDialog(title, intro, {
      danger: true,
      confirmLabel: 'Delete selected',
      checkboxes: [
        ...candidates.map((b, i) => ({ name: `b${i}`, label: `${b.name} — ${relTime(b.date)}`, checked: true })),
        { name: 'force', label: 'Force delete (-D)', checked: force },
      ],
    });
    if (!r) return;
    const names = candidates.filter((_, i) => r[`b${i}`]).map((b) => b.name);
    if (names.length) act('deleteBranch', { names, force: r.force }, { success: `Deleted ${names.length} branch(es)` });
  }

  function cleanupMerged() {
    const candidates = data.local.filter((b) => b.merged && !b.current && !b.worktree && !/^(main|master|develop|dev|trunk)$/.test(b.name));
    if (!candidates.length) return toast('No merged branches to clean up', 'info');
    pickAndDelete('Delete merged branches', `These local branches are fully merged into ${data.head || 'HEAD'}:`, candidates);
  }

  function cleanupGone() {
    const candidates = data.local.filter((b) => b.gone && !b.current && !b.worktree);
    if (!candidates.length) return toast('No branches with a deleted upstream. (Fetch with prune first.)', 'info');
    pickAndDelete('Delete branches whose upstream is gone', 'The remote branches these tracked were deleted:', candidates, true);
  }
</script>

{#snippet title(text, n)}
  <h3 class="flex items-center gap-2 mt-4 mb-2 font-semibold">{text} <span class="badge badge-sm badge-ghost">{n}</span></h3>
{/snippet}

<div class="pane">
  <div class="pane-toolbar">
    <b>Branches</b>
    <input type="search" class="input input-xs w-56" placeholder="Filter branches…" bind:value={filter} />
    <Toggle label="Merged only" title="Only show branches merged into HEAD" bind:checked={mergedOnly} />
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={() => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' })}>⇣ Fetch & prune</button>
    <button class="btn btn-xs" disabled={!data} onclick={cleanupMerged}>Clean up merged…</button>
    <button class="btn btn-xs" disabled={!data} onclick={cleanupGone}>Clean up gone…</button>
    <button class="btn btn-xs btn-primary" onclick={() => createBranch()}>+ New branch</button>
  </div>
  <div class="pane-scroll px-4 pb-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !data}
      <Spinner />
    {:else}
      {@render title('Local branches', local.length)}
      {#if !local.length}
        <Empty text="No local branches match" />
      {:else}
        <div class="rounded-box border border-base-300 overflow-x-auto">
          <table class="table table-sm table-zebra">
            <thead><tr><th>Branch</th><th>Upstream</th><th>Last commit</th><th>Updated</th><th></th></tr></thead>
            <tbody>
              {#each local as b (b.name)}
                <tr class="hover:bg-base-content/5 {b.current ? 'bg-primary/10!' : ''}" oncontextmenu={(e) => contextMenu(e, localMenu(b))} ondblclick={() => !b.current && checkout(b.name)}>
                  <td class="whitespace-nowrap">
                    {#if b.current}<Badge kind="head" class="mr-1">HEAD</Badge>{/if}
                    <button class="font-bold hover:underline" onclick={() => navigate('history', { ref: b.name })}>{b.name}</button>
                    {#if b.stackParent}<button class="ml-1" title="Stacked on {b.stackParent}" onclick={() => navigate('stacks')}><Badge kind="info">☰ on {b.stackParent}</Badge></button>{/if}
                    {#if b.worktree && !b.current}<Badge kind="remote" title={b.worktree} class="ml-1">⧉ worktree</Badge>{/if}
                    {#if b.merged && !b.current}<Badge title="Fully merged into HEAD" class="ml-1">merged</Badge>{/if}
                  </td>
                  <td class="whitespace-nowrap">
                    {#if b.upstream}
                      <span class="flex items-center gap-1">
                        <span class="opacity-60">{b.upstream}</span>
                        {#if b.gone}<Badge kind="danger" title="Upstream branch was deleted">gone</Badge>{/if}
                        {#if b.ahead}<span class="font-semibold text-success">↑{b.ahead}</span>{/if}
                        {#if b.behind}<span class="font-semibold text-warning">↓{b.behind}</span>{/if}
                        {#if !b.gone && !b.ahead && !b.behind}<span class="text-xs opacity-50">✓</span>{/if}
                      </span>
                    {:else}
                      <span class="text-xs opacity-40">—</span>
                    {/if}
                  </td>
                  <td class="max-w-sm truncate" title={b.subject}><code class="sha">{b.shortSha}</code> {b.subject}</td>
                  <td class="text-xs opacity-60 whitespace-nowrap" title={fmtDate(b.date)}>{relTime(b.date)} · {b.author}</td>
                  <td class="whitespace-nowrap text-right">
                    {#if !b.current}<button class="btn btn-xs" onclick={() => checkout(b.name)}>Checkout</button>{/if}
                    <button class="btn btn-ghost btn-xs" onclick={(e) => contextMenu(e, localMenu(b))}>⋯</button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}

      {@render title('Remote branches', remote.length)}
      {#if !remote.length}
        <Empty text="No remote branches" sub="Add a remote and fetch to see remote branches." />
      {/if}
      {#each byRemote as [rn, list] (rn)}
        <div class="rounded-box border border-base-300 overflow-hidden mb-3">
          <div class="flex items-center gap-2 px-3 py-1.5 bg-base-200 border-b border-base-300">
            ☁ <b>{rn}</b>
            {#if data.remoteHeads[rn]}<span class="text-xs opacity-60">default: {data.remoteHeads[rn]}</span>{/if}
            <div class="flex-1"></div>
            <button class="btn btn-xs" onclick={() => act('fetch', { remote: rn, prune: true }, { success: `Fetched ${rn}`, label: `Fetching ${rn}` })}>Fetch</button>
          </div>
          <table class="table table-sm table-zebra">
            <tbody>
              {#each list as b (b.name)}
                {@const tracked = trackedBy(b)}
                <tr class="hover:bg-base-content/5" oncontextmenu={(e) => contextMenu(e, remoteMenu(b))} ondblclick={() => checkoutRemote(b, tracked)}>
                  <td class="whitespace-nowrap">
                    <button class="hover:underline" onclick={() => navigate('history', { ref: b.name })}>{b.branch}</button>
                    {#if tracked}<span class="text-xs opacity-60">  ← {tracked.name}</span>{/if}
                    {#if b.merged}<Badge class="ml-1">merged</Badge>{/if}
                  </td>
                  <td class="max-w-sm truncate" title={b.subject}><code class="sha">{b.shortSha}</code> {b.subject}</td>
                  <td class="text-xs opacity-60 whitespace-nowrap" title={fmtDate(b.date)}>{relTime(b.date)} · {b.author}</td>
                  <td class="whitespace-nowrap text-right">
                    <button class="btn btn-xs" onclick={() => checkoutRemote(b, tracked)}>{tracked ? 'Switch' : 'Checkout'}</button>
                    <button class="btn btn-ghost btn-xs" onclick={(e) => contextMenu(e, remoteMenu(b))}>⋯</button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/each}
    {/if}
  </div>
</div>
