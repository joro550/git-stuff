<script>
  // Submodules (repositories inside this one) and Git LFS (large files stored outside git).
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { contextMenu, formDialog, confirmDialog, copyText } from '../lib/ui.svelte.js';
  import { openRepo } from '../lib/session.js';
  import { navigate } from '../lib/router.svelte.js';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let subs = $state.raw(null);
  let lfs = $state.raw(null);
  let error = $state(null);
  let lfsError = $state(null);
  let showFiles = $state(false);

  async function load() {
    const [s, l] = await Promise.allSettled([api('submodules'), api('lfsInfo')]);
    if (s.status === 'fulfilled') {
      subs = s.value.submodules;
      error = null;
    } else error = s.reason.message;
    if (l.status === 'fulfilled') {
      lfs = l.value;
      lfsError = null;
    } else lfsError = l.reason.message;
  }
  onMount(load);
  useRefresh(load);

  const STATE = {
    ok: ['branch', 'up to date', 'Checked out at the commit this repository records'],
    uninitialized: ['neutral', 'not downloaded', 'Run "Download / update" to check it out'],
    moved: ['tag', 'different commit', 'Checked out at a different commit than this repository records'],
    conflict: ['danger', 'conflict', 'Merge conflict on the recorded commit'],
    'not added': ['danger', 'not in index', 'Listed in .gitmodules but not added to the repository'],
  };

  const update = (paths, extra = {}) => act('submoduleUpdate', { paths, ...extra }, { success: 'Submodules updated', label: 'Updating submodules', showOutput: false });

  async function add() {
    const v = await formDialog('Add submodule', [
      { name: 'url', label: 'Repository URL', placeholder: 'https://github.com/user/lib.git' },
      { name: 'path', label: 'Folder (optional)', placeholder: 'libs/lib', hint: 'Defaults to the repository name' },
      { name: 'branch', label: 'Branch to follow (optional)', hint: 'Used by "Update to latest"' },
    ], { confirmLabel: 'Add', validate: (x) => (!x.url.trim() ? 'The URL is required' : null) });
    if (!v) return;
    act('submoduleAdd', { url: v.url.trim(), path: v.path.trim() || undefined, branch: v.branch.trim() || undefined }, { success: 'Submodule added. Commit to record it.', label: 'Cloning submodule' });
  }

  async function checkoutCommit(s) {
    const v = await formDialog(`Change the commit of ${s.path}`, [
      { name: 'ref', label: 'Commit, tag or branch', value: s.checkedOut?.slice(0, 12) || '' },
      { name: 'fetch', label: 'Fetch in the submodule first', type: 'checkbox', value: true },
      { name: 'stage', label: 'Record it in this repository (stage the change)', type: 'checkbox', value: true },
    ], { confirmLabel: 'Check out', validate: (x) => (!x.ref.trim() ? 'Enter a commit' : null) });
    if (!v) return;
    act('submoduleCheckout', { path: s.path, ref: v.ref.trim(), fetch: v.fetch, stage: v.stage }, { success: v.stage ? `${s.path} moved; commit to record it` : `${s.path} checked out`, label: 'Checking out' });
  }

  async function remove(s) {
    if (await confirmDialog(`Remove submodule ${s.path}?`, 'Its folder and stored copy are deleted and the removal is staged. Commit to make it permanent.', { danger: true, confirmLabel: 'Remove' })) {
      act('submoduleRemove', { path: s.path }, { success: `Removed ${s.path}` });
    }
  }

  function menu(s) {
    return [
      { header: s.path },
      s.state !== 'uninitialized' && s.state !== 'not added' ? { label: 'Open in gitstuff', onClick: () => openRepo(s.abs) } : null,
      { label: 'Download / update to the recorded commit', onClick: () => update([s.path]) },
      { label: `Update to latest${s.branch ? ` ${s.branch}` : ' remote commit'}`, onClick: () => update([s.path], { remote: true }) },
      { label: 'Check out another commit…', disabled: s.state === 'uninitialized', onClick: () => checkoutCommit(s) },
      { label: 'Sync URL from .gitmodules', onClick: () => act('submoduleSync', { paths: [s.path] }, { success: 'URL synced' }) },
      '-',
      s.url ? { label: 'Copy URL', onClick: () => copyText(s.url) } : null,
      { label: 'Reveal folder', onClick: () => act('reveal', { path: s.path }, { refresh: false }) },
      '-',
      { label: 'Remove…', danger: true, onClick: () => remove(s) },
    ];
  }

  async function track(untrack = false, pattern = '') {
    if (!pattern) {
      const v = await formDialog(untrack ? 'Stop tracking with LFS' : 'Track files with LFS', [
        { name: 'pattern', label: 'Pattern', placeholder: '*.psd', hint: 'Written to .gitattributes. Existing files are not converted; re-add them to store them in LFS.' },
      ], { confirmLabel: untrack ? 'Untrack' : 'Track', validate: (x) => (!x.pattern.trim() ? 'Enter a pattern' : null) });
      if (!v) return;
      pattern = v.pattern.trim();
    }
    act('lfsTrack', { pattern, untrack }, { success: `${untrack ? 'Untracked' : 'Tracking'} ${pattern}. Commit .gitattributes to share it.` });
  }

  const missing = $derived(lfs?.files?.filter((f) => !f.downloaded) || []);
