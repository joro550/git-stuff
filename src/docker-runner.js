import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { git, gitOut, safeRef } from './git.js';
import { parseLsTree } from './parsers.js';

const MAX_LOG = 1024 * 1024;
const MAX_CONTEXT = 512 * 1024 * 1024;
const MAX_FILES = 30000;
const LABEL = 'com.gitstuff.repository';
const MANAGED = 'com.gitstuff.managed';

export function tailLog(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= MAX_LOG) return text;
  let start = bytes.length - MAX_LOG;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  const text = (value, offset, length) => header.write(value, offset, length, 'ascii');
  const octal = (value, offset, length) => text(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length);
  text(name, 0, 100);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.fill(32, 148, 156);
  text('0', 156, 1);
  text('ustar\0', 257, 6);
  text('00', 263, 2);
  const sum = header.reduce((total, byte) => total + byte, 0);
  text(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function contextStream(template, archive, name) {
  const data = Buffer.from(template, 'utf8');
  return Readable.from((async function* () {
    yield tarHeader(name, data.length);
    yield data;
    const padding = (512 - data.length % 512) % 512;
    if (padding) yield Buffer.alloc(padding);
    yield* createReadStream(archive);
  })());
}

export function executeDocker(command, args, { cwd, env, input, onOutput = null, timeout = 120000, allowExit = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    let tooLarge = false;
    let outputBytes = 0;
    let inputError = null;
    const collect = (chunk) => {
      const text = chunk.toString('utf8');
      outputBytes += chunk.length;
      output = tailLog(output + text);
      if (!onOutput && outputBytes > MAX_LOG) { tooLarge = true; child.kill(); }
      onOutput?.(text);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    if (input) {
      input.on('error', (err) => { inputError = err; child.kill(); });
      child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') inputError = err; });
      input.pipe(child.stdin);
    }
    const timer = setTimeout(() => { timedOut = true; child.kill(); input?.destroy(); }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      input?.destroy();
      reject(err.code === 'ENOENT' ? new Error(`${command} executable not found on PATH`) : err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      input?.destroy();
      if (timedOut) return reject(new Error(`${command} timed out; Docker may still be processing the request`));
      if (inputError) return reject(inputError);
      if (tooLarge) return reject(new Error(`${command} output exceeded 1 MiB`));
      if (signal || code === null || (code !== 0 && !allowExit)) return reject(new Error(`${command} failed (${signal || `exit ${code}`}): ${output.trim().slice(-4000)}`));
      resolve(allowExit ? { code, output } : output);
    });
  });
}

export function parsePorts(value) {
  if (!Array.isArray(value) || value.length > 20) throw new Error('Provide at most 20 port mappings');
  const seen = new Set();
  return value.map((mapping) => {
    if (!mapping || !Number.isInteger(mapping.host) || !Number.isInteger(mapping.container)
      || mapping.host < 0 || mapping.host > 65535 || mapping.container < 1 || mapping.container > 65535) {
      throw new Error('Container ports must be 1–65535 and host ports must be 0–65535');
    }
    if (mapping.host && seen.has(mapping.host)) throw new Error('Host ports must be unique');
    if (mapping.host) seen.add(mapping.host);
    return mapping;
  });
}

export function runtimeOptions(p) {
  const vars = p.environment ?? [];
  if (!Array.isArray(vars) || vars.length > 100) throw new Error('Provide at most 100 environment variables');
  const names = new Set();
  for (const item of vars) {
    if (!item || typeof item.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name)
      || typeof item.value !== 'string' || /[\0\r\n]/.test(item.value) || Buffer.byteLength(item.value) > 8192
      || (item.secret !== undefined && typeof item.secret !== 'boolean')) {
      throw new Error('Environment variables need valid names and single-line values of at most 8 KiB');
    }
    if (names.has(item.name)) throw new Error(`Duplicate environment variable: ${item.name}`);
    names.add(item.name);
  }
  const cpus = p.cpus == null || p.cpus === '' ? null : Number(p.cpus);
  if (cpus !== null && (!Number.isFinite(cpus) || cpus < 0.01 || cpus > 128)) throw new Error('CPU limit must be between 0.01 and 128');
  const memory = p.memory == null || p.memory === '' ? null : Number(p.memory);
  if (memory !== null && (!Number.isInteger(memory) || memory < 16 || memory > 1048576)) throw new Error('Memory limit must be between 16 and 1048576 MiB');
  const health = p.health == null ? '' : p.health;
  if (typeof health !== 'string' || health.length > 2000 || health.includes('\0')) throw new Error('Health command must be at most 2,000 characters');
  return { vars, cpus, memory, health };
}

