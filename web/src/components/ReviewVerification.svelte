<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { parseDockerPorts } from '../lib/docker-ports.js';
  import { navigate } from '../lib/router.svelte.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { repo, number, head, base, diffHead, baseMatches, forge } = $props();
  const key = `pr-verification:${JSON.stringify(repo)}`;
  const templateKey = `docker-templates:${JSON.stringify(repo)}`;
  let saved = $state.raw(null);
  let template = $state('');
  let command = $state('');
  let ports = $state('');
  let templates = $state.raw([]);
  let selectedTemplate = $state('');
  let editing = $state(false);
  let storageError = $state(null);
  let error = $state(null);
  let job = $state.raw(null);
  let initialized = $state(false);
  let starting = $state(false);
  let inFlight = false;
  let disposed = false;

  const running = $derived(!!job && !job.finished);
  const stale = $derived(!!job?.finished && (job.sha !== head || job.sha !== diffHead || !baseMatches || (!!job.baseSha && !!base && job.baseSha !== base)
    || !job.forge || job.forge.type !== forge.type || job.forge.apiUrl !== forge.apiUrl
    || job.forge.repo !== forge.repo || job.forge.project !== (forge.project || null)));

  function loadSettings() {
    try {
      const value = localStorage.getItem(key);
      if (value) {
        const parsed = JSON.parse(value);
        if (!parsed || typeof parsed.template !== 'string' || typeof parsed.command !== 'string' || typeof parsed.ports !== 'string'
          || !parsed.template.trim() || !parsed.command.trim()) throw new Error('Invalid saved verification settings');
        parseDockerPorts(parsed.ports);
        saved = parsed;
        ({ template, command, ports } = parsed);
      }
      const stored = JSON.parse(localStorage.getItem(templateKey) || '[]');
      if (!Array.isArray(stored) || !stored.every((item) => item && typeof item.name === 'string' && typeof item.template === 'string')) throw new Error('Invalid saved Docker templates');
      templates = stored;
    } catch (err) {
      storageError = `Could not load verification settings: ${err.message}`;
      editing = true;
    }
  }

  function saveSettings() {
    error = null;
    try {
      if (!template.trim() || !command.trim()) throw new Error('Enter a Dockerfile template and a test command');
      parseDockerPorts(ports);
      const next = { template, command, ports };
      localStorage.setItem(key, JSON.stringify(next));
      saved = next;
      storageError = null;
      editing = false;
    } catch (err) { error = err.message; }
  }

  async function refresh() {
    if (disposed || inFlight) return;
    inFlight = true;
    const previous = job?.id;
    try {
      const next = previous
        ? await api('prVerificationJob', { id: previous }, { repo })
        : await api('prVerificationLatest', { number }, { repo });
      if (!disposed && previous === job?.id) { job = next; error = null; }
    } catch (err) {
      if (!disposed) error = err.message;
    } finally {
      inFlight = false;
      if (!disposed) initialized = true;
    }
  }

  async function start() {
    if (!saved || !head || starting || running) return;
    const selectedHead = head;
    const selectedNumber = number;
    let mappings;
    try { mappings = parseDockerPorts(saved.ports); }
    catch (err) { error = err.message; return; }
    const details = `PR: ${selectedNumber}\nCommit: ${selectedHead}\nTest command: ${saved.command}\nPorts: ${saved.ports || 'None'}\n\nGitstuff may fetch the PR head, build the saved Dockerfile and run repository code and this command in Docker. The Docker daemon may be remote; builds and tests can use the network. The container is left for inspection. Logs may contain secrets. Docker is not a security boundary for untrusted code.`;
    if (!(await confirmDialog('Verify this PR?', details, { confirmLabel: 'Verify', danger: true }))) return;
    if (disposed || head !== selectedHead || number !== selectedNumber) { error = 'The PR changed; reload before verifying.'; return; }
    starting = true;
    error = null;
    try {
      job = await api('prVerificationStart', { number: selectedNumber, sha: selectedHead, template: saved.template, command: saved.command, ports: mappings }, { repo });
    } catch (err) { error = err.message; }
    finally { starting = false; }
  }

  onMount(() => {
    loadSettings();
    refresh();
    const timer = setInterval(() => { if (!job || !job.finished) refresh(); }, 1500);
    return () => { disposed = true; clearInterval(timer); };
  });
</script>

