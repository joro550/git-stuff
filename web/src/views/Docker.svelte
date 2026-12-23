<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { refNames } from '../lib/actions.js';
  import { confirmDialog, toast } from '../lib/ui.svelte.js';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  const repo = app.repo;
  const storageKey = `docker-templates:${JSON.stringify(repo)}`;
  const example = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nEXPOSE 3000\nCMD ["npm", "start"]\n';
  let templates = $state.raw([]);
  let name = $state('');
  let selectedTemplate = $state('');
  let template = $state(example);
  let source = $state(params.number ? 'pr' : 'revision');
  let revision = $state(params.rev || 'HEAD');
  let prs = $state.raw([]);
  let prNumber = $state(params.number || '');
  let prSha = $state(params.sha || '');
  let prLabel = $state(params.number ? `PR ${params.number}` : '');
  let ports = $state('');
  let error = $state(null);
  let storageError = $state(null);
  let prError = $state(null);
  let containersError = $state(null);
  let containers = $state.raw([]);
  let logText = $state(null);
  let job = $state.raw(null);
  let busy = $state(false);
  let polling = false;
  let disposed = false;

  function loadTemplates() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (!Array.isArray(saved) || !saved.every((item) => item && typeof item.name === 'string' && typeof item.template === 'string')) throw new Error('Invalid template data');
      templates = saved;
      storageError = null;
    } catch (err) {
      storageError = `Could not load Docker templates: ${err.message}`;
    }
  }

  function selectTemplate() {
    const item = templates.find((entry) => entry.name === selectedTemplate);
    if (item) { name = item.name; template = item.template; }
  }

  async function saveTemplate() {
    if (storageError || !name.trim() || !template.trim()) return;
    const title = name.trim();
    if (templates.some((item) => item.name === title)
      && !(await confirmDialog('Replace template?', `Replace the local template "${title}"?`, { confirmLabel: 'Replace' }))) return;
    const next = [...templates.filter((item) => item.name !== title), { name: title, template }];
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      templates = next;
      selectedTemplate = title;
      toast('Template saved in this browser', 'success');
    } catch (err) { storageError = `Could not save Docker template: ${err.message}`; }
  }

  async function deleteTemplate() {
    const title = selectedTemplate;
    if (!title || !(await confirmDialog('Delete template?', `Delete the local template "${title}"?`, { confirmLabel: 'Delete', danger: true }))) return;
    const next = templates.filter((item) => item.name !== title);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      templates = next;
      selectedTemplate = '';
      name = '';
    } catch (err) { storageError = `Could not delete Docker template: ${err.message}`; }
  }

  async function loadPrs() {
    prError = null;
    try { prs = (await api('prList', {}, { repo })).prs; }
    catch (err) { prError = err.message; }
  }

  function selectPr() {
    const pr = prs.find((item) => String(item.number) === prNumber);
    prSha = pr?.sha || '';
    prLabel = pr ? `${pr.ref} ${pr.title}` : '';
  }

  function parsePorts() {
    if (!ports.trim()) return [];
    return ports.split(',').map((entry) => {
      const match = /^\s*(\d{1,5}):(\d{1,5})\s*$/.exec(entry);
      if (!match) throw new Error('Use host:container port pairs separated by commas, e.g. 3000:3000');
      const host = Number(match[1]);
      const container = Number(match[2]);
      if (host < 1 || host > 65535 || container < 1 || container > 65535) throw new Error('Ports must be between 1 and 65535');
      return { host, container };
    });
  }

  async function refreshContainers() {
    try {
      containers = await api('dockerContainers', {}, { repo });
      containersError = null;
    } catch (err) { containersError = err.message; }
  }

  async function poll() {
    if (polling || disposed) return;
    polling = true;
    const previousId = job?.id;
    try {
      const next = previousId ? await api('dockerJob', { id: previousId }, { repo }) : await api('dockerLatest', {}, { repo });
      if (disposed || previousId !== job?.id) return;
      const wasRunning = job && !job.finished;
      job = next;
      if (wasRunning && job?.finished) await refreshContainers();
    } catch (err) { error = err.message; }
    finally { polling = false; }
  }

  async function start() {
    if (busy || (job && !job.finished)) return;
    error = null;
    busy = true;
    try {
      const mappings = parsePorts();
      const dockerfile = template;
      if (!dockerfile.trim()) throw new Error('Enter a Dockerfile template');
      let sha;
      let description;
      if (source === 'pr') {
        if (!prNumber || !prSha) throw new Error('Select a pull request with a known head commit');
        if (!(await confirmDialog('Resolve PR head?', `Resolve ${prLabel} at ${prSha}. If necessary, gitstuff will fetch it from the configured remote and update a remote-tracking ref.`, { confirmLabel: 'Resolve' }))) return;
        const result = await api('prDockerHead', { number: prNumber, sha: prSha }, { repo });
        sha = result.sha;
        description = `${result.ref} head`;
      } else {
        if (!revision.trim()) throw new Error('Enter a branch, tag or commit');
        sha = (await api('dockerResolve', { rev: revision.trim() }, { repo })).revision;
        description = revision.trim();
      }
      if (app.repo !== repo) throw new Error('The repository changed; reopen Docker for the new repository');
      const mappingText = mappings.length ? mappings.map((p) => `127.0.0.1:${p.host} → ${p.container}/tcp`).join(', ') : 'None';
      if (!(await confirmDialog('Build and run in Docker?', `Source: ${description}\nCommit: ${sha}\nPorts: ${mappingText}\n\nThe source and template are sent to the Docker daemon, which may be remote. The Dockerfile and repository code can execute commands and use the network. Docker is not a security boundary for untrusted code. Images and containers remain on the Docker host.`, { confirmLabel: 'Build and run', danger: true }))) return;
      if (app.repo !== repo) throw new Error('The repository changed; reopen Docker for the new repository');
      const started = await api('dockerStart', { rev: sha, template: dockerfile, ports: mappings }, { repo });
      job = { ...started, phase: 'preparing', output: '', finished: null };
      await poll();
    } catch (err) { error = err.message; }
    finally { busy = false; }
  }

  async function showLogs(container) {
    error = null;
    try { logText = { name: container.name, output: (await api('dockerLogs', { id: container.id }, { repo })).output }; }
    catch (err) { error = err.message; }
  }

  async function containerAction(container, action) {
    const title = action === 'dockerStop' ? 'Stop container?' : 'Remove container?';
    if (!(await confirmDialog(title, `${container.name} (${container.id.slice(0, 12)})`, { confirmLabel: action === 'dockerStop' ? 'Stop' : 'Remove', danger: true }))) return;
    try {
      await api(action, { id: container.id }, { repo });
      await refreshContainers();
    } catch (err) { error = err.message; }
  }

  onMount(() => {
    loadTemplates();
    refreshContainers();
    poll();
    if (source === 'pr') loadPrs();
    const timer = setInterval(() => { if (job && !job.finished) poll(); }, 2000);
    return () => { disposed = true; clearInterval(timer); };
  });
