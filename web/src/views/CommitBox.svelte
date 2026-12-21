<script>
  import { api, act } from '../lib/api.js';
  import { app, prefs, setPref } from '../lib/state.svelte.js';
  import { contextMenu, confirmDialog, toast } from '../lib/ui.svelte.js';
  import { pushWithOptions, undoLastCommit } from '../lib/actions.js';
  import Check from '../components/Check.svelte';

  let { oncommitted = undefined } = $props();

  const draftKey = `draft:${app.repo}`;
  const saved = JSON.parse(sessionStorage.getItem(draftKey) || 'null') || {};
  let summary = $state(saved.summary || '');
  let desc = $state(saved.desc || '');
  let amend = $state(false);
  let signoff = $state(prefs('signoff', false));
  let noVerify = $state(false);

  $effect(() => sessionStorage.setItem(draftKey, JSON.stringify({ summary, desc })));

  const s = $derived(app.overview?.status);
  const branch = $derived(s?.branch.head || 'detached HEAD');
  const n = $derived(summary.length);
  const label = $derived(
    amend ? `Amend last commit on ${branch}` : `Commit ${s?.staged.length ? `${s.staged.length} file${s.staged.length > 1 ? 's' : ''} ` : ''}to ${branch}`,
  );
  const subj = $derived(app.overview?.headSubject);

  async function onAmend(v) {
    if (v && !summary.trim()) {
      const msg = await api('lastCommitMessage');
      const [first, ...rest] = msg.split('\n');
      summary = first;
      desc = rest.join('\n').trim();
    }
  }

  async function doCommit(andPush) {
    if (s.conflicted.length) return toast('Resolve conflicts before committing.', 'error');
    const wasAmend = amend;
    if (!s.staged.length && !wasAmend) {
      if (!s.unstaged.length && !s.untracked.length) return toast('Nothing to commit', 'warn');
      const ok = await confirmDialog('No staged changes', 'Stage all changes (including untracked files) and commit them?', { confirmLabel: 'Stage all & commit' });
      if (!ok) return;
      if (!(await act('stageAll', {}, { refresh: false }))) return;
    }
    const message = summary.trim() + (desc.trim() ? `\n\n${desc.trim()}` : '');
    const r = await act('commit', { message, amend: wasAmend, signoff, noVerify }, { success: wasAmend ? 'Commit amended' : 'Committed' });
    if (!r) return;
    summary = '';
    desc = '';
    amend = false;
    oncommitted?.();
    if (andPush) {
      // Amending rewrites history, so let the user pick a force mode.
      if (wasAmend) pushWithOptions();
      else act('push', {}, { success: 'Pushed', label: 'Pushing' });
    }
  }

  function onkeydown(e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      doCommit(e.shiftKey);
    }
  }

  function moreMenu(e) {
    contextMenu(e, [
      { label: 'Commit & Push', hint: 'Ctrl+Shift+Enter', onClick: () => doCommit(true) },
      { label: 'Commit (allow empty)', onClick: async () => {
        if (await act('commit', { message: summary.trim() || 'Empty commit', allowEmpty: true }, { success: 'Empty commit created' })) summary = '';
      } },
    ]);
  }
</script>

<div class="flex flex-none flex-col gap-2 p-3 border-t border-base-300 bg-base-200">
  <label class="input input-sm w-full">
    <input class="grow font-semibold" placeholder="Summary (required)" bind:value={summary} {onkeydown} />
    <span class="text-xs {n > 72 ? 'text-error' : n > 50 ? 'text-warning' : 'opacity-50'}">{n || ''}</span>
  </label>
  <textarea class="textarea textarea-sm w-full" placeholder="Description" rows="3" bind:value={desc} {onkeydown}></textarea>
  <div class="flex flex-wrap gap-x-4 gap-y-1">
    <Check label="Amend" title="Replace the last commit" bind:checked={amend} onchange={onAmend} />
    <Check label="Sign-off" title="Add Signed-off-by trailer" bind:checked={signoff} onchange={(v) => setPref('signoff', v)} />
    <Check label="Skip hooks" title="Skip pre-commit and commit-msg hooks" bind:checked={noVerify} />
  </div>
  <div class="join w-full">
    <button class="btn btn-primary btn-sm join-item flex-1 truncate" disabled={!amend && !summary.trim()} onclick={() => doCommit(false)}>{label}</button>
    <button class="btn btn-primary btn-sm join-item px-2 border-l-primary-content/30" title="More commit options" onclick={moreMenu}>▾</button>
  </div>
  {#if subj}
    <div class="text-xs opacity-60 truncate">
      Last: <span title={subj}>{subj.length > 50 ? subj.slice(0, 50) + '…' : subj}</span> ·
      <button class="link link-primary" onclick={undoLastCommit}>Undo</button>
    </div>
  {/if}
</div>
