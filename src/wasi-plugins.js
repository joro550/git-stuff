import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { revisionReader } from './revision-reader.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'plugins');
const registryFile = () => path.join(process.env.GITSTUFF_HOME || os.homedir(), '.gitstuff-plugins.json');
const builtins = [
  { id: 'angular-trust-html', name: 'Angular: review bypassSecurityTrustHtml', path: path.join(examples, 'angular-trust-html.wasm'), builtin: true },
  { id: 'typescript-ts-ignore', name: 'TypeScript: review @ts-ignore', path: path.join(examples, 'typescript-ts-ignore.wasm'), builtin: true },
];
let active = 0;
let registryBusy = false;

async function changeRegistry(action) {
  if (registryBusy) throw new Error('Another plugin registry change is in progress');
  registryBusy = true;
  try { return await action(); }
  finally { registryBusy = false; }
}

async function registry() {
  let text;
  try { text = await fs.readFile(registryFile(), 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('Invalid plugin registry');
  return parsed;
}

async function moduleBytes(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Plugin must be a WebAssembly file of at most 1 MiB');
  const bytes = await fs.readFile(file);
  if (bytes.length > 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))) {
    throw new Error('Plugin must be a core WebAssembly module, not a component or precompiled native module');
  }
  return bytes;
}

export async function listWasiPlugins() {
  return { plugins: [...builtins, ...await registry()] };
}

export async function installWasiPlugin(p) {
  return changeRegistry(async () => {
    if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 100) throw new Error('Enter a plugin name of at most 100 characters');
    if (typeof p.path !== 'string' || !path.isAbsolute(p.path) || !/\.wasm$/i.test(p.path)) throw new Error('Select an absolute .wasm file path');
    const file = await fs.realpath(p.path);
    const bytes = await moduleBytes(file);
    const list = await registry();
    if (list.length >= 50) throw new Error('At most 50 plugins can be installed');
    const item = { id: crypto.randomUUID(), name: p.name.trim(), path: file, hash: crypto.createHash('sha256').update(bytes).digest('hex') };
    list.push(item);
    const target = registryFile();
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(list, null, 2), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, target);
    } finally { await fs.rm(temp, { force: true }); }
    return item;
  });
}

export async function removeWasiPlugin(p) {
  return changeRegistry(async () => {
    if (typeof p.id !== 'string' || builtins.some((item) => item.id === p.id)) throw new Error('Built-in plugins cannot be removed');
    const list = await registry();
    if (!list.some((item) => item.id === p.id)) throw new Error('Plugin not found');
    const target = registryFile();
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(list.filter((item) => item.id !== p.id), null, 2), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, target);
    } finally { await fs.rm(temp, { force: true }); }
    return { removed: true };
  });
}

function execute(executable, args, input, limit, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let reason = null;
    const stop = (message) => { if (!reason) { reason = message; child.kill(); } };
    const collect = (target) => (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) stop('Plugin output exceeded the limit');
      else target.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') stop(`Could not send plugin input: ${err.message}`); });
    child.stdin.end(input);
    const timer = setTimeout(() => stop('Plugin timed out'), timeout);
    child.on('error', (err) => { clearTimeout(timer); reject(err.code === 'ENOENT' ? new Error('Install Wasmtime 52 or newer and put wasmtime on PATH') : err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (reason) return reject(new Error(reason));
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

export async function runWasiPlugin(cwd, p) {
  const plugin = (await listWasiPlugins()).plugins.find((item) => item.id === p.id);
  if (!plugin) throw new Error('Plugin not found');
  if (active >= 2) throw new Error('Two plugins are already running');
  active++;
  let temporary;
  try {
    const bytes = await moduleBytes(plugin.path);
    if (plugin.hash && crypto.createHash('sha256').update(bytes).digest('hex') !== plugin.hash) throw new Error('Plugin file changed after installation; remove and reinstall it');
    const reader = await revisionReader(cwd, p.rev);
    if (!reader.files.includes(p.path)) throw new Error('Selected file is not available at this revision');
    const source = await reader.read(p.path, 64 * 1024);
    if (!source || typeof p.content !== 'string' || source.toString('utf8') !== p.content) throw new Error('The selected file changed; reopen it and try again');
    const runtime = process.env.GITSTUFF_WASMTIME || 'wasmtime';
    const version = await execute(runtime, ['--version'], '', 4096, 5000);
    const match = /^wasmtime (\d+)\./.exec(version.stdout);
    if (version.code !== 0 || !match || +match[1] < 52) throw new Error('Wasmtime 52 or newer is required for plugin sandbox limits');
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-wasi-'));
    const snapshot = path.join(temporary, 'plugin.wasm');
    await fs.writeFile(snapshot, bytes, { flag: 'wx', mode: 0o600 });
    const result = await execute(runtime, [
      'run', '-W', 'fuel=10000000,max-memory-size=16777216,max-wasm-stack=1048576,max-instances=1,max-tables=1,max-table-elements=10000,threads=n,multi-memory=n',
      '-S', 'inherit-env=n,inherit-network=n,tcp=n,udp=n,http=n',
      snapshot,
    ], source, 128 * 1024, 5000);
    if (result.code !== 0) throw new Error(`Plugin failed: ${result.stderr.trim().slice(0, 2000) || `exit ${result.code}`}`);
    const findings = [];
    const maxLine = p.content.split('\n').length;
    for (const row of result.stdout.split(/\r?\n/).filter(Boolean)) {
      const m = /^(\d+)\t(info|warning|error)\t([^\t]{1,1000})$/.exec(row);
      if (!m || +m[1] < 1 || +m[1] > maxLine) throw new Error('Plugin returned invalid findings');
      if (findings.length >= 200) throw new Error('Plugin returned more than 200 findings');
      findings.push({ line: +m[1], severity: m[2], message: m[3] });
    }
    return { name: plugin.name, revision: reader.revision, findings, warning: result.stderr.trim().slice(0, 2000) };
  } finally {
    active--;
    if (temporary) {
      await fs.rm(path.join(temporary, 'plugin.wasm'), { force: true });
      await fs.rmdir(temporary);
    }
  }
}
