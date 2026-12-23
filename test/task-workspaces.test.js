import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { createDockerMethods, executeDocker, rootAndLabel } from '../src/docker-runner.js';
import { createTaskWorkspaceMethods, dependencyPaths } from '../src/task-workspaces.js';
import { repoMethods } from '../src/repo.js';

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-task-test-'));
  const root = path.join(dir, 'repo');
  await fs.mkdir(root);
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'user.email', 'test@example.test']);
  await fs.writeFile(path.join(root, 'source.txt'), 'original');
  await fs.writeFile(path.join(root, '.gitignore'), 'ignored.txt\nnode_modules/\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'initial']);
  return { dir, root, worktree: path.join(dir, 'worktree') };
}

function fakeDocker() {
  const volumes = new Map();
  const containers = new Map();
  const jobs = new Map();
  const id = 'a'.repeat(64);
  const calls = [];
  const run = async (_command, args) => {
    calls.push(args);
    if (args[0] === 'volume' && args[1] === 'ls') return [...volumes.keys()].join('\n');
    if (args[0] === 'volume' && args[1] === 'inspect') return JSON.stringify(volumes.get(args.at(-1)));
    if (args[0] === 'volume' && args[1] === 'create') {
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
      volumes.set(args.at(-1), labels);
      return args.at(-1);
    }
    if (args[0] === 'volume' && args[1] === 'rm') { volumes.delete(args.at(-1)); return ''; }
    if (args[0] === 'inspect') return JSON.stringify(containers.get(args.at(-1)).labels);
    if (args[0] === 'stop') { containers.get(args.at(-1)).state = 'exited'; return ''; }
    if (args[0] === 'start') { containers.get(args.at(-1)).state = 'running'; return ''; }
    if (args[0] === 'rm') { containers.delete(args.at(-1)); return ''; }
    if (args[0] === 'logs') return 'development logs';
    throw new Error(`Unexpected Docker call: ${args.join(' ')}`);
  };
  const docker = {
    async dockerContainers() { return [...containers.values()].map(({ labels, ...container }) => container); },
    async dockerJob(_cwd, { id: jobId }) {
      if (!jobs.has(jobId)) throw new Error('Docker build is unavailable; the server may have restarted');
      return jobs.get(jobId);
    },
    async startTaskInternal(cwd, _config, task) {
      const { label } = await rootAndLabel(cwd);
      const labels = { 'com.gitstuff.repository': label, 'com.gitstuff.managed': 'true', 'com.gitstuff.task': task.id };
      containers.set(id, { id, taskId: task.id, state: 'running', labels });
      jobs.set(task.jobId, { id: task.jobId, phase: 'complete', finished: Date.now(), container: id });
      return { id: task.jobId };
    },
  };
  return { docker, run, calls, volumes, containers, id };
}

function settings(worktree) {
  return { name: 'Search', branch: 'feature/search', ref: 'HEAD', path: worktree, notes: 'Notes',
    template: 'FROM node:22-alpine', setup: 'npm ci', command: 'npm start',
    dependencies: ['node_modules'], ports: [{ host: 0, container: 3000 }], trusted: true };
}

test('isolates dependency paths and rejects unsafe or overlapping mounts', () => {
  assert.equal(Object.hasOwn(repoMethods, 'startTaskInternal'), false);
  assert.deepEqual(dependencyPaths(['node_modules', 'client/node_modules']), ['node_modules', 'client/node_modules']);
  for (const paths of [['../outside'], ['/absolute'], ['.git'], ['a', 'a/b'], ['a', 'A']]) {
    assert.throws(() => dependencyPaths(paths));
  }
});