</script>

<div class="pane" data-modules>
  <div class="pane-toolbar">
    <b>Submodules & LFS</b>
    <div class="flex-1"></div>
    <button class="btn btn-ghost btn-sm btn-square" title="Refresh" onclick={load}>⟳</button>
  </div>
  <div class="pane-scroll p-4 flex flex-col gap-4">
    <div class="card card-border bg-base-200">
      <div class="card-body p-4 gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <h3 class="font-semibold flex-1">Submodules</h3>
          {#if subs?.length}
            <button class="btn btn-sm" title="git submodule update --init --recursive" onclick={() => update([])}>⇣ Download / update all</button>
            <button class="btn btn-sm" title="git submodule sync --recursive" onclick={() => act('submoduleSync', {}, { success: 'URLs synced' })}>Sync URLs</button>
          {/if}
          <button class="btn btn-sm btn-primary" onclick={add}>+ Add submodule</button>
        </div>
        {#if error}
          <ErrorBox message={error} />
        {:else if !subs}
          <Spinner />
        {:else if !subs.length}
          <Empty text="No submodules" sub="A submodule is another git repository kept in a folder of this one, pinned to a specific commit." />
        {:else}
          <div class="flex flex-col bg-base-100 rounded-box">
            {#each subs as s (s.path)}
              {@const st = STATE[s.state] || ['neutral', s.state, '']}
              <div class="flex items-center gap-2 px-3 py-2 border-b border-base-300 last:border-0" role="row" tabindex="-1" oncontextmenu={(e) => contextMenu(e, menu(s))}>
                <span class="text-lg">▣</span>
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2 flex-wrap">
                    <b class="truncate">{s.path}</b>
                    <Badge kind={st[0]} title={st[2]}>{st[1]}</Badge>
                    {#if s.dirty}<Badge kind="tag" title="Uncommitted changes inside the submodule">{s.dirty} changed</Badge>{/if}
                    {#if s.aheadOfRecorded}<span class="text-xs text-success" title="Commits after the recorded one">↑{s.aheadOfRecorded}</span>{/if}
                    {#if s.behindRecorded}<span class="text-xs text-warning" title="Behind the recorded commit">↓{s.behindRecorded}</span>{/if}
                    {#if s.nested}<Badge title="Inside another submodule">nested</Badge>{/if}
                  </div>
                  <div class="text-xs opacity-60 truncate">
                    {#if s.recorded}recorded <code class="sha">{s.recorded.slice(0, 7)}</code>{/if}
                    {#if s.checkedOut && s.checkedOut !== s.recorded} · checked out <code class="sha">{s.checkedOut.slice(0, 7)}</code>{/if}
                    {#if s.localBranch} · on {s.localBranch}{/if}
                    {#if s.describe} · {s.describe}{/if}
                    {#if s.url} · {s.url}{/if}
                  </div>
                </div>
                {#if s.state === 'uninitialized'}
                  <button class="btn btn-xs btn-primary" onclick={() => update([s.path])}>Download</button>
                {:else if s.state === 'moved'}
                  <button class="btn btn-xs" title="Check out the recorded commit again" onclick={() => update([s.path])}>Reset to recorded</button>
                  <button class="btn btn-xs" title="Stage the new commit so this repository records it" onclick={() => act('stage', { paths: [s.path] }, { success: `Staged ${s.path}` })}>Record this commit</button>
                {/if}
                {#if s.state !== 'uninitialized' && s.state !== 'not added'}<button class="btn btn-xs" onclick={() => openRepo(s.abs)}>Open</button>{/if}
                <button class="btn btn-ghost btn-xs" onclick={(e) => contextMenu(e, menu(s))}>⋯</button>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>

    <div class="card card-border bg-base-200">
      <div class="card-body p-4 gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <h3 class="font-semibold flex-1">Git LFS (large files)</h3>
          {#if lfs?.installed}
            <span class="text-xs opacity-60">{lfs.version}</span>
            {#if lfs.configured}
              <button class="btn btn-sm" onclick={() => act('lfsPull', {}, { success: 'Large files downloaded', label: 'Downloading large files' })}>⇣ Download files{missing.length ? ` (${missing.length})` : ''}</button>
              <button class="btn btn-sm btn-primary" onclick={() => track()}>+ Track pattern</button>
            {/if}
          {/if}
        </div>
        {#if lfsError}
          <ErrorBox message={lfsError} />
        {:else if !lfs}
          <Spinner />
        {:else if !lfs.installed}
          <Empty text="Git LFS is not installed" sub="Install it from git-lfs.com to store large files (images, videos, builds) outside the repository history." />
        {:else}
          {#if !lfs.configured}
            <div role="alert" class="alert alert-info alert-soft">
              <span class="flex-1">LFS is installed but not set up for this repository, so large files show up as small pointer files.</span>
              <button class="btn btn-sm btn-primary" onclick={() => act('lfsInstall', {}, { success: 'Git LFS set up' })}>Set up</button>
            </div>
          {/if}
          <div>
            <div class="text-xs font-semibold opacity-70 mb-1">Tracked patterns</div>
            {#each lfs.patterns as p (p.pattern + p.source)}
              <div class="flex items-center gap-2 py-0.5">
                <code class="text-sm">{p.pattern}</code>
                {#if p.excluded}<Badge>excluded</Badge>{/if}
                <span class="text-xs opacity-50 flex-1">{p.source}</span>
                {#if !p.excluded}<button class="btn btn-ghost btn-xs" onclick={() => track(true, p.pattern)}>Untrack</button>{/if}
              </div>
            {:else}
              <div class="text-sm opacity-60">No patterns yet. Track e.g. <code>*.psd</code> or <code>*.zip</code>.</div>
            {/each}
          </div>
          {#if lfs.files.length}
            <button class="flex items-center gap-2 text-left" onclick={() => (showFiles = !showFiles)}>
              <span class="caret {showFiles ? 'rotate-90' : ''}">▸</span>
              <span class="text-xs font-semibold opacity-70">Files in LFS ({lfs.files.length}{missing.length ? `, ${missing.length} not downloaded` : ''})</span>
            </button>
            {#if showFiles}
              <div class="flex flex-col bg-base-100 rounded-box max-h-96 overflow-auto">
                {#each lfs.files as f (f.path)}
                  <div class="flex items-center gap-2 px-3 py-1 border-b border-base-300 last:border-0 text-sm">
                    <span class={f.downloaded ? 'text-success' : 'opacity-40'} title={f.downloaded ? 'Downloaded' : 'Only the pointer is here'}>{f.downloaded ? '●' : '○'}</span>
                    <button class="flex-1 truncate text-left hover:underline" onclick={() => navigate('files', { path: f.path })}>{f.path}</button>
                    {#if f.size}<span class="text-xs opacity-60">{f.size}</span>{/if}
                    {#if !f.downloaded}<button class="btn btn-ghost btn-xs" onclick={() => act('lfsPull', { paths: [f.path] }, { success: `Downloaded ${f.path}`, label: 'Downloading' })}>Download</button>{/if}
                  </div>
                {/each}
              </div>
            {/if}
          {/if}
        {/if}
      </div>
    </div>
  </div>
</div>
