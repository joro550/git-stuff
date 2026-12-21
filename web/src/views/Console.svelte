<script>
  import { onMount, tick } from 'svelte';
  import { api } from '../lib/api.js';
  import { emit } from '../lib/state.svelte.js';
  import { linkify } from '../lib/format.js';

  let { params } = $props();
  const QUICK = [
    'status', 'log --oneline --graph --decorate -n 30', 'branch -vv', 'remote -v', 'stash list',
    'diff --stat', 'shortlog -sn', 'describe --tags --always', 'count-objects -vH', 'submodule status',
    'bisect start', 'config --list --show-origin',
  ];
  const hist = JSON.parse(localStorage.getItem('consoleHistory') || '[]');
  let hIdx = hist.length;
  let input = $state(params.cmd || '');
  let blocks = $state([]);
  let out = $state();
  let inputEl = $state();
  let seq = 0;

  async function scrollDown() {
    await tick();
    out.scrollTop = out.scrollHeight;
  }

  async function run(cmd) {
    cmd = cmd.trim();
    if (!cmd) return;
    if (hist[hist.length - 1] !== cmd) hist.push(cmd);
    while (hist.length > 200) hist.shift();
    localStorage.setItem('consoleHistory', JSON.stringify(hist));
    hIdx = hist.length;
    input = '';
    const block = { id: ++seq, cmd: cmd.replace(/^git\s+/, ''), pending: true };
    blocks.push(block);
    const b = blocks[blocks.length - 1];
    scrollDown();
    try {
      Object.assign(b, await api('run', { command: cmd }), { pending: false });
    } catch (err) {
      Object.assign(b, { pending: false, stderr: err.message, code: -1 });
    }
    scrollDown();
    emit('changed');
  }

  function onkeydown(e) {
    if (e.key === 'Enter') run(input);
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (hIdx > 0) input = hist[--hIdx];
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (hIdx < hist.length - 1) input = hist[++hIdx];
      else {
        hIdx = hist.length;
        input = '';
      }
    } else if (e.key === 'l' && e.ctrlKey) {
      e.preventDefault();
      blocks = [];
    }
  }

  onMount(() => inputEl.focus());
</script>

<div class="pane">
  <div class="pane-toolbar flex-wrap">
    <b>Console</b>
    {#each QUICK as q (q)}<button class="btn btn-xs btn-ghost font-mono font-normal" onclick={() => run(q)}>{q}</button>{/each}
  </div>
  <div class="pane-scroll bg-neutral text-neutral-content font-mono py-3 px-4 text-xs" bind:this={out}>
    <div class="opacity-60 font-sans mb-3">Run any git command in this repository. The leading "git" is optional. Interactive editors are disabled (GIT_EDITOR=true) and credential prompts are not available — use a credential helper or SSH agent.</div>
    {#each blocks as b (b.id)}
      <div class="mb-4">
        <div class="font-bold text-primary mb-1">$ git {b.cmd}</div>
        {#if b.pending}
          <div class="flex items-center gap-2 opacity-60"><span class="loading loading-dots loading-xs"></span>running</div>
        {:else}
          {#if b.stdout}<pre class="whitespace-pre-wrap break-words">{@html linkify(b.stdout)}</pre>{/if}
          {#if b.stderr}<pre class="whitespace-pre-wrap break-words {b.code ? 'text-error' : 'opacity-60'}">{@html linkify(b.stderr)}</pre>{/if}
          <div class="text-[11px] mt-1 {b.code ? 'text-error' : 'opacity-50'}">exit {b.code}</div>
        {/if}
      </div>
    {/each}
  </div>
  <div class="flex gap-2 px-3 py-2 border-t border-base-300 bg-base-200">
    <label class="input input-sm flex-1">
      <span class="font-mono font-bold text-primary">git ›</span>
      <input class="grow font-mono" placeholder="git …" spellcheck="false" bind:this={inputEl} bind:value={input} {onkeydown} />
    </label>
    <button class="btn btn-sm btn-primary" onclick={() => run(input)}>Run</button>
  </div>
</div>