<section class="p-3 border-b border-base-300 text-sm space-y-2" data-pr-verification>
  <div class="flex flex-wrap gap-2 items-center">
    <b>PR verification</b>
    <button class="btn btn-xs btn-primary" disabled={!saved || !head || !initialized || starting || running} onclick={start}>{starting ? 'Starting…' : running ? 'Verifying…' : 'Verify PR'}</button>
    <button class="btn btn-xs" onclick={() => editing = !editing}>{editing ? 'Hide setup' : 'Configure'}</button>
  </div>
  {#if !saved}<p class="text-xs opacity-70">Configure once, then verify the exact PR head with one action.</p>{/if}
  {#if storageError}<ErrorBox message={storageError} />{/if}
  {#if error}<ErrorBox message={error} />{/if}
  {#if editing}
    <div class="space-y-2">
      {#if templates.length}
        <label class="block text-xs">Copy a saved Docker template
          <select class="select select-xs w-full" bind:value={selectedTemplate} onchange={() => { const item = templates.find((entry) => entry.name === selectedTemplate); if (item) template = item.template; }}>
            <option value="">Choose template…</option>
            {#each templates as item (item.name)}<option value={item.name}>{item.name}</option>{/each}
          </select>
        </label>
      {/if}
      <label class="block text-xs">Dockerfile template
        <textarea class="textarea textarea-xs w-full font-mono" rows="6" bind:value={template}></textarea>
      </label>
      <label class="block text-xs">Test command (runs inside the container with /bin/sh)
        <input class="input input-xs w-full" placeholder="npm test" bind:value={command} />
      </label>
      <label class="block text-xs">Optional localhost port mappings
        <input class="input input-xs w-full" placeholder="auto:3000, 8080:80" bind:value={ports} />
      </label>
      <p class="text-xs opacity-70">The image must start a container that stays running and contains /bin/sh and the test dependencies. Settings are saved in this browser; do not put secrets in them.</p>
      <button class="btn btn-xs" onclick={saveSettings}>Save verification setup</button>
    </div>
  {/if}
  {#if job}
    <div class="rounded-box bg-base-200 p-2 space-y-1">
      <div class="font-semibold">
        {#if !job.finished}Verification: {job.phase}
        {:else if job.outcome === 'passed'}Test command passed
        {:else if job.outcome === 'failed'}Command or Docker failed
        {:else}Verification error{/if}
      </div>
      <p class="text-xs">PR head: <code>{job.sha.slice(0, 12)}</code>{#if job.testExit != null} · exit {job.testExit}{/if}</p>
      {#if stale}<p class="text-warning text-xs">Outdated: the displayed PR host, head or base differs from this verification.</p>
      {:else if job.finished && job.headCheck !== 'current'}<p class="text-warning text-xs">The current PR identity and revisions could not be confirmed after verification.</p>{/if}
      {#if job.error}<ErrorBox message={job.error} />{/if}
      {#each job.warnings as warning, i (i)}<p class="text-warning text-xs">{warning}</p>{/each}
      {#if job.container}<p class="text-xs">Container: <code>{job.container.slice(0, 12)}</code> · {job.containerState || 'status unknown'} at finish{#if job.containerHealth} · health: {job.containerHealth}{/if} · <button class="link" onclick={() => navigate('docker')}>Manage in Docker</button></p>{/if}
      <p class="text-xs opacity-70">Command: <code>{job.command}</code>. Exit status is not a CI result or an approval; inspect the output before reviewing.</p>
      <details>
        <summary class="cursor-pointer">Suggested tests ({job.suggestions.length})</summary>
        <p class="text-xs opacity-70">Changed test files and files with matching names at the PR head; these are suggestions, not coverage. The configured command determines what actually runs.</p>
        {#each job.suggestions as test (test.path)}
          <div class="text-xs"><button class="link text-left break-all" onclick={() => navigate('files', { rev: job.sha, path: test.path })}>{test.path}</button> · {test.reason}</div>
        {:else}<p class="text-xs opacity-70">No suggestions available.</p>{/each}
      </details>
      {#each [{ title: 'Build output', text: job.buildOutput }, { title: 'Test output', text: job.testOutput }, { title: 'Container logs', text: job.containerOutput }] as output (output.title)}
        <details><summary class="cursor-pointer">{output.title}</summary><pre class="text-xs whitespace-pre-wrap break-all max-h-64 overflow-auto">{output.text || '(no output)'}</pre></details>
      {/each}
      <p class="text-xs opacity-70">Logs may contain secrets. Results are kept in server memory and are lost after restart. Refresh the PR to detect later changes.</p>
    </div>
  {/if}
</section>