</script>

<div class="pane">
  <div class="pane-toolbar"><b>Docker</b><span class="text-xs opacity-70">Build and run a committed revision</span></div>
  <div class="pane-scroll p-4 space-y-4">
    <p class="text-sm">The selected commit is supplied as the build context. Use <code>COPY . .</code> to copy the code. Gitstuff does not inject Git credentials, but committed secrets are included. Docker and its daemon must be available to this server.</p>
    <p class="text-xs opacity-70">Git archive export attributes apply. Submodule contents and Git LFS objects are not downloaded. Templates are stored only in this browser for this repository; do not put secrets in them.</p>
    {#if error}<ErrorBox message={error} />{/if}
    {#if storageError}<ErrorBox message={storageError} />{/if}
    <section class="space-y-2 border border-base-300 rounded-box p-3">
      <h3 class="font-semibold">Dockerfile template</h3>
      <div class="flex flex-wrap gap-2">
        <select class="select select-sm" aria-label="Saved template" bind:value={selectedTemplate} onchange={selectTemplate}>
          <option value="">Saved templates…</option>
          {#each templates as item (item.name)}<option value={item.name}>{item.name}</option>{/each}
        </select>
        <input class="input input-sm" aria-label="Template name" placeholder="Template name" bind:value={name} />
        <button class="btn btn-sm" disabled={!name.trim() || !template.trim() || !!storageError} onclick={saveTemplate}>Save template</button>
        <button class="btn btn-sm" disabled={!selectedTemplate || !!storageError} onclick={deleteTemplate}>Delete template</button>
      </div>
      <textarea class="textarea w-full font-mono text-xs" rows="10" aria-label="Dockerfile template" bind:value={template}></textarea>
      <p class="text-xs opacity-70">The starter is a Node example. Adjust its base image, install and start commands for your project.</p>
    </section>
    <section class="space-y-2 border border-base-300 rounded-box p-3">
      <h3 class="font-semibold">Source and ports</h3>
      <select class="select select-sm" aria-label="Source type" bind:value={source} onchange={() => { if (source === 'pr') loadPrs(); }}>
        <option value="revision">Commit, branch or tag</option>
        <option value="pr">Pull request head</option>
      </select>
      {#if source === 'revision'}
        <input class="input input-sm" aria-label="Branch or commit" list="docker-refs" bind:value={revision} />
        <datalist id="docker-refs"><option value="HEAD"></option>{#each refNames() as ref (ref)}<option value={ref}></option>{/each}</datalist>
      {:else}
        <select class="select select-sm max-w-full" aria-label="Pull request" bind:value={prNumber} onchange={selectPr}>
          <option value="">Select a pull request…</option>
          {#if prNumber && !prs.some((item) => String(item.number) === prNumber)}<option value={prNumber}>{prLabel} ({prSha.slice(0, 12)})</option>{/if}
          {#each prs as pr (pr.number)}<option value={String(pr.number)}>{pr.ref} {pr.title} ({(pr.sha || '').slice(0, 12)})</option>{/each}
        </select>
        <button class="btn btn-sm" onclick={loadPrs}>Refresh PRs</button>
        {#if prError}<ErrorBox message={prError} />{/if}
      {/if}
      <label class="block text-sm">Port mappings (optional, TCP; bound to localhost)
        <input class="input input-sm w-full max-w-md" placeholder="3000:3000, 8080:80" bind:value={ports} />
      </label>
      <button class="btn btn-sm btn-primary" disabled={busy || (job && !job.finished)} onclick={start}>{busy ? 'Preparing…' : 'Build and run'}</button>
    </section>
    {#if job}
      <section class="space-y-2 border border-base-300 rounded-box p-3">
        <h3 class="font-semibold">Build: {job.phase} <span class="text-xs opacity-70">{job.revision}</span></h3>
        {#if job.image}<p class="text-xs break-all">Image: {job.image}</p>{/if}
        {#if job.error}<ErrorBox message={job.error} />{/if}
        {#if job.warning}<ErrorBox message={job.warning} />{/if}
        <pre class="bg-base-200 p-2 text-xs whitespace-pre-wrap break-all max-h-80 overflow-auto">{job.output || 'Preparing…'}</pre>
        <p class="text-xs opacity-70">Build output is limited to the last 1 MiB. Builds continue if you leave this view.</p>
      </section>
    {/if}
    <section class="space-y-2 border border-base-300 rounded-box p-3">
      <div class="flex items-center gap-2"><h3 class="font-semibold">Containers for this repository</h3><button class="btn btn-xs" onclick={refreshContainers}>Refresh</button></div>
      {#if containersError}<ErrorBox message={containersError} />{/if}
      {#each containers as container (container.id)}
        <div class="flex flex-wrap gap-2 items-center text-sm">
          <b>{container.name}</b><code>{container.id.slice(0, 12)}</code><span>{container.status}</span><span>{container.ports}</span>
          <button class="btn btn-xs" onclick={() => showLogs(container)}>Logs</button>
          <button class="btn btn-xs" disabled={container.state !== 'running'} onclick={() => containerAction(container, 'dockerStop')}>Stop</button>
          <button class="btn btn-xs" disabled={container.state === 'running'} onclick={() => containerAction(container, 'dockerRemove')}>Remove</button>
        </div>
      {:else}{#if !containersError}<p class="text-sm opacity-70">No gitstuff containers found for this repository.</p>{/if}{/each}
      {#if logText}
        <div class="flex gap-2"><b>Logs: {logText.name}</b><button class="btn btn-xs" onclick={() => logText = null}>Close</button></div>
        <pre class="bg-base-200 p-2 text-xs whitespace-pre-wrap break-all max-h-80 overflow-auto">{logText.output || '(no output)'}</pre>
      {/if}
    </section>
  </div>
</div>
