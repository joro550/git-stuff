<script>
  import { onMount } from 'svelte';
  import { api, dockerLogsUrl } from '../lib/api.js';
  import { confirmDialog } from '../lib/ui.svelte.js';
  import ErrorBox from './ErrorBox.svelte';

  let { repo, refreshKey, host, scheme } = $props();
  let containers = $state.raw([]);
  let projects = $state.raw([]);
  let images = $state.raw([]);
  let containersError = $state(null);
  let projectsError = $state(null);
  let imagesError = $state(null);
  let actionError = $state(null);
  let logName = $state('');
  let logText = $state('');
  let logError = $state(null);
  let logFilter = $state('');
  let errorsOnly = $state(false);
  let logStream;
  let mounted = false;
  let refreshing = false;
  let left = $state('');
  let right = $state('');

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    await Promise.all([
      api('dockerContainers', {}, { repo }).then((items) => { containers = items; containersError = null; }, (err) => { containersError = err.message; }),
      api('dockerComposeProjects', {}, { repo }).then((items) => { projects = items; projectsError = null; }, (err) => { projectsError = err.message; }),
      api('dockerImages', {}, { repo }).then((items) => { images = items; imagesError = null; }, (err) => { imagesError = err.message; }),
    ]);
    refreshing = false;
  }

  $effect(() => {
    refreshKey;
    if (mounted) refresh();
  });

  function closeLogs() {
    logStream?.close();
    logStream = null;
    logName = '';
  }

  function openLogs(container) {
    closeLogs();
    logName = container.name;
    logText = '';
    logError = null;
    const stream = new EventSource(dockerLogsUrl(repo, container.id));
    logStream = stream;
    stream.addEventListener('log', (event) => {
      try {
        const { text } = JSON.parse(event.data);
        if (typeof text !== 'string') throw new Error('Invalid log message');
        logText = (logText + text).slice(-262144);
      } catch (err) { logError = err.message; stream.close(); }
    });
    stream.addEventListener('stream-error', (event) => {
      try { logError = JSON.parse(event.data).message || 'Docker log stream failed'; }
      catch { logError = 'Docker returned an invalid log error'; }
      stream.close();
    });
    stream.addEventListener('done', () => stream.close());
    stream.onerror = () => { if (logStream === stream) logError = 'Live log connection closed. Reopen logs to retry.'; stream.close(); };
  }

  const filteredLogs = $derived(logText.split('\n').filter((line) =>
    (!logFilter || line.toLowerCase().includes(logFilter.toLowerCase()))
    && (!errorsOnly || /\b(error|fatal|exception)\b/i.test(line))).join('\n'));

  async function action(method, data, title, detail) {
    actionError = null;
    if (!(await confirmDialog(title, detail, { confirmLabel: 'Continue', danger: true }))) return;
    try { await api(method, data, { repo }); await refresh(); }
    catch (err) { actionError = err.message; }
  }

  const previews = $derived.by(() => {
    let base;
    try {
      base = new URL(`${scheme}://${host}/`);
      if (!host || base.username || base.password || base.port || base.pathname !== '/' || base.search || base.hash) return [];
    } catch { return []; }
    return containers.flatMap((container) => (container.bindings || [])
      .filter((binding) => /^\d+$/.test(binding.hostPort) && binding.target.endsWith('/tcp'))
      .map((binding) => {
        const url = new URL(base);
        url.port = binding.hostPort;
        return { key: `${container.id}:${binding.hostPort}:${binding.target}`, url: url.href,
          label: `${container.name} · ${binding.hostPort} → ${binding.target}` };
      }));
  });
  const leftUrl = $derived(previews.find((item) => item.key === left)?.url);
  const rightUrl = $derived(previews.find((item) => item.key === right)?.url);

  onMount(() => {
    mounted = true;
    refresh();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 5000);
    return () => { mounted = false; clearInterval(timer); closeLogs(); };
  });
</script>