export function secretRedactor(vars) {
  const values = vars.filter((item) => item.secret && item.value).map((item) => item.value).sort((a, b) => b.length - a.length);
  const redact = (text) => values.reduce((result, value) => result.replaceAll(value, '[REDACTED]'), text);
  const retained = Math.max(0, ...values.map((value) => value.length - 1));
  let pending = '';
  return {
    redact,
    push(text) {
      pending += text;
      let length = Math.max(0, pending.length - retained);
      let previous;
      do {
        previous = length;
        if (length) for (const value of values) {
          const index = pending.lastIndexOf(value, length - 1);
          if (index >= 0) length = Math.max(length, index + value.length);
        }
      } while (length !== previous);
      const output = redact(pending.slice(0, length));
      pending = pending.slice(length);
      return output;
    },
    flush() { const output = redact(pending); pending = ''; return output; },
  };
}

export async function rootAndLabel(cwd) {
  const root = await fs.realpath(cwd);
  return { root, label: Buffer.from(root).toString('base64url'), imageRepo: `gitstuff-${createHash('sha256').update(root).digest('hex').slice(0, 24)}` };
}

export async function assertDockerContainer(cwd, id, run = executeDocker) {
  const { root, label } = await rootAndLabel(cwd);
  if (typeof id !== 'string' || !/^[a-f0-9]{12,64}$/.test(id)) throw new Error('Invalid container ID');
  const output = await run('docker', ['inspect', '--format', '{{json .Config.Labels}}', id], { cwd: root });
  let labels;
  try { labels = JSON.parse(output.trim()); } catch { throw new Error('Docker returned invalid container labels'); }
  if (labels?.[LABEL] !== label || labels?.[MANAGED] !== 'true') throw new Error('This container is not managed by gitstuff for this repository');
  return root;
}

