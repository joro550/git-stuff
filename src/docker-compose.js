import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';
import { parseLsTree } from './parsers.js';
import { repositoryPath } from './revision-reader.js';
import { executeDocker, rootAndLabel, runtimeOptions, secretRedactor, tailLog } from './docker-runner.js';

const BASE = path.join(os.tmpdir(), 'gitstuff-compose');
const MAX_BYTES = 512 * 1024 * 1024;
const LABEL = 'com.gitstuff.repository';
const MANAGED = 'com.gitstuff.managed';

function dockerEnvironment() {
  const allowed = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP',
    'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH',
    'XDG_RUNTIME_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  return { ...Object.fromEntries(allowed.filter((key) => process.env[key] != null).map((key) => [key, process.env[key]])), COMPOSE_DISABLE_ENV_FILE: '1' };
}

function projectPath(project) {
  if (typeof project !== 'string' || !/^gitstuff-[a-f0-9]{24}-[a-f0-9]{32}$/.test(project)) throw new Error('Invalid Compose project');
  return path.join(BASE, project);
}

async function marker(project, label) {
  const dir = projectPath(project);
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Compose project directory is not a regular directory');
  const file = path.join(dir, 'session.json');
  const fileStat = await fs.lstat(file);
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > 4096) throw new Error('Invalid Compose project metadata');
  let data;
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new Error('Invalid Compose project metadata'); }
  if (data.project !== project || data.label !== label) throw new Error('This Compose project does not belong to this repository');
  return { dir, data };
}

function safeTree(entries) {
  let bytes = 0;
  for (const entry of entries) {
    const name = entry.name;
    if (name.includes('\\') || name.includes(':') || name.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
      || path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) throw new Error('Revision contains a path that cannot be safely extracted for Compose');
    if (entry.mode === '120000') throw new Error(`Compose snapshots cannot safely extract symbolic links: ${name}`);
    bytes += entry.size || 0;
  }
  if (entries.length > 30000 || bytes > MAX_BYTES) throw new Error('Revision exceeds the Compose context limit of 30,000 files or 512 MiB');
}

