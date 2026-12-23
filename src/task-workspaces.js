import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';
import { parseWorktrees } from './parsers.js';
import { dockerMethods, executeDocker, parsePorts, rootAndLabel } from './docker-runner.js';

const REPO_LABEL = 'com.gitstuff.repository';
const MANAGED = 'com.gitstuff.managed';
const TASK_LABEL = 'com.gitstuff.task';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function text(value, label, max, required = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || (required && !value.trim())) {
    throw new Error(`${label} must ${required ? 'not be empty and ' : ''}be at most ${max} characters`);
  }
  return value;
}

function dockerfile(value) {
  const template = text(value, 'Dockerfile', 128 * 1024, true);
  if (Buffer.byteLength(template, 'utf8') > 128 * 1024) throw new Error('Dockerfile must be at most 128 KiB');
  return template;
}

export function dependencyPaths(value) {
  if (!Array.isArray(value) || value.length > 20) throw new Error('Provide at most 20 dependency paths');
  const paths = value.map((entry) => {
    if (typeof entry !== 'string' || !entry || !/^[A-Za-z0-9._/-]+$/.test(entry)
      || entry.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('Dependency paths must be relative paths inside the worktree without . or .. segments');
    }
    return entry;
  });
  for (let i = 0; i < paths.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = paths[i].toLowerCase();
      const b = paths[j].toLowerCase();
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) throw new Error('Dependency paths must not overlap');
    }
  }
  return paths;
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

async function repository(cwd) {
  const trees = parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain']));
  if (!trees.length || trees[0].bare) throw new Error('Task workspaces require a non-bare main worktree');
  const root = await fs.realpath(trees[0].path);
  const common = path.resolve(cwd, await gitOut(cwd, ['rev-parse', '--git-common-dir']));
  return { root, dir: path.join(common, 'gitstuff-task-workspaces'), trees };
}

async function readRecord(dir, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Invalid task workspace ID');
  const record = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8'));
  if (record.id !== id || !['creating', 'active', 'removed'].includes(record.state)
    || typeof record.path !== 'string' || !path.isAbsolute(record.path) || /[,\0\r\n]/.test(record.path)
    || !Array.isArray(record.volumes) || record.volumes.some((volume, i) => volume?.name !== `gitstuff-task-${id}-${i}`)) {
    throw new Error('Invalid task workspace record');
  }
  dependencyPaths(record.volumes.map((volume) => volume.path));
  text(record.name, 'Name', 120, true);
  text(record.notes, 'Notes', 10000);
  dockerfile(record.template);
  text(record.setup, 'Setup command', 10000);
  text(record.command, 'Development command', 10000, true);
  parsePorts(record.ports);
  return record;
}

async function saveRecord(dir, record, create = false) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.json`);
  if (create) {
    await fs.writeFile(file, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
    return;
  }
  const temporary = path.join(dir, `${record.id}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function assertWorktree(repo, record) {
  const entry = repo.trees.find((tree) => samePath(tree.path, record.path));
  if (!entry || entry.prunable || samePath(record.path, repo.root)) throw new Error('The task worktree is missing or is no longer registered at its original path');
  const stat = await fs.lstat(record.path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await fs.realpath(record.path), record.path)) {
    throw new Error('The task worktree path has changed; inspect it manually');
  }
  return entry;
}

