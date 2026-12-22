<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { useRefresh, prefs, setPref } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { outputDialog } from '../lib/ui.svelte.js';
  import { relTime } from '../lib/format.js';
  import { refNames } from '../lib/actions.js';
  import CommitPanel from '../components/CommitPanel.svelte';
  import Spinner from '../components/Spinner.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  let s = $state.raw(null);
  let error = $state(null);
  let bad = $state(params.bad || 'HEAD');
  let good = $state(params.good || '');
  let command = $state(prefs('bisectCommand', ''));
  let running = $state(false);
  let showLog = $state(false);

  async function load() {
    try {
      s = await api('bisectStatus');
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(async () => {
    await load();
    if (!good && !s?.active) {
      // Suggest the newest tag as a known-good starting point.
      const tags = await api('tags').catch(() => ({ tags: [] }));
      if (tags.tags[0]) good = tags.tags[0].name;
    }
  });
  useRefresh(load);

  const start = () => act('bisectStart', { bad: bad.trim() || 'HEAD', good: good.split(/[\s,]+/).filter(Boolean) }, { success: 'Bisect started — test this commit' });
  const mark = (verdict) => act('bisectMark', { verdict }, {});
  const reset = () => act('bisectReset', {}, { success: 'Bisect ended' });

  async function runAuto() {
    if (!command.trim()) return;
    setPref('bisectCommand', command.trim());
    running = true;
    const r = await act('bisectRun', { command: command.trim() }, { label: `Running “${command.trim()}” on each step` });
    running = false;
    if (r?.output && !/is the first '?bad'? commit/.test(r.output)) outputDialog('Bisect run output', r.output);
  }
</script>

<div class="pane">
  <div class="pane-toolbar">
    <b>Bisect</b>
    <span class="text-xs opacity-60">Binary search through history for the commit that introduced a bug.</span>
    <div class="flex-1"></div>
    {#if s?.active}<button class="btn btn-xs btn-error btn-soft" onclick={reset}>End bisect</button>{/if}
  </div>
  <div class="pane-scroll p-4">
    {#if error}
      <ErrorBox message={error} />
    {:else if !s}
      <Spinner />
    {:else if !s.active}
      <div class="max-w-2xl flex flex-col gap-4">
        <div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
          <h3 class="card-title text-base">Start a bisect</h3>
          <p class="text-sm opacity-70">
            Tell gitstuff a commit that has the bug and an older one that doesn't. It checks out commits in between;
            you mark each one good or bad (or let a test command decide) until the first bad commit is found.
            Your work tree must be clean.
          </p>
          <datalist id="bisect-refs"><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <fieldset class="fieldset">
              <legend class="fieldset-legend">Bad — has the bug</legend>
              <input class="input input-sm w-full" list="bisect-refs" bind:value={bad} placeholder="HEAD" />
            </fieldset>
            <fieldset class="fieldset">
              <legend class="fieldset-legend">Good — before the bug</legend>
              <input class="input input-sm w-full" list="bisect-refs" bind:value={good} placeholder="a tag, branch or commit" />
              <p class="label text-xs">Several? Separate with spaces.</p>
            </fieldset>
          </div>
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" disabled={!good.trim()} onclick={start}>Start bisect</button>
            <span class="text-xs opacity-60 self-center">Tip: right-click commits in History → “Bisect from here”.</span>
          </div>
        </div></div>
      </div>
    {:else}
      <div class="flex flex-col gap-4 max-w-5xl">
        {#if s.firstBad}
          <div role="alert" class="alert alert-success alert-soft">
            <span class="flex-1"><b>Found it:</b> {s.firstBad.short} “{s.firstBad.subject}” by {s.firstBad.author} ({relTime(s.firstBad.date)}) is the first bad commit.</span>
            <button class="btn btn-sm" onclick={() => navigate('history', { sha: s.firstBad.sha })}>Show in History</button>
            <button class="btn btn-sm btn-primary" onclick={reset}>End bisect{s.startedOn ? ` & return to ${s.startedOn.replace(/^refs\/heads\//, '')}` : ''}</button>
          </div>
          <div class="card card-border bg-base-100"><CommitPanel sha={s.firstBad.sha} /></div>
        {:else if !s.bad || !s.good.length}
          <div role="alert" class="alert alert-info alert-soft">
            <span class="flex-1">Bisect started, but it still needs {!s.bad ? 'a bad' : 'a good'} commit. Mark the current commit, or end and start again here.</span>
            <button class="btn btn-sm" onclick={() => mark('good')}>Current is good</button>
            <button class="btn btn-sm" onclick={() => mark('bad')}>Current is bad</button>
          </div>
        {:else}
          <div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
            <div class="flex flex-wrap items-center gap-3">
              <div class="flex-1 min-w-64">
                <div class="text-xs opacity-60 uppercase tracking-wide">Test this commit</div>
                {#if s.current}
                  <div class="text-lg font-semibold">{s.current.subject}</div>
                  <div class="text-xs opacity-70"><code class="sha">{s.current.short}</code> · {s.current.author} · {relTime(s.current.date)}</div>
                {/if}
              </div>
              <div class="text-right">
                <div class="text-2xl font-bold">~{s.steps ?? '?'}</div>
                <div class="text-xs opacity-60">step{s.steps === 1 ? '' : 's'} left · {s.remaining ?? '?'} commits to narrow down</div>
              </div>
            </div>
            <progress class="progress progress-primary w-full" value={Math.max(0, (s.candidates || 0) - (s.remaining || 0))} max={s.candidates || 1}></progress>
            <div class="flex flex-wrap gap-2">
              <button class="btn btn-success" onclick={() => mark('good')}>✓ Good <span class="text-xs opacity-70">(bug not here)</span></button>
              <button class="btn btn-error" onclick={() => mark('bad')}>✗ Bad <span class="text-xs opacity-70">(bug is here)</span></button>
              <button class="btn" onclick={() => mark('skip')}>Skip <span class="text-xs opacity-70">(can't test)</span></button>
            </div>
            <div class="divider my-1 text-xs opacity-60">or let a command decide</div>
            <div class="join w-full">
              <input class="input input-sm join-item flex-1 font-mono" placeholder="npm test   (exit 0 = good, 125 = skip, other = bad)" bind:value={command}
                onkeydown={(e) => e.key === 'Enter' && runAuto()} />
              <button class="btn btn-sm btn-primary join-item" disabled={running || !command.trim()} onclick={runAuto}>
                {#if running}<span class="loading loading-spinner loading-xs"></span>{/if} Run automatically
              </button>
            </div>
          </div></div>
          {#if s.current}<div class="card card-border bg-base-100"><CommitPanel sha={s.current.sha} /></div>{/if}
        {/if}

        <div class="text-xs opacity-70 flex flex-wrap gap-x-4 gap-y-1">
          {#if s.bad}<span>Bad: <code class="sha">{s.bad.short}</code> {s.bad.subject}</span>{/if}
          {#each s.good as gd (gd.sha)}<span>Good: <code class="sha">{gd.short}</code> {gd.subject}</span>{/each}
          {#if s.skipped}<span>{s.skipped} skipped</span>{/if}
          <button class="link link-primary" onclick={() => (showLog = !showLog)}>{showLog ? 'Hide' : 'Show'} bisect log</button>
        </div>
        {#if showLog}<pre class="bg-base-200 rounded-box p-3 whitespace-pre-wrap text-xs max-h-80 overflow-auto">{s.log}</pre>{/if}
      </div>
    {/if}
  </div>
</div>