<section class="space-y-2 border border-base-300 rounded-box p-3">
  <div class="flex items-center gap-2"><h3 class="font-semibold">Containers</h3><button class="btn btn-xs" onclick={refresh}>Refresh</button></div>
  {#if actionError}<ErrorBox message={actionError} />{/if}
  {#if containersError}<ErrorBox message={containersError} />{/if}
  {#each containers as container (container.id)}
    <div class="border-t border-base-300 py-2 text-sm">
      <div class="flex flex-wrap gap-2 items-center">
        <b>{container.name}</b><code>{container.id.slice(0, 12)}</code>
        <span>{container.status}</span><span>Health: {container.health || 'unknown'}</span>
        {#if container.revision}<code>{container.revision.slice(0, 12)}</code>{/if}
        <button class="btn btn-xs" onclick={() => openLogs(container)}>Live logs</button>
        <button class="btn btn-xs" disabled={container.state !== 'running'} onclick={() => action('dockerStop', { id: container.id }, 'Stop container?', container.name)}>Stop</button>
        <button class="btn btn-xs" disabled={container.state === 'running'} onclick={() => action('dockerRemove', { id: container.id }, 'Remove container?', container.name)}>Remove</button>
      </div>
      {#if container.detailsError}<p class="text-error text-xs">{container.detailsError}</p>{/if}
      <div class="text-xs">{container.ports}</div>
      {#each previews.filter((item) => item.key.startsWith(`${container.id}:`)) as preview (preview.key)}
        <a class="link text-xs mr-2" href={preview.url} target="_blank" rel="noopener noreferrer">Open {preview.label}</a>
      {/each}
    </div>
  {:else}{#if !containersError}<p class="text-sm opacity-70">No gitstuff containers found for this repository.</p>{/if}{/each}
  {#if logName}
    <div class="flex flex-wrap gap-2 items-center"><b>Live logs: {logName}</b>
      <input class="input input-xs" aria-label="Filter logs" placeholder="Filter text" bind:value={logFilter} />
      <label class="text-xs"><input type="checkbox" class="checkbox checkbox-xs" bind:checked={errorsOnly} /> Errors only</label>
      <button class="btn btn-xs" onclick={closeLogs}>Close</button>
    </div>
    {#if logError}<ErrorBox message={logError} />{/if}
    <p class="text-xs opacity-70">Error filtering matches “error”, “fatal” or “exception”. Logs can contain secrets; only the latest 262,144 characters are retained.</p>
    <pre class="bg-base-200 p-2 text-xs whitespace-pre-wrap break-all max-h-80 overflow-auto">{filteredLogs || '(no matching output)'}</pre>
  {/if}
</section>

<section class="space-y-2 border border-base-300 rounded-box p-3">
  <h3 class="font-semibold">Compare previews</h3>
  <p class="text-xs opacity-70">Choose ports from two running containers. Some apps block embedding; use their Open links instead. Remote Docker hosts may require a tunnel because standalone ports bind to the Docker host's localhost.</p>
  <div class="grid md:grid-cols-2 gap-2">
    {#each ['left', 'right'] as side (side)}
      <div class="min-w-0">
        <select class="select select-sm w-full" aria-label={`${side} preview`} value={side === 'left' ? left : right} onchange={(event) => { if (side === 'left') left = event.currentTarget.value; else right = event.currentTarget.value; }}>
          <option value="">Select a preview…</option>
          {#each previews as item (item.key)}<option value={item.key}>{item.label}</option>{/each}
        </select>
        {#if side === 'left' ? leftUrl : rightUrl}
          <iframe title={`${side} container preview`} src={side === 'left' ? leftUrl : rightUrl} sandbox="allow-forms allow-scripts" class="w-full h-96 bg-white border border-base-300 mt-2"></iframe>
        {/if}
      </div>
    {/each}
  </div>
</section>

<section class="space-y-2 border border-base-300 rounded-box p-3">
  <h3 class="font-semibold">Compose projects</h3>
  {#if projectsError}<ErrorBox message={projectsError} />{/if}
  {#each projects as project (project.project)}
    <div class="flex flex-wrap gap-2 items-center text-sm">
      <code>{project.project}</code><span>{project.revision.slice(0, 12)} · {project.containers} container(s)</span>
      <button class="btn btn-xs" onclick={() => action('dockerComposeStop', { project: project.project }, 'Stop Compose project?', project.project)}>Stop</button>
      <button class="btn btn-xs" onclick={() => action('dockerComposeRemove', { project: project.project }, 'Remove Compose project?', `${project.project}\nStop its containers first. Project networks and the source snapshot are removed; named volumes are preserved.`)}>Remove</button>
    </div>
  {:else}{#if !projectsError}<p class="text-sm opacity-70">No gitstuff Compose projects found.</p>{/if}{/each}
</section>

<section class="space-y-2 border border-base-300 rounded-box p-3">
  <h3 class="font-semibold">Managed images</h3>
  <p class="text-xs opacity-70">Images used by any container cannot be removed here. Removing a tag does not remove other users' tags.</p>
  {#if imagesError}<ErrorBox message={imagesError} />{/if}
  {#each images as image (image.tag)}
    <div class="flex flex-wrap gap-2 items-center text-sm">
      <code>{image.tag}</code><span>{image.size} · {image.inUse ? 'in use' : image.detailsError ? 'usage unknown' : 'unused'}</span>
      <button class="btn btn-xs" disabled={image.inUse || !!image.detailsError} onclick={() => action('dockerRemoveImage', { tag: image.tag }, 'Remove unused image tag?', image.tag)}>Remove</button>
      {#if image.detailsError}<span class="text-error">{image.detailsError}</span>{/if}
    </div>
  {:else}{#if !imagesError}<p class="text-sm opacity-70">No tagged gitstuff images found.</p>{/if}{/each}
</section>