async function assertDependencyTargets(record) {
  for (const volume of record.volumes) {
    let target = record.path;
    for (const segment of volume.path.split('/')) {
      target = path.join(target, segment);
      if (!(await exists(target))) break;
      const stat = await fs.lstat(target);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Dependency path ${volume.path} contains a symlink or non-directory`);
      if (target === path.join(record.path, ...volume.path.split('/')) && (await fs.readdir(target)).length) {
        throw new Error(`Dependency mount ${volume.path} would hide files in the worktree`);
      }
    }
  }
}

async function assertCleanWorktree(record) {
  const status = await git(record.path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching']);
  const ignoredMounts = new Set(record.volumes.map((volume) => volume.path));
  for (const entry of status.stdout.split('\0').filter(Boolean)) {
    if (entry.startsWith('!! ')) {
      const name = entry.slice(3).replace(/\/$/, '');
      if (ignoredMounts.has(name)) {
        const target = path.join(record.path, ...name.split('/'));
        const stat = await fs.lstat(target);
        if (stat.isDirectory() && !stat.isSymbolicLink() && !(await fs.readdir(target)).length) continue;
      }
    }
    throw new Error('The task worktree contains changes, untracked or ignored files; move or clean them manually before removal');
  }
}

export function createTaskWorkspaceMethods({ docker = dockerMethods, run = executeDocker } = {}) {
  const locked = new Set();
  async function exclusive(id, fn) {
    if (locked.has(id)) throw new Error('Another operation is already running for this task workspace');
    locked.add(id);
    try { return await fn(); } finally { locked.delete(id); }
  }

  async function inspectVolume(repo, record, volume) {
    const { label } = await rootAndLabel(repo.root);
    const names = await run('docker', ['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${volume.name}`], { cwd: repo.root });
    if (!names.split(/\r?\n/).includes(volume.name)) return false;
    const output = await run('docker', ['volume', 'inspect', '--format', '{{json .Labels}}', volume.name], { cwd: repo.root });
    let labels;
    try { labels = JSON.parse(output.trim()); } catch { throw new Error('Docker returned invalid volume labels'); }
    if (labels?.[REPO_LABEL] !== label || labels?.[MANAGED] !== 'true' || labels?.[TASK_LABEL] !== record.id) {
      throw new Error(`Volume ${volume.name} is not owned by this task workspace`);
    }
    return true;
  }

  async function ensureVolumes(repo, record) {
    const { label } = await rootAndLabel(repo.root);
    for (const volume of record.volumes) {
      if (!(await inspectVolume(repo, record, volume))) {
        await run('docker', ['volume', 'create', '--label', `${REPO_LABEL}=${label}`, '--label', `${MANAGED}=true`,
          '--label', `${TASK_LABEL}=${record.id}`, volume.name], { cwd: repo.root });
        if (!(await inspectVolume(repo, record, volume))) throw new Error(`Docker did not create volume ${volume.name}`);
      }
    }
  }

  async function containers(repo, record) {
    const all = await docker.dockerContainers(repo.root);
    if (all.some((container) => container.detailsError)) throw new Error('Could not verify container ownership; inspect Docker container details');
    const owned = all.filter((container) => container.taskId === record.id);
    return owned;
  }

  async function assertContainer(repo, record, id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{12,64}$/.test(id)) throw new Error('Invalid container ID');
    const output = await run('docker', ['inspect', '--format', '{{json .Config.Labels}}', id], { cwd: repo.root });
    let labels;
    try { labels = JSON.parse(output.trim()); } catch { throw new Error('Docker returned invalid container labels'); }
    const { label } = await rootAndLabel(repo.root);
    if (labels?.[REPO_LABEL] !== label || labels?.[MANAGED] !== 'true' || labels?.[TASK_LABEL] !== record.id) {
      throw new Error('This container is not owned by this task workspace');
    }
  }

  async function provision(repo, record) {
    await assertWorktree(repo, record);
    await assertDependencyTargets(record);
    const existing = await containers(repo, record);
    if (existing.length) throw new Error('This task already has a container; start or remove it first');
    if (record.jobId) {
      const previous = await docker.dockerJob(repo.root, { id: record.jobId }).catch((err) => {
        if (!err.message.includes('server may have restarted')) throw err;
        return null;
      });
      if (previous && !previous.finished) throw new Error('A build is already running for this task');
    }
    const revision = await gitOut(record.path, ['rev-parse', '--verify', 'HEAD^{commit}']);
    for (const volume of record.volumes) {
      const tracked = await gitOut(repo.root, ['ls-tree', '-r', '--name-only', '-z', revision, '--', volume.path]);
      if (tracked) throw new Error(`Dependency mount ${volume.path} would hide tracked files`);
    }
    await ensureVolumes(repo, record);
    record.jobId = randomUUID();
    record.state = 'active';
    record.error = null;
    await saveRecord(repo.dir, record);
    const job = await docker.startTaskInternal(repo.root, {
      rev: revision, template: record.template, ports: record.ports,
    }, { id: record.id, jobId: record.jobId, path: record.path, volumes: record.volumes, setup: record.setup, command: record.command });
    return job;
  }

  return {
    async taskWorkspaces(cwd) {
      const repo = await repository(cwd);
      let names;
      try { names = await fs.readdir(repo.dir); } catch (err) { if (err.code === 'ENOENT') return { tasks: [], dockerError: null }; throw err; }
      const records = await Promise.all(names.filter((name) => ID.test(name.replace(/\.json$/, '')) && name.endsWith('.json'))
        .map((name) => readRecord(repo.dir, name.slice(0, -5))));
      let all = [];
      let dockerError = null;
      if (records.some((record) => record.state !== 'removed')) {
        try {
          all = await docker.dockerContainers(repo.root);
          if (all.some((container) => container.detailsError)) dockerError = 'Some Docker container details are unavailable; task status may be incomplete';
        } catch (err) { dockerError = err.message; }
      }
      const tasks = await Promise.all(records.map(async (record) => {
        let job = null;
        let jobError = null;
        if (record.jobId) {
          try { job = await docker.dockerJob(repo.root, { id: record.jobId }); }
          catch (err) { jobError = err.message; }
        }
        return { ...record, containers: all.filter((container) => container.taskId === record.id), job, jobError };
      }));
      return { tasks: tasks.sort((a, b) => b.created.localeCompare(a.created)), dockerError };
    },

    async createTaskWorkspace(cwd, p) {
      if (p.trusted !== true) throw new Error('Confirm that you trust this code and its writable worktree access');
      const repo = await repository(cwd);
      const name = text(p.name, 'Name', 120, true).trim();
      const notes = text(p.notes || '', 'Notes', 10000);
      const branch = safeRef(p.branch, 'branch name');
      await git(repo.root, ['check-ref-format', '--branch', branch]);
      const ref = safeRef(p.ref || 'HEAD', 'base revision');
      const revision = await gitOut(repo.root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
      const template = dockerfile(p.template);
      const setup = text(p.setup || '', 'Setup command', 10000);
      const command = text(p.command, 'Development command', 10000, true);
      const ports = parsePorts(p.ports);
      const paths = dependencyPaths(p.dependencies);
      if (typeof p.path !== 'string' || !p.path.trim() || /[,\0\r\n]/.test(p.path)) throw new Error('Enter a folder path without commas or line breaks');
      const target = path.resolve(cwd, p.path);
      const parent = await fs.realpath(path.dirname(target));
      const folder = path.join(parent, path.basename(target));
      if (/[,\0\r\n]/.test(folder)) throw new Error('The task workspace folder path cannot contain commas or line breaks');
      if (await exists(folder)) throw new Error('The task workspace folder already exists');
      for (const dependency of paths) {
        if (await gitOut(repo.root, ['ls-tree', '-r', '--name-only', '-z', revision, '--', dependency])) throw new Error(`Dependency mount ${dependency} would hide tracked files`);
      }
      const id = randomUUID();
      const record = {
        id, name, notes, branch, path: folder, created: new Date().toISOString(), state: 'creating',
        template, setup, command, ports, jobId: null, error: null,
        volumes: paths.map((dependency, index) => ({ path: dependency, name: `gitstuff-task-${id}-${index}` })),
      };
      return exclusive(id, async () => {
        await saveRecord(repo.dir, record, true);
        try {
          await git(repo.root, ['worktree', 'add', '-b', branch, folder, revision], { timeout: 10 * 60 * 1000 });
          record.state = 'active';
          await saveRecord(repo.dir, record);
          const refreshed = await repository(repo.root);
          const job = await provision(refreshed, record);
          return { id, path: folder, jobId: job.id };
        } catch (err) {
          record.error = err.message;
          await saveRecord(repo.dir, record);
          throw new Error(`Task setup failed: ${err.message}. The task record and any created worktree or volumes were retained for recovery.`);
        }
      });
    },

    async retryTaskWorkspace(cwd, p) {
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        if (record.state === 'removed') throw new Error('This task workspace was removed');
        try { return await provision(repo, record); }
        catch (err) { record.error = err.message; await saveRecord(repo.dir, record); throw err; }
      });
    },

    async updateTaskWorkspace(cwd, p) {
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        record.notes = text(p.notes, 'Notes', 10000);
        await saveRecord(repo.dir, record);
        return { id: record.id };
      });
    },

    async configureTaskWorkspace(cwd, p) {
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        if (record.state === 'removed') throw new Error('This task workspace was removed');
        if ((await containers(repo, record)).length) throw new Error('Remove the task container before changing its configuration');
        if (record.jobId) {
          const job = await docker.dockerJob(repo.root, { id: record.jobId }).catch((err) => {
            if (!err.message.includes('server may have restarted')) throw err;
            return null;
          });
          if (job && !job.finished) throw new Error('Wait for the task build to finish before changing its configuration');
        }
        record.template = dockerfile(p.template);
        record.setup = text(p.setup || '', 'Setup command', 10000);
        record.command = text(p.command, 'Development command', 10000, true);
        record.ports = parsePorts(p.ports);
        record.error = null;
        await saveRecord(repo.dir, record);
        return { id: record.id };
      });
    },

    async taskWorkspaceContainer(cwd, p) {
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        if (record.state === 'removed') throw new Error('This task workspace was removed');
        if (!['start', 'stop', 'logs', 'remove'].includes(p.action)) throw new Error('Invalid task container action');
        await assertContainer(repo, record, p.container);
        if (p.action === 'logs') return { output: await run('docker', ['logs', '--tail', '200', p.container], { cwd: repo.root }) };
        if (p.action === 'start') { await assertWorktree(repo, record); await assertDependencyTargets(record); }
        if (p.action === 'remove' && p.confirm !== true) throw new Error('Confirm container removal');
        const args = p.action === 'stop' ? ['stop', '--time', '10', p.container] : [p.action === 'remove' ? 'rm' : 'start', p.container];
        await run('docker', args, { cwd: repo.root });
        return { id: p.container };
      });
    },

    async removeTaskWorkspace(cwd, p) {
      if (p.confirm !== true) throw new Error('Confirm task workspace removal');
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        if (record.state === 'removed') throw new Error('This task workspace was already removed');
        if (record.jobId) {
          const job = await docker.dockerJob(repo.root, { id: record.jobId }).catch((err) => {
            if (!err.message.includes('server may have restarted')) throw err;
            return null;
          });
          if (job && !job.finished) throw new Error('Wait for the task build to finish before removal');
        }
        const entry = repo.trees.find((tree) => samePath(tree.path, record.path));
        if (entry) {
          await assertWorktree(repo, record);
          const current = await fs.realpath(cwd);
          const relative = path.relative(record.path, current);
          if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('Open another repository or worktree before removing this task');
          await assertCleanWorktree(record);
        } else if (await exists(record.path)) {
          throw new Error('The task folder exists but is not registered as a worktree; inspect it manually');
        }
        for (const container of await containers(repo, record)) {
          await assertContainer(repo, record, container.id);
          if (container.state === 'running' || container.state === 'paused' || container.state === 'restarting') {
            await run('docker', ['stop', '--time', '10', container.id], { cwd: repo.root });
          }
          await run('docker', ['rm', container.id], { cwd: repo.root });
        }
        if (entry) {
          await assertCleanWorktree(record);
          await git(repo.root, ['worktree', 'remove', record.path], { timeout: 10 * 60 * 1000 });
        }
        record.state = 'removed';
        record.jobId = null;
        record.error = null;
        await saveRecord(repo.dir, record);
        return { id: record.id, volumes: record.volumes };
      });
    },

    async deleteTaskWorkspaceVolumes(cwd, p) {
      if (p.confirm !== true) throw new Error('Confirm permanent dependency volume deletion');
      const repo = await repository(cwd);
      return exclusive(p.id, async () => {
        const record = await readRecord(repo.dir, p.id);
        if (record.state !== 'removed') throw new Error('Remove the task workspace before deleting its dependency volumes');
        for (const volume of record.volumes) {
          if (await inspectVolume(repo, record, volume)) await run('docker', ['volume', 'rm', volume.name], { cwd: repo.root });
        }
        await fs.unlink(path.join(repo.dir, `${record.id}.json`));
        return { id: record.id };
      });
    },
  };
}

export const taskWorkspaceMethods = createTaskWorkspaceMethods();
