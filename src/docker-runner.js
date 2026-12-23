import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

function tailLog(text) {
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

function execute(command, args, { cwd, input, onOutput = null, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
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
      if (code !== 0) return reject(new Error(`${command} failed (${signal || `exit ${code}`}): ${output.trim().slice(-4000)}`));
      resolve(output);
    });
  });
}

function parsePorts(value) {
  if (!Array.isArray(value) || value.length > 20) throw new Error('Provide at most 20 port mappings');
  const seen = new Set();
  return value.map((mapping) => {
    if (!mapping || !Number.isInteger(mapping.host) || !Number.isInteger(mapping.container)
      || mapping.host < 1 || mapping.host > 65535 || mapping.container < 1 || mapping.container > 65535) {
      throw new Error('Ports must be integers between 1 and 65535');
    }
    if (seen.has(mapping.host)) throw new Error('Host ports must be unique');
    seen.add(mapping.host);
    return mapping;
  });
}

async function rootAndLabel(cwd) {
  const root = await fs.realpath(cwd);
  return { root, label: Buffer.from(root).toString('base64url') };
}

export function createDockerMethods(run = execute) {
  const jobs = new Map();
  const addOutput = (job, text) => { job.output = tailLog(job.output + text); };

  async function build(job, root, label, revision, template, ports) {
    let temp;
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
      await run('docker', ['build', '--iidfile', iidfile, '--file', dockerfile, '-'], {
        cwd: root, input: contextStream(template, archive, dockerfile),
        onOutput: (text) => addOutput(job, text), timeout: 30 * 60 * 1000,
      });
      const image = (await fs.readFile(iidfile, 'utf8')).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Docker did not return a valid image ID');
      job.image = image;
      job.phase = 'starting';
      const args = ['run', '--detach', '--label', `${LABEL}=${label}`, '--label', 'com.gitstuff.managed=true', '--label', `com.gitstuff.revision=${revision}`];
      for (const port of ports) args.push('--publish', `127.0.0.1:${port.host}:${port.container}/tcp`);
      args.push(image);
      const result = await run('docker', args, { cwd: root, timeout: 120000 });
      const container = result.trim();
      if (!/^[a-f0-9]{12,64}$/.test(container)) throw new Error('Docker did not return a valid container ID');
      job.container = container;
      job.phase = 'complete';
      addOutput(job, `\nStarted container ${container.slice(0, 12)}.\n`);
    } catch (err) {
      job.phase = 'failed';
      job.error = err.message;
    } finally {
      if (temp) {
        try { await fs.rm(temp, { recursive: true, force: true }); }
        catch (err) { job.warning = `Could not remove temporary build context ${temp}: ${err.message}`; }
      }
      job.finished = Date.now();
    }
  }

  async function ownedContainer(root, label, id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{12,64}$/.test(id)) throw new Error('Invalid container ID');
    const output = await run('docker', ['inspect', '--format', '{{json .Config.Labels}}', id], { cwd: root });
    let labels;
    try { labels = JSON.parse(output.trim()); } catch { throw new Error('Docker returned invalid container labels'); }
    if (labels?.[LABEL] !== label || labels?.['com.gitstuff.managed'] !== 'true') throw new Error('This container is not managed by gitstuff for this repository');
  }

  return {
    async dockerResolve(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const ref = safeRef(p.rev, 'revision');
      return { revision: await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]) };
    },
    async dockerStart(cwd, p) {
      if (typeof p.template !== 'string' || !p.template.trim() || Buffer.byteLength(p.template, 'utf8') > 128 * 1024 || p.template.includes('\0')) throw new Error('Enter a Dockerfile template of at most 128 KiB');
      const ports = parsePorts(p.ports);
      const { root, label } = await rootAndLabel(cwd);
      const ref = safeRef(p.rev, 'revision');
      const revision = await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
      if ([...jobs.values()].some((job) => job.root === root && !job.finished)) throw new Error('A Docker build is already running for this repository');
      if ([...jobs.values()].filter((job) => !job.finished).length >= 4) throw new Error('Too many Docker builds are running');
      const id = randomUUID();
      const job = { id, root, revision, phase: 'preparing', output: '', error: null, warning: null, container: null, finished: null };
      for (const [key, value] of jobs) if (value.finished && Date.now() - value.finished > 60 * 60 * 1000) jobs.delete(key);
      while (jobs.size >= 20) {
        const oldest = [...jobs.entries()].find(([, value]) => value.finished);
        if (!oldest) break;
        jobs.delete(oldest[0]);
      }
      jobs.set(id, job);
      void build(job, root, label, revision, p.template, ports);
      return { id, revision };
    },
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
      const output = await run('docker', ['ps', '-a', '--no-trunc', '--filter', `label=${LABEL}=${label}`, '--filter', 'label=com.gitstuff.managed=true', '--format', '{{json .}}'], { cwd: root });
      return output.split(/\r?\n/).filter(Boolean).map((line) => {
        let item;
        try { item = JSON.parse(line); } catch { throw new Error('Docker returned invalid container information'); }
        if (!/^[a-f0-9]{12,64}$/.test(item.ID)) throw new Error('Docker returned an invalid container ID');
        return { id: item.ID, name: item.Names, status: item.Status, state: item.State, ports: item.Ports };
      });
    },
    async dockerLogs(cwd, p) {
      const { root, label } = await rootAndLabel(cwd);
      await ownedContainer(root, label, p.id);
      const output = await run('docker', ['logs', '--tail', '200', p.id], { cwd: root });
      return { output };
    },
    async dockerStop(cwd, p) {
      const { root, label } = await rootAndLabel(cwd);
      await ownedContainer(root, label, p.id);
      await run('docker', ['stop', '--time', '10', p.id], { cwd: root });
      return { id: p.id };
    },
    async dockerRemove(cwd, p) {
      const { root, label } = await rootAndLabel(cwd);
      await ownedContainer(root, label, p.id);
      await run('docker', ['rm', p.id], { cwd: root });
      return { id: p.id };
    },
  };
}

export const dockerMethods = createDockerMethods();
