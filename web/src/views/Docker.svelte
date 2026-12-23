<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { refNames } from '../lib/actions.js';
  import { confirmDialog, toast } from '../lib/ui.svelte.js';
  import ErrorBox from '../components/ErrorBox.svelte';
  import DockerResources from '../components/DockerResources.svelte';

  let { params } = $props();
  const repo = app.repo;
  const storageKey = `docker-templates:${JSON.stringify(repo)}`;
  const profilesKey = `docker-profiles:${JSON.stringify(repo)}`;
  const example = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nEXPOSE 3000\nCMD ["npm", "start"]\n';
  const starters = {
    node: example,
    angular: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nEXPOSE 4200\nCMD ["npm", "start", "--", "--host", "0.0.0.0"]\n',
    dotnet: 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /out\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nWORKDIR /app\nCOPY --from=build /out .\nEXPOSE 8080\nCMD ["dotnet", "YOUR_APP.dll"]\n',
    python: 'FROM python:3.13-slim\nWORKDIR /app\nCOPY . .\nRUN pip install --no-cache-dir -r requirements.txt\nEXPOSE 8000\nCMD ["python", "app.py"]\n',
  };
  let templates = $state.raw([]);
  let name = $state('');
  let selectedTemplate = $state('');
  let template = $state(example);
  let starter = $state('');
  let profiles = $state.raw([]);
  let profileName = $state('');
  let selectedProfile = $state('');
  let mode = $state('single');
  let composeKind = $state('file');
  let composePath = $state('compose.yaml');
  let composeText = $state('services:\n  app:\n    build: .\n');
  let primary = $state('');
  let source = $state(params.number ? 'pr' : 'revision');
  let revision = $state(params.rev || 'HEAD');
  let prs = $state.raw([]);
  let prNumber = $state(params.number || '');
  let prSha = $state(params.sha || '');
  let prLabel = $state(params.number ? `PR ${params.number}` : '');
  let ports = $state('');
  let environment = $state('');
  let secrets = $state([]);
  let cpus = $state('');
  let memory = $state('');
  let health = $state('');
  let previewHost = $state('localhost');
  let previewScheme = $state('http');
  let error = $state(null);
  let storageError = $state(null);
  let prError = $state(null);
  let job = $state.raw(null);
  let jobKind = $state(null);
  let resourcesVersion = $state(0);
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

  function loadProfiles() {
    try {
      const saved = JSON.parse(localStorage.getItem(profilesKey) || '[]');
      const stringFields = ['template', 'composePath', 'composeText', 'primary', 'ports', 'environment', 'health', 'previewHost'];
      if (!Array.isArray(saved) || !saved.every((item) => {
        const s = item?.settings;
        return typeof item?.name === 'string' && !!item.name.trim() && s && typeof s === 'object'
          && stringFields.every((field) => typeof s[field] === 'string')
          && ['single', 'compose'].includes(s.mode) && ['file', 'editor'].includes(s.composeKind)
          && ['http', 'https'].includes(s.previewScheme)
          && ['cpus', 'memory'].every((field) => typeof s[field] === 'string' || (typeof s[field] === 'number' && Number.isFinite(s[field])));
      }) || new Set(saved.map((item) => item.name)).size !== saved.length) throw new Error('Invalid run profile data');
      profiles = saved;
    } catch (err) { storageError = `Could not load Docker profiles: ${err.message}`; }
  }

  function selectProfile() {
    const item = profiles.find((entry) => entry.name === selectedProfile);
    if (!item) return;
    const s = item.settings;
    profileName = item.name;
    template = s.template;
    mode = s.mode;
    composeKind = s.composeKind;
    composePath = s.composePath;
    composeText = s.composeText;
    primary = s.primary;
    ports = s.ports;
    environment = s.environment;
    cpus = s.cpus;
    memory = s.memory;
    health = s.health;
    previewHost = s.previewHost;
    previewScheme = s.previewScheme;
    secrets = [];
  }

  async function saveProfile() {
    if (storageError || !profileName.trim()) return;
    const title = profileName.trim();
    if (profiles.some((item) => item.name === title)
      && !(await confirmDialog('Replace profile?', `Replace the local profile "${title}"?`, { confirmLabel: 'Replace' }))) return;
    const settings = { template, mode, composeKind, composePath, composeText, primary, ports, environment,
      cpus: cpus ?? '', memory: memory ?? '', health, previewHost, previewScheme };
    const next = [...profiles.filter((item) => item.name !== title), { name: title, settings }];
    try {
      localStorage.setItem(profilesKey, JSON.stringify(next));
      profiles = next;
      selectedProfile = title;
      toast('Profile saved without secret values', 'success');
    } catch (err) { storageError = `Could not save Docker profile: ${err.message}`; }
  }

  async function deleteProfile() {
    if (!selectedProfile || !(await confirmDialog('Delete profile?', `Delete the local profile "${selectedProfile}"?`, { confirmLabel: 'Delete', danger: true }))) return;
    const next = profiles.filter((item) => item.name !== selectedProfile);
    try {
      localStorage.setItem(profilesKey, JSON.stringify(next));
      profiles = next;
      selectedProfile = '';
      profileName = '';
    } catch (err) { storageError = `Could not delete Docker profile: ${err.message}`; }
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
      const match = /^\s*(auto|\d{1,5}):(\d{1,5})\s*$/i.exec(entry);
      if (!match) throw new Error('Use host:container pairs separated by commas, e.g. auto:3000');
      const host = match[1].toLowerCase() === 'auto' ? 0 : Number(match[1]);
      const container = Number(match[2]);
      if (host < 0 || host > 65535 || container < 1 || container > 65535) throw new Error('Ports must be between 1 and 65535, or use auto for a host port');
      return { host, container };
    });
  }

  function parseEnvironment() {
    const vars = environment.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('#')).map((line) => {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (!match) throw new Error('Use NAME=value for each environment variable');
      return { name: match[1], value: match[2] };
    });
    for (const secret of secrets) {
      if (!secret.name && !secret.value) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret.name) || /[\r\n]/.test(secret.value)) throw new Error('Enter a valid secret name and a single-line value');
      vars.push({ name: secret.name, value: secret.value, secret: true });
    }
    if (new Set(vars.map((item) => item.name)).size !== vars.length) throw new Error('Environment variable names must be unique');
    return vars;
  }

  async function poll() {
    if (polling || disposed) return;
    polling = true;
    const previousId = job?.id;
    try {
      let next;
      let kind = jobKind;
      if (previousId) next = await api(kind === 'compose' ? 'dockerComposeJob' : 'dockerJob', { id: previousId }, { repo });
      else {
        const [single, compose] = await Promise.all([api('dockerLatest', {}, { repo }), api('dockerComposeLatest', {}, { repo })]);
        const candidates = [{ value: single, kind: 'single' }, { value: compose, kind: 'compose' }].filter((item) => item.value);
        candidates.sort((a, b) => Number(!b.value.finished) - Number(!a.value.finished) || (b.value.started || 0) - (a.value.started || 0));
        next = candidates[0]?.value || null;
        kind = candidates[0]?.kind || null;
      }
      if (disposed || previousId !== job?.id) return;
      const wasRunning = job && !job.finished;
      job = next;
      jobKind = kind;
      if (wasRunning && job?.finished) resourcesVersion++;
    } catch (err) { error = err.message; }
    finally { polling = false; }
  }

  async function start() {
    if (busy || (job && !job.finished)) return;
    error = null;
    busy = true;
    try {
      const mappings = mode === 'single' ? parsePorts() : [];
      const variables = parseEnvironment();
      const dockerfile = template;
      if ((mode === 'single' || primary.trim()) && !dockerfile.trim()) throw new Error('Enter a Dockerfile template');
      if (mode === 'compose' && composeKind === 'file' && !composePath.trim()) throw new Error('Enter a Compose file path');
      if (mode === 'compose' && composeKind === 'editor' && !composeText.trim()) throw new Error('Enter a Compose configuration');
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
      const mappingText = mode === 'compose' ? 'Defined by Compose' : mappings.length ? mappings.map((p) => `127.0.0.1:${p.host || 'auto'} → ${p.container}/tcp`).join(', ') : 'None';
      const limitsText = mode === 'single' ? `\nCPU limit: ${cpus || 'None'}\nMemory limit: ${memory ? `${memory} MiB` : 'None'}\nHealth check: ${health || 'None'}` : `\nCompose: ${composeKind === 'file' ? composePath : 'Editor'}\nTemplate service: ${primary || 'None'}`;
      const composeWarning = mode === 'compose' ? '\nCompose can mount and modify host files, use external resources, and expose ports beyond localhost.' : '';
      if (!(await confirmDialog('Build and run in Docker?', `Source: ${description}\nCommit: ${sha}\nPorts: ${mappingText}${limitsText}\nEnvironment names: ${variables.map((item) => item.name).join(', ') || 'None'}\n\nThe source and build configuration are sent to the Docker daemon, which may be remote. The Dockerfile and repository code can execute commands and use the network.${composeWarning}\nDocker is not a security boundary for untrusted code. Images and containers remain on the Docker host.`, { confirmLabel: 'Build and run', danger: true }))) return;
      if (app.repo !== repo) throw new Error('The repository changed; reopen Docker for the new repository');
      const kind = mode;
      const started = kind === 'compose'
        ? await api('dockerComposeStart', { rev: sha, template: dockerfile, config: composeKind === 'file' ? { kind: 'file', path: composePath.trim() } : { kind: 'editor', text: composeText }, primary: primary.trim(), environment: variables }, { repo })
        : await api('dockerStart', { rev: sha, template: dockerfile, ports: mappings, environment: variables, cpus, memory, health }, { repo });
      secrets = [];
      jobKind = kind;
      job = { ...started, phase: 'preparing', output: '', finished: null };
      await poll();
    } catch (err) { error = err.message; }
    finally { busy = false; }
  }

  onMount(() => {
    loadTemplates();
    loadProfiles();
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
      <h3 class="font-semibold">Run profiles</h3>
      <div class="flex flex-wrap gap-2">
        <select class="select select-sm" aria-label="Saved profile" bind:value={selectedProfile} onchange={selectProfile}>
          <option value="">Saved profiles…</option>
          {#each profiles as item (item.name)}<option value={item.name}>{item.name}</option>{/each}
        </select>
        <input class="input input-sm" aria-label="Profile name" placeholder="Profile name" bind:value={profileName} />
        <button class="btn btn-sm" disabled={!profileName.trim() || !!storageError} onclick={saveProfile}>Save profile</button>
        <button class="btn btn-sm" disabled={!selectedProfile || !!storageError} onclick={deleteProfile}>Delete profile</button>
      </div>
      <p class="text-xs opacity-70">Profiles are private to this browser and include the template, Compose settings and non-secret variables. Secret values below are never saved in profiles.</p>
    </section>
    <section class="space-y-2 border border-base-300 rounded-box p-3">
      <h3 class="font-semibold">Dockerfile template</h3>
      <div class="flex flex-wrap gap-2">
        <select class="select select-sm" aria-label="Template starter" bind:value={starter} onchange={() => { if (starter) template = starters[starter]; }}>
          <option value="">Choose a starter…</option>
          <option value="node">Node</option><option value="angular">Angular</option><option value="dotnet">.NET</option><option value="python">Python</option>
        </select>
        <select class="select select-sm" aria-label="Saved template" bind:value={selectedTemplate} onchange={selectTemplate}>
          <option value="">Saved templates…</option>
          {#each templates as item (item.name)}<option value={item.name}>{item.name}</option>{/each}
        </select>
        <input class="input input-sm" aria-label="Template name" placeholder="Template name" bind:value={name} />
        <button class="btn btn-sm" disabled={!name.trim() || !template.trim() || !!storageError} onclick={saveTemplate}>Save template</button>
        <button class="btn btn-sm" disabled={!selectedTemplate || !!storageError} onclick={deleteTemplate}>Delete template</button>
      </div>
      <textarea class="textarea w-full font-mono text-xs" rows="10" aria-label="Dockerfile template" bind:value={template}></textarea>
      <p class="text-xs opacity-70">Starters are examples: adjust base versions, install/start commands and the .NET DLL name for your project.</p>
    </section>
    <section class="space-y-2 border border-base-300 rounded-box p-3">
      <h3 class="font-semibold">Source and ports</h3>
      <label class="block text-sm">Run mode
        <select class="select select-sm" bind:value={mode}><option value="single">Single container</option><option value="compose">Docker Compose</option></select>
      </label>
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
      {#if mode === 'single'}
        <label class="block text-sm">Port mappings (TCP, localhost; use auto for a free host port)
          <input class="input input-sm w-full max-w-md" placeholder="auto:3000, 8080:80" bind:value={ports} />
        </label>
        <div class="flex flex-wrap gap-2">
          <label class="text-sm">CPU limit (optional)<input class="input input-sm w-28" type="number" min="0.01" max="128" step="0.01" bind:value={cpus} /></label>
          <label class="text-sm">Memory MiB (optional)<input class="input input-sm w-32" type="number" min="16" max="1048576" step="1" bind:value={memory} /></label>
        </div>
        <label class="block text-sm">Health-check command inside the container (optional)
          <input class="input input-sm w-full" placeholder="curl -f http://localhost:3000/health || exit 1" bind:value={health} />
        </label>
      {:else}
        <label class="block text-sm">Compose configuration
          <select class="select select-sm" bind:value={composeKind}><option value="file">File in selected commit</option><option value="editor">Edit configuration</option></select>
        </label>
        {#if composeKind === 'file'}
          <input class="input input-sm w-full" aria-label="Compose file path" placeholder="compose.yaml" bind:value={composePath} />
        {:else}
          <textarea class="textarea w-full font-mono text-xs" rows="8" aria-label="Compose configuration" bind:value={composeText}></textarea>
        {/if}
        <label class="block text-sm">Apply the Dockerfile template to this service (optional)
          <input class="input input-sm" placeholder="app" bind:value={primary} />
        </label>
        <p class="text-xs opacity-70">Leave the service blank to use the Compose file's own build settings. Configure its ports, limits and health checks in Compose. Compose can mount host files. Its isolated source snapshot remains until you remove the project; volumes are preserved.</p>
      {/if}
      <label class="block text-sm">Non-secret environment variables (one NAME=value per line; saved in profiles)
        <textarea class="textarea w-full font-mono text-xs" rows="3" bind:value={environment}></textarea>
      </label>
      <div class="space-y-1">
        <b class="text-sm">Secret values (enter for each run)</b>
        {#each secrets as secret, index (index)}
          <div class="flex flex-wrap gap-2">
            <input class="input input-sm" aria-label="Secret name" placeholder="NAME" bind:value={secret.name} />
            <input class="input input-sm" aria-label="Secret value" type="password" autocomplete="off" placeholder="Value" bind:value={secret.value} />
            <button class="btn btn-xs" onclick={() => secrets = secrets.filter((_, i) => i !== index)}>Remove</button>
          </div>
        {/each}
        <button class="btn btn-xs" onclick={() => secrets = [...secrets, { name: '', value: '' }]}>Add secret</button>
        <p class="text-xs opacity-70">Secret fields are not saved in profiles. Values are temporarily written to a local environment file and may be visible through Docker inspection or application logs; a crash may leave the file. Compose or build configuration can write values into images or files. Reference variables from the Compose configuration.</p>
      </div>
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
      <h3 class="font-semibold">Preview links</h3>
      <div class="flex gap-2">
        <select class="select select-sm" aria-label="Preview scheme" bind:value={previewScheme}><option value="http">HTTP</option><option value="https">HTTPS</option></select>
        <input class="input input-sm" aria-label="Preview host" placeholder="localhost" bind:value={previewHost} />
      </div>
      <p class="text-xs opacity-70">Enter a hostname or IP address without a port. Use a tunnel or reachable host for remote Docker daemons.</p>
    </section>
    <DockerResources {repo} refreshKey={resourcesVersion} host={previewHost} scheme={previewScheme} />
  </div>
</div>