export function createComposeMethods(run = executeDocker) {
  const jobs = new Map();
  const append = (job, text) => { job.output = tailLog(job.output + text); };
  const publicJob = (job) => {
    const { root: _root, ...result } = job;
    return result;
  };

  async function work(job, root, label, imageRepo, revision, config, template, primary, variables) {
    const dir = projectPath(job.project);
    const source = path.join(dir, 'source');
    const env = dockerEnvironment();
    const envFile = path.join(dir, 'runtime.env');
    const redactor = secretRedactor(variables);
    try {
      await fs.mkdir(BASE, { recursive: true, mode: 0o700 });
      await fs.mkdir(dir, { mode: 0o700 });
      await fs.mkdir(source, { mode: 0o700 });
      await fs.writeFile(path.join(dir, 'session.json'), JSON.stringify({ project: job.project, label, revision }), { flag: 'wx', mode: 0o600 });
      const listing = await git(root, ['ls-tree', '-r', '-z', '-l', '--full-tree', revision], { maxBuffer: 16 * 1024 * 1024 });
      const entries = parseLsTree(listing.stdout);
      safeTree(entries);
      if (entries.some((entry) => entry.type === 'commit')) append(job, 'Submodule contents are not included.\n');
      const archive = path.join(dir, 'source.tar');
      await git(root, ['archive', '--format=tar', `--output=${archive}`, revision], { timeout: 10 * 60 * 1000, env: { GIT_NO_LAZY_FETCH: '1' } });
      await run('tar', ['-xf', archive, '-C', source], { cwd: dir, timeout: 10 * 60 * 1000 });
      await fs.unlink(archive);
      let configFile;
      if (config.kind === 'file') {
        const name = repositoryPath(config.path);
        configFile = path.resolve(source, name);
        if (!entries.some((entry) => entry.name === name && entry.type === 'blob')) throw new Error('The Compose file is not present in the selected commit');
      } else {
        configFile = path.join(source, `.gitstuff-compose-${randomUUID()}.yaml`);
        await fs.writeFile(configFile, config.text, { flag: 'wx', mode: 0o600 });
      }
      if (variables.length) await fs.writeFile(envFile, `${variables.map(({ name, value }) => `${name}='${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join('\n')}\n`, { flag: 'wx', mode: 0o600 });
      const args = ['compose', '--project-name', job.project, '--project-directory', source];
      if (variables.length) args.push('--env-file', envFile);
      args.push('-f', configFile);
      job.phase = 'preparing';
      append(job, 'Reading Compose services…\n');
      const serviceOutput = await run('docker', [...args, 'config', '--format', 'json'], { cwd: source, env, timeout: 120000 });
      let configData;
      try { configData = JSON.parse(serviceOutput); } catch { throw new Error('Compose returned invalid configuration JSON'); }
      const services = Object.keys(configData.services || {});
      if (!services.length || services.length > 32 || services.some((value) => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value))) throw new Error('Compose must contain 1–32 valid service names');
      if (primary && !services.includes(primary)) throw new Error(`Compose service "${primary}" was not found`);
      const override = { services: {} };
      for (const service of services) {
        override.services[service] = { labels: { [LABEL]: label, [MANAGED]: 'true', 'com.gitstuff.revision': revision, 'com.gitstuff.compose': job.project } };
        if (configData.services[service].build || service === primary) {
          override.services[service].image = `${imageRepo}:${randomUUID()}`;
          override.services[service].build = { labels: { [LABEL]: label, [MANAGED]: 'true' } };
        }
      }
      if (primary) {
        const templateName = `.gitstuff-dockerfile-${randomUUID()}`;
        await fs.writeFile(path.join(source, templateName), template, { flag: 'wx', mode: 0o600 });
        Object.assign(override.services[primary].build, { context: source, dockerfile: templateName });
      }
      const overrideFile = path.join(dir, 'override.json');
      await fs.writeFile(overrideFile, JSON.stringify(override), { flag: 'wx', mode: 0o600 });
      job.phase = 'building';
      append(job, 'Building and starting Compose services…\n');
      await run('docker', [...args, '-f', overrideFile, 'up', '--detach', '--build'], {
        cwd: source, env, timeout: 30 * 60 * 1000, onOutput: (text) => append(job, redactor.push(text)),
      });
      append(job, redactor.flush());
      job.phase = 'complete';
      append(job, `\nStarted Compose project ${job.project}.\n`);
    } catch (err) {
      job.phase = 'failed';
      append(job, redactor.flush());
      job.error = redactor.redact(err.message);
    } finally {
      try { await fs.rm(envFile, { force: true }); }
      catch (err) { job.warning = `Could not remove temporary environment file ${envFile}: ${err.message}`; }
      job.finished = Date.now();
    }
  }

  async function projectContainers(root, label, project) {
    await marker(project, label);
    const output = await run('docker', ['ps', '-a', '--quiet', '--no-trunc', '--filter', `label=com.docker.compose.project=${project}`, '--filter', `label=${LABEL}=${label}`, '--filter', `label=${MANAGED}=true`], { cwd: root });
    const ids = output.split(/\r?\n/).filter(Boolean);
    if (ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Docker returned an invalid container ID');
    return ids;
  }

  return {
    async dockerComposeStart(cwd, p) {
      const { root, label, imageRepo } = await rootAndLabel(cwd);
      const options = runtimeOptions(p);
      if (!p.config || !['file', 'editor'].includes(p.config.kind)) throw new Error('Select a Compose configuration source');
      if (p.config.kind === 'file') repositoryPath(p.config.path);
      if (p.config.kind === 'editor' && (typeof p.config.text !== 'string' || !p.config.text.trim() || Buffer.byteLength(p.config.text) > 128 * 1024)) throw new Error('Enter a Compose configuration of at most 128 KiB');
      const primary = typeof p.primary === 'string' ? p.primary.trim() : '';
      if (primary && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(primary)) throw new Error('Invalid primary service name');
      if (primary && (typeof p.template !== 'string' || !p.template.trim() || Buffer.byteLength(p.template) > 128 * 1024)) throw new Error('Enter a Dockerfile template for the primary service');
      const revision = await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${safeRef(p.rev, 'revision')}^{commit}`]);
      if ([...jobs.values()].some((job) => job.root === root && !job.finished)) throw new Error('A Compose build is already running for this repository');
      if ([...jobs.values()].filter((job) => !job.finished).length >= 4) throw new Error('Too many Compose builds are running');
      const id = randomUUID();
      const project = `${imageRepo}-${id.replace(/-/g, '')}`;
      const job = { id, root, project, revision, started: Date.now(), phase: 'preparing', output: '', error: null, warning: null, finished: null };
      for (const [key, item] of jobs) if (item.finished && Date.now() - item.finished > 60 * 60 * 1000) jobs.delete(key);
      while (jobs.size >= 20) {
        const old = [...jobs.entries()].find(([, item]) => item.finished);
        if (!old) break;
        jobs.delete(old[0]);
      }
      jobs.set(id, job);
      void work(job, root, label, imageRepo, revision, p.config, p.template, primary, options.vars);
      return { id, revision, project };
    },
    async dockerComposeJob(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const job = jobs.get(p.id);
      if (!job || job.root !== root) throw new Error('Compose build is unavailable; the server may have restarted');
      return publicJob(job);
    },
    async dockerComposeLatest(cwd) {
      const { root } = await rootAndLabel(cwd);
      const job = [...jobs.values()].reverse().find((item) => item.root === root);
      return job ? publicJob(job) : null;
    },
    async dockerComposeProjects(cwd) {
      const { root, label, imageRepo } = await rootAndLabel(cwd);
      let dirs;
      try { dirs = await fs.readdir(BASE, { withFileTypes: true }); }
      catch (err) { if (err.code === 'ENOENT') return []; throw err; }
      const results = [];
      for (const entry of dirs) {
        if (!entry.isDirectory() || !entry.name.startsWith(`${imageRepo}-`) || !/^gitstuff-[a-f0-9]{24}-[a-f0-9]{32}$/.test(entry.name)) continue;
        const { data } = await marker(entry.name, label);
        const containers = await projectContainers(root, label, entry.name);
        results.push({ project: entry.name, revision: data.revision, containers: containers.length });
      }
      return results;
    },
    async dockerComposeStop(cwd, p) {
      const { root, label } = await rootAndLabel(cwd);
      const ids = await projectContainers(root, label, p.project);
      for (const id of ids) await run('docker', ['stop', '--time', '10', id], { cwd: root });
      return { project: p.project };
    },
    async dockerComposeRemove(cwd, p) {
      const { root, label } = await rootAndLabel(cwd);
      if ([...jobs.values()].some((job) => job.project === p.project && !job.finished)) throw new Error('Wait for the Compose build to finish before removing it');
      const { dir } = await marker(p.project, label);
      const ids = await projectContainers(root, label, p.project);
      for (const id of ids) await run('docker', ['rm', id], { cwd: root });
      const output = await run('docker', ['network', 'ls', '--quiet', '--no-trunc', '--filter', `label=com.docker.compose.project=${p.project}`], { cwd: root });
      const networks = output.split(/\r?\n/).filter(Boolean);
      for (const id of networks) {
        if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error('Docker returned an invalid network ID');
        const project = (await run('docker', ['network', 'inspect', '--format', '{{index .Labels "com.docker.compose.project"}}', id], { cwd: root })).trim();
        if (project !== p.project) throw new Error('Docker returned an unrelated network');
        await run('docker', ['network', 'rm', id], { cwd: root });
      }
      await fs.rm(dir, { recursive: true, force: true });
      return { project: p.project, volumesPreserved: true };
    },
  };
}

export const dockerComposeMethods = createComposeMethods();
