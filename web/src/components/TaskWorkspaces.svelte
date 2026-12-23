<script>
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { refNames } from '../lib/actions.js';
  import { parseDockerPorts } from '../lib/docker-ports.js';
  import { confirmDialog, copyText, formDialog, outputDialog } from '../lib/ui.svelte.js';
  import { openRepo } from '../lib/session.js';
  import ErrorBox from './ErrorBox.svelte';

  const repo = app.repo;
  const starter = 'FROM node:22-alpine\nWORKDIR /workspace\n';
  let tasks = $state.raw([]);
  let error = $state(null);
  let dockerError = $state(null);
  let logTask = $state(null);
  let logContainer = $state(null);
  let logText = $state('');
  let logError = $state(null);
  let loading = false;
  let readingLogs = false;

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const result = await api('taskWorkspaces', {}, { repo });
      tasks = result.tasks;
      dockerError = result.dockerError;
      error = null;
    } catch (err) { error = err.message; }
    finally { loading = false; }
  }

  async function readLogs() {
    if (!logTask || !logContainer || readingLogs) return;
    readingLogs = true;
    try {
      const result = await api('taskWorkspaceContainer', { id: logTask, container: logContainer, action: 'logs' }, { repo });
      logText = result.output;
      logError = null;
    } catch (err) { logError = err.message; }
    finally { readingLogs = false; }
  }

  onMount(() => {
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') { load(); readLogs(); }
    }, 5000);
    return () => clearInterval(timer);
  });

  async function create() {
    let templates;
    try {
      templates = JSON.parse(localStorage.getItem(`docker-templates:${JSON.stringify(repo)}`) || '[]');
      if (!Array.isArray(templates) || !templates.every((item) => typeof item?.name === 'string' && typeof item?.template === 'string')) throw new Error('Invalid template data');
    } catch (err) { error = `Could not load Docker templates: ${err.message}`; return; }
    let template = starter;
    if (templates.length) {
      const choice = await formDialog('Choose a Dockerfile', [{
        name: 'template', label: 'Starting template', type: 'select', value: 'starter',
        options: [{ value: 'starter', label: 'Node development starter' }, ...templates.map((item, index) => ({ value: String(index), label: item.name }))],
      }], { confirmLabel: 'Continue' });
      if (!choice) return;
      if (choice.template !== 'starter') template = templates[Number(choice.template)].template;
    }
    const top = app.overview.top;
    const parent = top.replace(/[\\/][^\\/]+$/, '');
    const sep = top.includes('\\') ? '\\' : '/';
    const values = await formDialog('Create task workspace', [
      { name: 'name', label: 'Task name', placeholder: 'Implement search' },
      { name: 'branch', label: 'New branch', placeholder: 'feature/search' },
      { name: 'ref', label: 'Base revision', value: app.overview.status.branch.head || 'HEAD', list: refNames() },
      { name: 'path', label: 'New worktree folder', value: `${parent}${sep}${app.overview.name}-task`, hint: 'Must not already exist. Its parent folder must exist.' },
      { name: 'notes', label: 'Task notes (optional)', type: 'textarea', rows: 2 },
      { name: 'template', label: 'Dockerfile template', type: 'textarea', rows: 5, value: template, hint: 'Built from the committed revision; the running worktree is mounted at /workspace. The image must contain /bin/sh.' },
      { name: 'setup', label: 'Setup command', value: 'npm ci', hint: 'Runs on every container start. Leave blank if not needed.' },
      { name: 'command', label: 'Development command', value: 'npm start -- --host 0.0.0.0', hint: 'The application must watch files and listen on 0.0.0.0 for live reload and port access.' },
      { name: 'dependencies', label: 'Dependency volume paths', value: 'node_modules', hint: 'Comma-separated paths relative to /workspace. Each path is hidden by a persistent Docker volume.' },
      { name: 'ports', label: 'Localhost ports', value: 'auto:3000', hint: 'Comma-separated host:container pairs; auto chooses an available host port.' },
    ], {
      wide: true, confirmLabel: 'Review and create',
      intro: 'A new branch and worktree will be created. The container uses a writable bind mount, so edits are visible in both directions.',
      validate: (v) => {
        if (!v.name.trim() || !v.branch.trim() || !v.path.trim() || !v.template.trim() || !v.command.trim()) return 'Name, branch, folder, Dockerfile and development command are required';
        try { parseDockerPorts(v.ports); } catch (err) { return err.message; }
        return null;
      },
    });
    if (!values) return;
    const trusted = await confirmDialog('Trust this task workspace?', 'Building and running this code can use the network and modify or delete files in the writable worktree, including Git metadata. Only run code and Dockerfiles you trust. Docker must have access to this folder; remote daemons may not share the server filesystem. Commands, notes and logs can contain sensitive data.', {
      danger: true, confirmLabel: 'Create and run',
    });
    if (!trusted) return;
    await act('createTaskWorkspace', {
      ...values, name: values.name.trim(), branch: values.branch.trim(), ref: values.ref.trim() || 'HEAD', path: values.path.trim(),
      dependencies: values.dependencies.split(',').map((item) => item.trim()).filter(Boolean),
      ports: parseDockerPorts(values.ports), trusted: true,
    }, { success: 'Task worktree created; building container', label: 'Creating task workspace' });
    await load();
  }

  async function notes(task) {
    const value = await formDialog('Task notes', [{ name: 'notes', label: 'Notes', type: 'textarea', rows: 6, value: task.notes }], { confirmLabel: 'Save' });
    if (value) { await act('updateTaskWorkspace', { id: task.id, notes: value.notes }, { success: 'Notes saved' }); await load(); }
  }

  async function configure(task) {
    const value = await formDialog('Configure task container', [
      { name: 'template', label: 'Dockerfile template', type: 'textarea', rows: 5, value: task.template },
      { name: 'setup', label: 'Setup command', value: task.setup },
      { name: 'command', label: 'Development command', value: task.command },
      { name: 'ports', label: 'Localhost ports', value: task.ports.map((p) => `${p.host || 'auto'}:${p.container}`).join(', ') },
    ], { wide: true, confirmLabel: 'Save configuration', intro: 'Remove the stopped container first. Build the container again to apply changes. Dependency volumes are preserved.',
      validate: (v) => {
        if (!v.template.trim() || !v.command.trim()) return 'Dockerfile and development command are required';
        try { parseDockerPorts(v.ports); } catch (err) { return err.message; }
        return null;
      } });
    if (!value) return;
    await act('configureTaskWorkspace', { id: task.id, ...value, ports: parseDockerPorts(value.ports) }, { success: 'Configuration saved' });
    await load();
  }

  async function containerAction(task, container, action) {
    if (action === 'logs') {
      logTask = task.id;
      logContainer = container.id;
      logText = '';
      await readLogs();
      return;
    }
    if (action === 'remove' && !(await confirmDialog('Remove task container?', 'The stopped container will be removed. The worktree, branch and dependency volumes are preserved.', { danger: true, confirmLabel: 'Remove container' }))) return;
    const result = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'removed';
    await act('taskWorkspaceContainer', { id: task.id, container: container.id, action, confirm: action === 'remove' }, { success: `Container ${result}` });
    await load();
  }

  async function remove(task) {
    const confirmed = await confirmDialog('Remove task workspace?', `Stop and remove this task's container and remove the worktree at:\n${task.path}\n\nGit refuses removal if there are changed, untracked or ignored files. The branch and dependency volumes are preserved.`, { danger: true, confirmLabel: 'Remove workspace' });
    if (!confirmed) return;
    await act('removeTaskWorkspace', { id: task.id, confirm: true }, { success: 'Workspace removed; branch and dependency volumes preserved' });
    await load();
  }

  async function deleteVolumes(task) {
    const confirmed = await confirmDialog('Permanently delete dependency volumes?', `This deletes all data in these task-owned Docker volumes:\n${task.volumes.map((item) => item.name).join('\n') || '(none)'}\n\nThe branch is not deleted.`, { danger: true, confirmLabel: 'Delete volumes' });
    if (!confirmed) return;
    await act('deleteTaskWorkspaceVolumes', { id: task.id, confirm: true }, { success: 'Task record and dependency volumes deleted' });
    await load();
  }
