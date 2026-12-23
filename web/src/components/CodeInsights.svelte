<script>
  import { onDestroy } from 'svelte';
  import { api } from '../lib/api.js';
  import { confirmDialog, copyText, formDialog, toast } from '../lib/ui.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import ErrorBox from './ErrorBox.svelte';
  import WasiPlugins from './WasiPlugins.svelte';

  let { path, content, revision, repo, baseRevision = 'HEAD', basePath = null } = $props();
  let busy = $state(false);
  let error = $state(null);
  let result = $state.raw(null);
  let executionId = $state(null);
  let execution = $state.raw(null);
  let localOnly = $state(false);
  let timer;
  let destroyed = false;
  let polling = false;

  onDestroy(() => {
    destroyed = true;
    clearTimeout(timer);
    if (executionId && execution?.state !== 'exited') {
      api('controlExecution', { id: executionId, action: 'stop' }, { repo })
        .catch((err) => toast(`Could not stop execution: ${err.message}`, 'warn'));
    }
  });

  async function analyze(action) {
    if (busy) return;
    const fields = action === 'deadCodeCandidates'
      ? [{ name: 'report', label: 'Optional LCOV report path', value: '' }]
      : [{ name: 'base', label: 'Baseline revision', value: baseRevision }];
    const values = await formDialog(action === 'deadCodeCandidates' ? 'Find dead-code candidates' : action === 'semanticDiff' ? 'Semantic diff' : 'Generate test suggestions', fields, {
      confirmLabel: 'Analyze',
      intro: action === 'deadCodeCandidates'
        ? 'Optional LCOV data is available only for matching working-tree files; reports may be stale.'
        : 'Compare this file with the same path at a baseline revision.',
      validate: (v) => action === 'deadCodeCandidates' || v.base.trim() ? null : 'Enter a baseline revision',
    });
    if (!values || destroyed) return;
    busy = true;
    error = null;
    result = null;
    try {
      const data = await api(action, { path, content, rev: revision, base: values.base?.trim(), basePath, report: values.report?.trim() }, { repo });
      if (!destroyed) result = { ...data, action };
    } catch (err) {
      if (!destroyed) error = err.message;
    } finally {
      if (!destroyed) busy = false;
    }
  }

  async function findDuplicates() {
    if (busy) return;
    busy = true;
    error = null;
    result = null;
    try {
      const data = await api('duplicateCode', { path, content, rev: revision }, { repo });
      if (!destroyed) result = { ...data, action: 'duplicates' };
    } catch (err) {
      if (!destroyed) error = err.message;
    } finally {
      if (!destroyed) busy = false;
    }
  }

  async function profileCpu() {
    if (busy) return;
    const values = await formDialog('Profile Node CPU', [
      { name: 'file', label: 'JavaScript script or test file', value: /\.(?:js|mjs|cjs)$/i.test(path) ? path : '' },
      { name: 'args', label: 'Script arguments (optional)', value: '' },
    ], {
      confirmLabel: 'Continue',
      intro: 'Runs the file directly with Node.js in the working tree, not via a test runner command. Arguments are parsed without a shell.',
      validate: (v) => v.file.trim() ? null : 'Enter a script file',
    });
    if (!values || destroyed) return;
    if (!(await confirmDialog('Run and profile this file?', `File: ${values.file.trim()}\nArguments: ${values.args}\n\nThis executes project code with your permissions and can change files or access the network. Output and profiling data may contain sensitive information. Only run trusted code.`, { confirmLabel: 'Run profile', danger: true }))) return;
    if (destroyed) return;
    busy = true;
    error = null;
    result = null;
    try {
      const data = await api('runCpuProfile', { path: values.file.trim(), args: values.args }, { repo });
      if (!destroyed) result = { ...data, action: 'cpu-profile', file: values.file.trim() };
    } catch (err) {
      if (!destroyed) error = err.message;
    } finally {
      if (!destroyed) busy = false;
    }
  }

  const ms = (value) => (value / 1000).toFixed(1);
  const percentage = (value, total) => total ? (100 * value / total).toFixed(1) : '0.0';

  async function refreshExecution() {
    if (!executionId || destroyed || polling) return;
    polling = true;
    try {
      const data = await api('executionStatus', { id: executionId }, { repo });
      if (!destroyed) execution = data;
    } catch (err) {
      if (!destroyed) error = err.message;
      return;
    } finally {
      polling = false;
    }
    if (!destroyed && execution?.state !== 'exited') timer = setTimeout(refreshExecution, 500);
  }

  async function start() {
    if (busy || executionId && execution?.state !== 'exited') return;
    const values = await formDialog('Visualize Node execution', [{ name: 'file', label: 'JavaScript test file', value: /(?:^|[./_-])(?:test|spec)(?:[./_-]|$)/i.test(path) && /\.(?:js|mjs|cjs)$/i.test(path) ? path : '' }], {
      confirmLabel: 'Continue',
      intro: 'Runs the file directly with Node.js in the working tree, not via a test runner command. Node test files that depend on runner-specific setup or child processes may not work.',
      validate: (v) => v.file.trim() ? null : 'Enter a test file',
    });
    if (!values || destroyed) return;
    if (!(await confirmDialog('Run and debug this file?', `node ${values.file.trim()}\n\nThis executes project code with your permissions and can change files or access the network. The debugger and output can contain secrets. Only run trusted code.`, { confirmLabel: 'Run and debug', danger: true }))) return;
    if (destroyed) return;
    busy = true;
    error = null;
    execution = null;
    try {
      const started = await api('startExecution', { path: values.file.trim() }, { repo });
      if (destroyed) {
        await api('controlExecution', { id: started.id, action: 'stop' }, { repo });
        return;
      }
      executionId = started.id;
      await refreshExecution();
    } catch (err) {
      if (!destroyed) error = err.message;
      else toast(`Could not stop execution: ${err.message}`, 'warn');
    } finally {
      if (!destroyed) busy = false;
    }
  }

  async function control(action) {
    if (!executionId || busy) return;
    busy = true;
    error = null;
    try {
      await api('controlExecution', { id: executionId, action }, { repo });
      await refreshExecution();
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
  }
</script>

<section class="p-2 border-b border-base-300 text-xs" aria-label="Code insights">
  <div class="flex flex-wrap gap-1">
    <button class="btn btn-xs" disabled={busy} onclick={() => analyze('semanticDiff')}>Semantic diff</button>
    <button class="btn btn-xs" disabled={busy} onclick={() => analyze('testSuggestions')}>Suggest tests</button>
    <button class="btn btn-xs" disabled={busy} onclick={() => analyze('deadCodeCandidates')}>Dead-code candidates</button>
    <button class="btn btn-xs" disabled={busy} onclick={findDuplicates}>Find duplicates</button>
    <WasiPlugins {repo} {path} {content} {revision} />
    {#if revision === 'WORKTREE'}
      <button class="btn btn-xs" disabled={busy || executionId && execution?.state !== 'exited'} onclick={start}>Visualize Node test</button>
      <button class="btn btn-xs" disabled={busy} onclick={profileCpu}>Profile Node CPU</button>
    {/if}
  </div>
  {#if error}<div class="py-1"><ErrorBox message={error} /></div>{/if}
  {#if busy}<p>Working…</p>{/if}
  {#if result}
    <div class="mt-2">
      <button class="btn btn-ghost btn-xs float-right" onclick={() => result = null}>Close</button>
      {#if result.action === 'semanticDiff'}
        <b>Semantic diff against {result.base.slice(0, 7)}</b>
        <p class="opacity-70">Syntactic conditions, calls and returns in this file. Matching is approximate; this is not a proof of behavioral equivalence.</p>
        {#if result.baseMissing}<p>The file was absent at the baseline; supported constructs are shown as additions.</p>{:else if result.basePath !== path}<p>Baseline path: {result.basePath}</p>{/if}
        {#if result.truncated}<p>Only the first 200 changes are shown.</p>{/if}
        <ul>{#each result.changes as change, i (i)}
          <li class="mt-1"><b>{change.scope}: {change.kind}</b>
            {#if change.before}<div>Before ({change.before.line}): <code>{change.before.text}</code></div>{/if}
            {#if change.after}<div>After ({change.after.line}): <code>{change.after.text}</code></div>{/if}
          </li>
        {:else}<li>No supported condition, call or return changes found.</li>{/each}</ul>
      {:else if result.action === 'testSuggestions'}
        <b>Test suggestions against {result.base.slice(0, 7)}</b>
        <p class="opacity-70">Deterministic suggestions, not generated assertions. The Node scaffold contains TODO tests: edit it and supply meaningful assertions before relying on it.</p>
        {#if result.baseMissing}<p>The file was absent at the baseline.</p>{:else if result.basePath !== path}<p>Baseline path: {result.basePath}</p>{/if}
        {#if result.truncated || result.suggestionsTruncated}<p>Results are limited; some suggestions may be omitted.</p>{/if}
        <ul>{#each result.suggestions as suggestion, i (i)}<li>• {suggestion}</li>{:else}<li>No supported changes to suggest tests for.</li>{/each}</ul>
        {#if result.suggestions.length}
          <button class="btn btn-xs mt-1" onclick={() => copyText(result.scaffold)}>Copy Node TODO scaffold</button>
          <pre class="whitespace-pre-wrap break-all">{result.scaffold}</pre>
        {/if}
      {:else if result.action === 'deadCodeCandidates'}
        <b>Possible unused declarations</b>
        <p class="opacity-70">Only non-exported top-level declarations with no other matching identifier in scanned JS/TS files. Dynamic references, other languages, generated code and unscanned files can hide uses. Candidates are not proof of dead code.</p>
        {#each result.notices as notice}<p>{notice}</p>{/each}
        {#if result.truncated}<p>Only the first 200 candidates are shown.</p>{/if}
        {#if result.hasCoverage}<p>LCOV counts are for the declaration line only and may be stale; missing data is unknown.</p>{/if}
        <ul>{#each result.candidates as candidate, i (i)}
          <li><button class="link text-left" onclick={() => navigate('files', { rev: result.revision, path, line: candidate.line })}>{candidate.name} — line {candidate.line}</button>{#if result.hasCoverage} (line hits: {candidate.coverage ?? 'unknown'}){/if}</li>
        {:else}<li>No candidates found within this limited scan.</li>{/each}</ul>
      {:else if result.action === 'duplicates'}
        <b>Duplicate-code explorer</b>
        <p class="opacity-70">jscpd token matches of at least 50 tokens spanning five lines. Scanned {result.scanned} JS/TS files at {result.revision === 'WORKTREE' ? 'the working tree' : result.revision.slice(0, 7)}. Matches are candidates, not necessarily safe to refactor; different language formats are compared separately.</p>
        {#each result.notices as notice}<p>{notice}</p>{/each}
        {#if result.truncated}<p>Only the first 200 matches are shown.</p>{/if}
        <ul>{#each result.matches as match, i (i)}
          <li class="mt-1">
            <button class="link text-left" onclick={() => navigate('files', { rev: result.revision, path: match.first.path, line: match.first.start })}>{match.first.path}:{match.first.start}–{match.first.end}</button>
            ↔
            <button class="link text-left" onclick={() => navigate('files', { rev: result.revision, path: match.second.path, line: match.second.start })}>{match.second.path}:{match.second.start}–{match.second.end}</button>
          </li>
        {:else}<li>No duplicates found within the scanned files and thresholds.</li>{/each}</ul>
      {:else if result.action === 'cpu-profile'}
        <b>CPU profile: {result.file}</b>
        <p>{result.reason || (result.code === 0 ? 'Script completed successfully.' : `Script failed (${result.signal || `exit code ${result.code}`}).`)}</p>
        <p class="opacity-70">Sampled CPU time is an estimate, not wall-clock time; idle samples and child processes are excluded. Direct Node execution can modify files. Output is capped at 1 MiB; descendants may continue after timeout.</p>
        {#if result.profileError}<div class="py-1"><ErrorBox message={result.profileError} /></div>{/if}
        {#if result.profile}
          <p>{result.profile.samples} samples · {ms(result.profile.sampledUs)} ms sampled{result.profile.idleSamples ? ` · ${result.profile.idleSamples} idle samples excluded` : ''}</p>
          <label><input type="checkbox" class="checkbox checkbox-xs" bind:checked={localOnly} /> Repository functions only</label>
          <div class="overflow-auto"><table class="table table-xs">
            <thead><tr><th>Function</th><th>Location</th><th>Self CPU</th><th>Inclusive CPU</th></tr></thead>
            <tbody>{#each (localOnly ? result.profile.localFunctions : result.profile.functions) as item, i (i)}
              <tr><td>{item.name}</td><td>{#if item.local && item.line}<button class="link text-left" onclick={() => navigate('files', { rev: 'WORKTREE', path: item.file, line: item.line })}>{item.file}:{item.line}</button>{:else}{item.file}{item.line ? `:${item.line}` : ''}{/if}</td><td>{ms(item.selfUs)} ms ({percentage(item.selfUs, result.profile.sampledUs)}%)</td><td>{ms(item.totalUs)} ms ({percentage(item.totalUs, result.profile.sampledUs)}%)</td></tr>
            {:else}<tr><td colspan="4">No sampled functions match this filter.</td></tr>{/each}</tbody>
          </table></div>
          {#if localOnly ? result.profile.localFunctionsTruncated : result.profile.functionsTruncated}<p>Function ranking is limited to 100 entries.</p>{/if}
          <details class="mt-1"><summary>Sampled call tree{result.profile.treeTruncated ? ' (first 100 frames)' : ''}</summary>
            {#each result.profile.tree as frame, i (i)}
              <div style:padding-left="{Math.min(frame.depth, 8) * 12}px">
                <span>{frame.name} — {frame.file}{frame.line ? `:${frame.line}` : ''}: {ms(frame.totalUs)} ms inclusive</span>
                <div class="bg-primary/40 h-1" style:width="{percentage(frame.totalUs, result.profile.sampledUs)}%"></div>
              </div>
            {/each}
          </details>
        {/if}
        <details><summary>Script output</summary><pre class="whitespace-pre-wrap break-all max-h-48 overflow-auto">{result.stdout}{result.stderr ? `\n${result.stderr}` : ''}</pre></details>
      {/if}
    </div>
  {/if}
  {#if executionId}
    <div class="mt-2">
      <b>Node execution: {execution?.state || 'starting'}</b>
      {#if execution?.reason}<p>{execution.reason}</p>{/if}
      {#if execution?.state === 'exited'}<p>Exit: {execution.signal || execution.code}</p>{/if}
      <div class="flex flex-wrap gap-1 my-1">
        {#each [['into', 'Step into'], ['over', 'Step over'], ['out', 'Step out'], ['continue', 'Continue']] as [action, label]}
          <button class="btn btn-xs" disabled={busy || execution?.state !== 'paused'} onclick={() => control(action)}>{label}</button>
        {/each}
        <button class="btn btn-xs" disabled={busy || execution?.state === 'exited'} onclick={() => control('stop')}>Stop</button>
      </div>
      <p class="opacity-70">Paused frames and local values can contain secrets. Getters are not evaluated; objects show descriptions only. Child processes are not debugged. Sessions stop after five minutes.</p>
      {#if execution?.state === 'paused'}
        {#if execution.source}<pre class="my-1 overflow-auto">{#each execution.source as line (line.number)}<span class:font-bold={line.current}>{line.current ? '▶' : ' '} {line.number}: {line.text}{'\n'}</span>{/each}</pre>{/if}
        <div class="grid grid-cols-2 gap-2">
          <div><b>Call stack</b><ul>{#each execution.frames as frame, i (i)}<li>{frame.name} — {frame.file}:{frame.line}:{frame.column}</li>{/each}</ul></div>
          <div><b>Local values</b><ul>{#each execution.locals as local, i (i)}<li>{local.name}: {local.value}</li>{:else}<li>No local values in this frame.</li>{/each}</ul></div>
        </div>
      {/if}
      <details><summary>Output{execution?.outputTruncated ? ' (truncated)' : ''}</summary><pre class="whitespace-pre-wrap break-all max-h-48 overflow-auto">{execution?.output}</pre></details>
    </div>
  {/if}
</section>
