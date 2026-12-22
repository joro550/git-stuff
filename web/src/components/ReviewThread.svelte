<script>
  // One review conversation: comments, reply box, resolve / reopen.
  import { act } from '../lib/api.js';
  import { linkify, relTime, fmtDate } from '../lib/format.js';

  /** target: which pull request, e.g. { number: 12 } */
  let { thread, target, onchange, showLocation = false } = $props();
  let open = $state(!thread.resolved);
  let reply = $state('');
  let busy = $state(false);

  async function run(method, params, success) {
    busy = true;
    const ok = await act(method, { ...target, threadId: thread.id, ...params }, { success, refresh: false });
    busy = false;
    if (ok) {
      reply = '';
      onchange?.();
    }
  }

  function onkeydown(e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && reply.trim()) run('prReply', { body: reply }, 'Reply posted');
  }
</script>

<div data-thread={thread.id} class="review-thread rounded-box border {thread.resolved ? 'border-base-300 bg-base-200/60' : 'border-warning/50 bg-base-100'} text-sm font-sans my-1 max-w-3xl">
  <button class="w-full flex items-center gap-2 px-3 py-1.5 text-left" onclick={() => (open = !open)}>
    <span class="caret {open ? 'rotate-90' : ''}">▸</span>
    {#if thread.id === 'conversation'}
      <span class="font-semibold">Conversation</span>
    {:else if showLocation && thread.path}
      <span class="font-mono text-xs truncate">{thread.path}{thread.line ? `:${thread.line}` : ''}</span>
    {:else}
      <span class="font-semibold truncate">{thread.comments[0]?.author}</span>
    {/if}
    <span class="flex-1 min-w-0 truncate opacity-60 text-xs">{open ? '' : thread.comments[0]?.body}</span>
    <span class="text-xs opacity-60 whitespace-nowrap">{thread.comments.length} comment{thread.comments.length === 1 ? '' : 's'}</span>
    {#if thread.outdated}<span class="badge badge-xs badge-ghost" title="The code this was written on has changed since">outdated</span>{/if}
    {#if thread.resolvable}
      <span class="badge badge-xs {thread.resolved ? 'badge-success' : 'badge-warning'} badge-soft">{thread.resolved ? 'resolved' : 'open'}</span>
    {/if}
  </button>
  {#if open}
    <div class="px-3 pb-2 flex flex-col gap-2">
      {#each thread.comments as c (c.id)}
        <div class="border-l-2 border-base-300 pl-2">
          <div class="text-xs opacity-70"><b>{c.author || 'unknown'}</b>{#if c.date} · <span title={fmtDate(c.date)}>{relTime(c.date)}</span>{/if}</div>
          <div class="whitespace-pre-wrap break-words">{@html linkify(c.body || '')}</div>
        </div>
      {/each}
      <textarea class="textarea textarea-sm w-full" rows="2" placeholder="Reply… (Ctrl+Enter to send)" bind:value={reply} {onkeydown}></textarea>
      <div class="flex gap-2 items-center">
        <button class="btn btn-xs btn-primary" disabled={busy || !reply.trim()} onclick={() => run('prReply', { body: reply }, 'Reply posted')}>Reply</button>
        {#if thread.resolvable}
          <button class="btn btn-xs" disabled={busy} onclick={() => run('prResolve', { resolved: !thread.resolved }, thread.resolved ? 'Conversation reopened' : 'Conversation resolved')}>
            {thread.resolved ? 'Reopen' : '✓ Resolve'}
          </button>
        {/if}
        <div class="flex-1"></div>
        {#if thread.url}<a class="link text-xs opacity-70" href={thread.url} target="_blank" rel="noopener">Open on the web ↗</a>{/if}
      </div>
    </div>
  {/if}
</div>