</script>

<section class="space-y-3 mb-6">
  <div class="flex flex-wrap gap-2 items-center">
    <h2 class="font-semibold">Task workspaces</h2>
    <span class="text-xs opacity-70">A worktree and a live development container.</span>
    <div class="flex-1"></div>
    <button class="btn btn-xs" onclick={load}>Refresh</button>
    <button class="btn btn-xs btn-primary" onclick={create}>+ Create task workspace</button>
  </div>
  <p class="text-xs opacity-70">File changes are shared immediately; automatic reload requires your development server to watch them. Docker Desktop may need polling. Setup runs on each start; lockfile or Dockerfile changes may require setup or a rebuild.</p>
  {#if error}<ErrorBox message={error} />{/if}
  {#if dockerError}<ErrorBox message={`Docker status unavailable: ${dockerError}`} />{/if}
  {#each tasks as task (task.id)}
    <div class="card card-border bg-base-200">
      <div class="card-body p-4 gap-2">
        <div class="flex flex-wrap gap-2 items-center">
          <b>{task.name}</b><code class="text-xs">{task.branch}</code>
          <span class="badge badge-sm">{task.state === 'removed' ? 'volumes retained' : task.state}</span>
          {#if task.job && !task.job.finished}<span class="badge badge-sm badge-info">{task.job.phase}</span>{/if}
          <div class="flex-1"></div>
          {#if task.state !== 'removed'}
            <button class="btn btn-xs" onclick={() => notes(task)}>Edit notes</button>
            <button class="btn btn-xs btn-error" disabled={!!task.job && !task.job.finished} onclick={() => remove(task)}>Remove…</button>
          {:else}
            <button class="btn btn-xs btn-error" onclick={() => deleteVolumes(task)}>Delete volumes…</button>
          {/if}
        </div>
        <button class="text-xs opacity-70 text-left break-all hover:underline" onclick={() => copyText(task.path)} title="Copy path">{task.path}</button>
        {#if task.notes}<p class="text-sm whitespace-pre-wrap">{task.notes}</p>{/if}
        {#if task.error}<p class="text-error text-xs">{task.error}</p>{/if}
        {#if task.job?.error}<p class="text-error text-xs">Build failed: {task.job.error}</p>{/if}
        {#if task.job?.warning}<p class="text-warning text-xs">{task.job.warning}</p>{/if}
        {#if task.jobError}<p class="text-warning text-xs">{task.jobError}</p>{/if}
        {#if task.job}<button class="btn btn-xs self-start" onclick={() => outputDialog('Task build output', task.job.output)}>Build output</button>{/if}
        {#if task.state !== 'removed'}
          <div class="flex flex-wrap gap-2">
            <button class="btn btn-xs" onclick={() => openRepo(task.path)}>Open in gitstuff</button>
            <button class="btn btn-xs" onclick={() => act('reveal', { path: task.path }, { refresh: false })}>Reveal folder</button>
            {#if !task.containers.length && (!task.job || task.job.finished) && !dockerError}
              <button class="btn btn-xs" onclick={() => configure(task)}>Configure…</button>
              <button class="btn btn-xs" onclick={async () => { await act('retryTaskWorkspace', { id: task.id }, { success: 'Building task container' }); await load(); }}>Build / retry</button>
            {/if}
          </div>
          {#each task.containers as container (container.id)}
            <div class="border-t border-base-300 pt-2 text-xs">
              <div class="flex flex-wrap gap-2 items-center">
                <b>{container.name}</b><span>{container.status}</span><span>Exit: {container.exitCode ?? 'unknown'}</span>
                <button class="btn btn-xs" onclick={() => containerAction(task, container, 'logs')}>Live logs</button>
                {#if container.state === 'running'}
                  <button class="btn btn-xs" onclick={() => containerAction(task, container, 'stop')}>Stop</button>
                {:else}
                  <button class="btn btn-xs" onclick={() => containerAction(task, container, 'start')}>Start</button>
                  <button class="btn btn-xs" onclick={() => containerAction(task, container, 'remove')}>Remove container…</button>
                {/if}
              </div>
              {#each container.bindings || [] as binding}
                {#if /^\d+$/.test(binding.hostPort) && binding.target.endsWith('/tcp')}
                  <a class="link mr-2" href={`http://localhost:${binding.hostPort}/`} target="_blank" rel="noopener noreferrer">Open localhost:{binding.hostPort} → {binding.target}</a>
                {/if}
              {/each}
            </div>
          {/each}
        {:else}
          <p class="text-xs opacity-70">Branch kept. Volumes: {task.volumes.map((item) => item.name).join(', ') || '(none)'}</p>
        {/if}
      </div>
    </div>
  {:else}
    <p class="text-sm opacity-70">No task workspaces yet.</p>
  {/each}
  {#if logTask}
    <div class="border border-base-300 rounded-box p-3">
      <div class="flex gap-2 items-center"><b class="text-sm">Live container logs</b><span class="text-xs opacity-70">Updated every five seconds; logs can contain secrets.</span><button class="btn btn-xs" onclick={() => { logTask = null; logContainer = null; }}>Close</button></div>
      {#if logError}<ErrorBox message={logError} />{/if}
      <pre class="bg-base-200 p-2 text-xs whitespace-pre-wrap break-all max-h-80 overflow-auto">{logText || '(no output)'}</pre>
    </div>
  {/if}
</section>