test('persists task metadata across worktrees and preserves volumes until explicitly deleted', async () => {
  const { dir, root, worktree } = await fixture();
  const mock = fakeDocker();
  const methods = createTaskWorkspaceMethods(mock);
  try {
    await assert.rejects(methods.createTaskWorkspace(root, { ...settings(worktree), trusted: false }), /trust/);
    const task = await methods.createTaskWorkspace(root, settings(worktree));
    const fromWorktree = await methods.taskWorkspaces(worktree);
    assert.equal(fromWorktree.tasks[0].id, task.id);
    assert.equal(fromWorktree.tasks[0].containers[0].id, mock.id);
    const volume = fromWorktree.tasks[0].volumes[0].name;
    assert.ok(mock.volumes.has(volume));
    await methods.updateTaskWorkspace(worktree, { id: task.id, notes: 'Updated' });
    assert.equal((await methods.taskWorkspaces(root)).tasks[0].notes, 'Updated');

    await fs.writeFile(path.join(worktree, 'ignored.txt'), 'do not delete');
    await assert.rejects(methods.removeTaskWorkspace(root, { id: task.id, confirm: true }), /ignored files/);
    assert.equal(mock.containers.size, 1);
    await fs.unlink(path.join(worktree, 'ignored.txt'));
    await fs.writeFile(path.join(worktree, 'source.txt'), 'changed');
    await assert.rejects(methods.removeTaskWorkspace(root, { id: task.id, confirm: true }), /changes/);
    await fs.writeFile(path.join(worktree, 'source.txt'), 'original');

    await methods.taskWorkspaceContainer(root, { id: task.id, container: mock.id, action: 'stop' });
    await fs.mkdir(path.join(worktree, 'node_modules'));
    await fs.writeFile(path.join(worktree, 'node_modules', 'host-file'), 'do not hide');
    await assert.rejects(methods.taskWorkspaceContainer(root, { id: task.id, container: mock.id, action: 'start' }), /hide files/);
    await assert.rejects(methods.removeTaskWorkspace(root, { id: task.id, confirm: true }), /ignored files/);
    await fs.unlink(path.join(worktree, 'node_modules', 'host-file'));
    await methods.taskWorkspaceContainer(root, { id: task.id, container: mock.id, action: 'start' });

    mock.containers.get(mock.id).labels['com.gitstuff.task'] = 'another-task';
    await assert.rejects(methods.taskWorkspaceContainer(root, { id: task.id, container: mock.id, action: 'stop' }), /not owned/);
    mock.containers.get(mock.id).labels['com.gitstuff.task'] = task.id;
    await methods.removeTaskWorkspace(root, { id: task.id, confirm: true });
    assert.equal(mock.containers.size, 0);
    assert.ok(mock.volumes.has(volume));
    assert.equal((await methods.taskWorkspaces(root)).tasks[0].state, 'removed');
    assert.equal((await git(root, ['branch', '--list', 'feature/search'])).stdout.trim(), 'feature/search');
    mock.volumes.get(volume)['com.gitstuff.task'] = 'another-task';
    await assert.rejects(methods.deleteTaskWorkspaceVolumes(root, { id: task.id, confirm: true }), /not owned/);
    assert.ok(mock.volumes.has(volume));
    mock.volumes.get(volume)['com.gitstuff.task'] = task.id;
    await methods.deleteTaskWorkspaceVolumes(root, { id: task.id, confirm: true });
    assert.equal(mock.volumes.size, 0);
    assert.deepEqual((await methods.taskWorkspaces(root)).tasks, []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('rejects dependency mounts that would hide tracked files before creating a worktree', async () => {
  const { dir, root, worktree } = await fixture();
  const methods = createTaskWorkspaceMethods(fakeDocker());
  try {
    await assert.rejects(methods.createTaskWorkspace(root, { ...settings(worktree), dependencies: ['source.txt'] }), /hide tracked files/);
    await assert.rejects(fs.access(worktree), { code: 'ENOENT' });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('retains the worktree and record if container provisioning fails', async () => {
  const { dir, root, worktree } = await fixture();
  const mock = fakeDocker();
  mock.docker.startTaskInternal = async () => { throw new Error('Docker unavailable'); };
  const methods = createTaskWorkspaceMethods(mock);
  try {
    await assert.rejects(methods.createTaskWorkspace(root, settings(worktree)), /retained for recovery/);
    assert.equal(await fs.readFile(path.join(worktree, 'source.txt'), 'utf8'), 'original');
    const { tasks } = await methods.taskWorkspaces(root);
    assert.equal(tasks.length, 1);
    assert.match(tasks[0].error, /Docker unavailable/);
    assert.equal(mock.volumes.size, 1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('runs a live task container with persistent isolated dependencies', { skip: process.env.GITSTUFF_DOCKER_INTEGRATION !== '1' }, async (t) => {
  const { dir, root, worktree } = await fixture();
  const docker = createDockerMethods();
  const methods = createTaskWorkspaceMethods({ docker });
  let task;
  let job;
  let imageRemoved = false;
  let fixtureContainer = null;
  t.after(async () => {
    try {
      if (fixtureContainer) await executeDocker('docker', ['rm', fixtureContainer], { cwd: root });
      const { tasks } = await methods.taskWorkspaces(root);
      for (const record of tasks) {
        if (record.job && !record.job.finished) throw new Error('Task build is still running');
        if (record.state !== 'removed') {
          if (await fs.stat(path.join(worktree, 'source.txt')).then(() => true, (err) => {
            if (err.code === 'ENOENT') return false;
            throw err;
          })) await fs.writeFile(path.join(worktree, 'source.txt'), 'original');
          await methods.removeTaskWorkspace(root, { id: record.id, confirm: true });
        }
        await methods.deleteTaskWorkspaceVolumes(root, { id: record.id, confirm: true });
      }
      if (job?.imageTag && !imageRemoved) await docker.dockerRemoveImage(root, { tag: job.imageTag });
      await fs.rm(dir, { recursive: true, force: true });
    } catch (err) {
      throw new Error(`Could not clean test resources in ${dir}: ${err.message}`);
    }
  });
  fixtureContainer = (await executeDocker('docker', ['create', '--pull=never', 'node:22-alpine'], { cwd: root })).trim();
  await executeDocker('docker', ['cp', `${fixtureContainer}:/bin/busybox`, path.join(root, 'busybox')], { cwd: root });
  await executeDocker('docker', ['cp', `${fixtureContainer}:/lib/ld-musl-x86_64.so.1`, path.join(root, 'ld-musl-x86_64.so.1')], { cwd: root });
  await executeDocker('docker', ['rm', fixtureContainer], { cwd: root });
  fixtureContainer = null;
  await git(root, ['add', 'busybox', 'ld-musl-x86_64.so.1']);
  await git(root, ['commit', '-qm', 'add offline runtime']);
  const template = 'FROM scratch\nCOPY --chmod=755 busybox /bin/sh\nCOPY --chmod=755 busybox /bin/cat\nCOPY --chmod=755 busybox /bin/mkdir\nCOPY --chmod=755 busybox /bin/sleep\nCOPY --chmod=755 ld-musl-x86_64.so.1 /lib/ld-musl-x86_64.so.1\n';
  task = await methods.createTaskWorkspace(root, { ...settings(worktree), template, ports: [], setup: 'mkdir -p node_modules; test -f node_modules/marker || printf persistent > node_modules/marker',
    command: 'while :; do sleep 1; done' });
  for (let i = 0; i < 300; i++) {
    job = await docker.dockerJob(root, { id: task.jobId });
    if (job.finished) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(job?.phase, 'complete', job?.error || 'Docker build timed out');
  await new Promise((resolve) => setTimeout(resolve, 500));
  const state = JSON.parse((await executeDocker('docker', ['inspect', '--format', '{{json .State}}', job.container], { cwd: root })).trim());
  if (!state.Running) {
    const logs = await executeDocker('docker', ['logs', job.container], { cwd: root });
    assert.fail(`Task container exited (${state.ExitCode}): ${logs}`);
  }
  await fs.writeFile(path.join(worktree, 'source.txt'), 'live edit');
  assert.equal(await executeDocker('docker', ['exec', job.container, 'cat', '/workspace/source.txt'], { cwd: root }), 'live edit');
  for (let i = 0; i < 40; i++) {
    const marker = await executeDocker('docker', ['exec', job.container, 'sh', '-c', 'test -f /workspace/node_modules/marker'], { cwd: root, allowExit: true });
    if (marker.code === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(await executeDocker('docker', ['exec', job.container, 'cat', '/workspace/node_modules/marker'], { cwd: root }), 'persistent');
  await assert.rejects(fs.access(path.join(worktree, 'node_modules', 'marker')));
  await methods.taskWorkspaceContainer(root, { id: task.id, container: job.container, action: 'stop' });
  await methods.taskWorkspaceContainer(root, { id: task.id, container: job.container, action: 'start' });
  assert.equal(await executeDocker('docker', ['exec', job.container, 'cat', '/workspace/node_modules/marker'], { cwd: root }), 'persistent');
  await fs.writeFile(path.join(worktree, 'source.txt'), 'original');
  await methods.removeTaskWorkspace(root, { id: task.id, confirm: true });
  assert.equal((await methods.taskWorkspaces(root)).tasks[0].state, 'removed');
  await methods.deleteTaskWorkspaceVolumes(root, { id: task.id, confirm: true });
  await docker.dockerRemoveImage(root, { tag: job.imageTag });
  imageRemoved = true;
});