export function createDockerMethods(run = executeDocker) {
  const jobs = new Map();
  const addOutput = (job, text) => { job.output = tailLog(job.output + text); };

  async function build(job, root, label, imageRepo, revision, template, ports, options, task) {
    let temp;
    const redactor = secretRedactor(options.vars);
    try {
      const listing = await git(root, ['ls-tree', '-r', '-z', '-l', '--full-tree', revision], { maxBuffer: 16 * 1024 * 1024 });
      const entries = parseLsTree(listing.stdout);
      const bytes = entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
      if (entries.length > MAX_FILES || bytes > MAX_CONTEXT) throw new Error('Revision exceeds the Docker context limit of 30,000 files or 512 MiB');
      temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-docker-'));
      const archive = path.join(temp, 'source.tar');
      const iidfile = path.join(temp, 'image-id');
      const dockerfile = `.gitstuff-template-${randomUUID()}`;
      if (entries.some((entry) => entry.name === dockerfile)) throw new Error('Temporary Dockerfile name conflicts with the revision');
      addOutput(job, `Preparing revision ${revision}\n`);
      await git(root, ['archive', '--format=tar', `--output=${archive}`, revision], { timeout: 10 * 60 * 1000, env: { GIT_NO_LAZY_FETCH: '1' } });
      job.phase = 'building';
      addOutput(job, 'Building Docker image…\n');
      const imageTag = `${imageRepo}:${job.id}`;
      await run('docker', ['build', '--iidfile', iidfile, '--tag', imageTag, '--label', `${LABEL}=${label}`, '--label', `${MANAGED}=true`, '--file', dockerfile, '-'], {
        cwd: root, input: contextStream(template, archive, dockerfile),
        onOutput: (text) => addOutput(job, redactor.push(text)), timeout: 30 * 60 * 1000,
      });
      addOutput(job, redactor.flush());
      const image = (await fs.readFile(iidfile, 'utf8')).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Docker did not return a valid image ID');
      job.image = image;
      job.imageTag = imageTag;
      job.phase = 'starting';
      const args = ['run', '--detach', '--label', `${LABEL}=${label}`, '--label', `${MANAGED}=true`, '--label', `com.gitstuff.revision=${revision}`];
      if (task) {
        args.push('--label', `com.gitstuff.task=${task.id}`);
        args.push('--mount', `type=bind,source=${task.path},target=/workspace`);
        for (const volume of task.volumes) args.push('--mount', `type=volume,source=${volume.name},target=/workspace/${volume.path}`);
        args.push('--workdir', '/workspace', '--entrypoint', '/bin/sh');
      }
      for (const port of ports) args.push('--publish', `127.0.0.1:${port.host || ''}:${port.container}/tcp`);
      if (options.cpus !== null) args.push('--cpus', String(options.cpus));
      if (options.memory !== null) args.push('--memory', `${options.memory}m`);
      if (options.health.trim()) args.push('--health-cmd', options.health.trim());
      if (options.vars.length) {
        const envFile = path.join(temp, 'runtime.env');
        await fs.writeFile(envFile, `${options.vars.map(({ name, value }) => `${name}=${value}`).join('\n')}\n`, { mode: 0o600, flag: 'wx' });
        args.push('--env-file', envFile);
      }
      args.push(image);
      if (task) args.push('-lc', `${task.setup ? `set -e\n${task.setup}\n` : ''}exec /bin/sh -lc '${task.command.replace(/'/g, "'\\''")}'`);
      const result = await run('docker', args, { cwd: root, timeout: 120000 });
      const container = result.trim();
      if (!/^[a-f0-9]{12,64}$/.test(container)) throw new Error('Docker did not return a valid container ID');
      job.container = container;
      job.phase = 'complete';
      addOutput(job, `\nStarted container ${container.slice(0, 12)}.\n`);
    } catch (err) {
      addOutput(job, redactor.flush());
      job.phase = 'failed';
      job.error = redactor.redact(err.message);
    } finally {
      if (temp) {
        try { await fs.rm(temp, { recursive: true, force: true }); }
        catch (err) { job.warning = `Could not remove temporary build context ${temp}: ${err.message}`; }
      }
      job.finished = Date.now();
    }
  }

  async function start(cwd, p, task = null) {
    if (typeof p.template !== 'string' || !p.template.trim() || Buffer.byteLength(p.template, 'utf8') > 128 * 1024 || p.template.includes('\0')) throw new Error('Enter a Dockerfile template of at most 128 KiB');
    const ports = parsePorts(p.ports);
    const options = runtimeOptions(p);
    const { root, label, imageRepo } = await rootAndLabel(cwd);
    const ref = safeRef(p.rev, 'revision');
    const revision = await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    if ([...jobs.values()].some((job) => job.root === root && !job.finished)) throw new Error('A Docker build is already running for this repository');
    if ([...jobs.values()].filter((job) => !job.finished).length >= 4) throw new Error('Too many Docker builds are running');
    const id = task?.jobId || randomUUID();
    const job = { id, root, revision, started: Date.now(), phase: 'preparing', output: '', error: null, warning: null, container: null, finished: null };
    for (const [key, value] of jobs) if (value.finished && Date.now() - value.finished > 60 * 60 * 1000) jobs.delete(key);
    while (jobs.size >= 20) {
      const oldest = [...jobs.entries()].find(([, value]) => value.finished);
      if (!oldest) break;
      jobs.delete(oldest[0]);
    }
    jobs.set(id, job);
    void build(job, root, label, imageRepo, revision, p.template, ports, options, task);
    return { id, revision };
  }

  return {
    async dockerResolve(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const ref = safeRef(p.rev, 'revision');
      return { revision: await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]) };
    },
    async dockerStart(cwd, p) {
      return start(cwd, p);
    },
    async startTaskInternal(cwd, p, task) { return start(cwd, p, task); },
    async dockerJob(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const job = jobs.get(p.id);
      if (!job || job.root !== root) throw new Error('Docker build is unavailable; the server may have restarted');
      const { root: _root, ...result } = job;
      return result;
    },
    async dockerLatest(cwd) {
      const { root } = await rootAndLabel(cwd);
      const job = [...jobs.values()].reverse().find((item) => item.root === root);
      if (!job) return null;
      const { root: _root, ...result } = job;
      return result;
    },
    async dockerContainers(cwd) {
      const { root, label } = await rootAndLabel(cwd);
      const output = await run('docker', ['ps', '-a', '--no-trunc', '--filter', `label=${LABEL}=${label}`, '--filter', `label=${MANAGED}=true`, '--format', '{{json .}}'], { cwd: root });
      const items = output.split(/\r?\n/).filter(Boolean).map((line) => {
        let item;
        try { item = JSON.parse(line); } catch { throw new Error('Docker returned invalid container information'); }
        if (!/^[a-f0-9]{12,64}$/.test(item.ID)) throw new Error('Docker returned an invalid container ID');
        return { id: item.ID, name: item.Names, status: item.Status, state: item.State, ports: item.Ports };
      });
      for (let i = 0; i < items.length; i += 8) {
        await Promise.all(items.slice(i, i + 8).map(async (item) => {
          try {
            const details = await run('docker', ['inspect', '--format', '{{json .State}}\n{{json .NetworkSettings.Ports}}\n{{json .Config.Labels}}', item.id], { cwd: root });
            const [stateText, portsText, labelsText] = details.trim().split('\n');
            const state = JSON.parse(stateText);
            const ports = JSON.parse(portsText);
            const labels = JSON.parse(labelsText);
            item.health = state.Health?.Status || (state.Running ? 'not configured' : 'stopped');
            item.exitCode = state.ExitCode;
            item.revision = labels?.['com.gitstuff.revision'] || null;
            item.taskId = labels?.['com.gitstuff.task'] || null;
            item.bindings = Object.entries(ports || {}).flatMap(([target, bindings]) =>
              (Array.isArray(bindings) ? bindings : []).map((binding) => ({ target, hostIp: binding.HostIp, hostPort: binding.HostPort })));
          } catch (err) {
            item.detailsError = `Container details unavailable: ${err.message}`;
          }
        }));
      }
      return items;
    },
    async dockerImages(cwd) {
      const { root, label, imageRepo } = await rootAndLabel(cwd);
      const output = await run('docker', ['image', 'ls', '--no-trunc', '--filter', `label=${LABEL}=${label}`, '--filter', `label=${MANAGED}=true`, '--filter', `reference=${imageRepo}:*`, '--format', '{{json .}}'], { cwd: root });
      const images = output.split(/\r?\n/).filter(Boolean).map((line) => {
        let item;
        try { item = JSON.parse(line); } catch { throw new Error('Docker returned invalid image information'); }
        const tag = `${item.Repository}:${item.Tag}`;
        if (item.Repository !== imageRepo || !/^[a-f0-9-]{36}$/.test(item.Tag) || !/^sha256:[a-f0-9]{64}$/.test(item.ID)) throw new Error('Docker returned invalid managed image information');
        return { tag, id: item.ID, size: item.Size, created: item.CreatedSince };
      });
      for (let i = 0; i < images.length; i += 8) {
        await Promise.all(images.slice(i, i + 8).map(async (image) => {
          try {
            const containers = await run('docker', ['ps', '-a', '--quiet', '--filter', `ancestor=${image.id}`], { cwd: root });
            image.inUse = !!containers.trim();
          } catch (err) {
            image.detailsError = `Could not check image usage: ${err.message}`;
          }
        }));
      }
      return images;
    },
    async dockerRemoveImage(cwd, p) {
      const { root, label, imageRepo } = await rootAndLabel(cwd);
      if (typeof p.tag !== 'string' || !p.tag.startsWith(`${imageRepo}:`) || !/^[a-f0-9-]{36}$/.test(p.tag.slice(imageRepo.length + 1))) throw new Error('Invalid managed image tag');
      const output = await run('docker', ['image', 'inspect', '--format', '{{.Id}}\n{{json .Config.Labels}}', p.tag], { cwd: root });
      const [id, labelText] = output.trim().split('\n');
      let labels;
      try { labels = JSON.parse(labelText); } catch { throw new Error('Docker returned invalid image labels'); }
      if (!/^sha256:[a-f0-9]{64}$/.test(id) || labels?.[LABEL] !== label || labels?.[MANAGED] !== 'true') throw new Error('This image is not managed by gitstuff for this repository');
      const containers = await run('docker', ['ps', '-a', '--quiet', '--filter', `ancestor=${id}`], { cwd: root });
      if (containers.trim()) throw new Error('This image is used by a container; remove the container first');
      await run('docker', ['image', 'rm', p.tag], { cwd: root });
      return { tag: p.tag };
    },
    async dockerLogs(cwd, p) {
      const root = await assertDockerContainer(cwd, p.id, run);
      const output = await run('docker', ['logs', '--tail', '200', p.id], { cwd: root });
      return { output };
    },
    async dockerStop(cwd, p) {
      const root = await assertDockerContainer(cwd, p.id, run);
      await run('docker', ['stop', '--time', '10', p.id], { cwd: root });
      return { id: p.id };
    },
    async dockerRemove(cwd, p) {
      const root = await assertDockerContainer(cwd, p.id, run);
      await run('docker', ['rm', p.id], { cwd: root });
      return { id: p.id };
    },
  };
}

export const dockerMethods = createDockerMethods();
