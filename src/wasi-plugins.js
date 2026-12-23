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
  { id: 'angular-subscriptions', name: 'Angular: review subscriptions', path: path.join(examples, 'angular-subscriptions.wasm'), builtin: true },
  { id: 'typescript-unsafe', name: 'TypeScript: review unsafe types', path: path.join(examples, 'typescript-unsafe.wasm'), builtin: true },
  { id: 'typescript-debug', name: 'TypeScript: debug leftovers', path: path.join(examples, 'typescript-debug.wasm'), builtin: true },
  { id: 'typescript-switch', name: 'TypeScript: review switch exhaustiveness', path: path.join(examples, 'typescript-switch.wasm'), builtin: true },
];
const repoChecks = new Set(['angular-subscriptions', 'typescript-unsafe', 'typescript-debug', 'typescript-switch']);
const jsOrTs = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const typescript = /\.(?:[cm]?ts|tsx)$/i;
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

async function prepareRunner(plugins) {
  let temporary;
  const snapshots = new Map();
  try {
    const runtime = process.env.GITSTUFF_WASMTIME || 'wasmtime';
    const version = await execute(runtime, ['--version'], '', 4096, 5000);
    const match = /^wasmtime (\d+)\./.exec(version.stdout);
    if (version.code !== 0 || !match || +match[1] < 52) throw new Error('Wasmtime 52 or newer is required for plugin sandbox limits');
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-wasi-'));
    for (const plugin of plugins) {
      const bytes = await moduleBytes(plugin.path);
      if (plugin.hash && crypto.createHash('sha256').update(bytes).digest('hex') !== plugin.hash) throw new Error('Plugin file changed after installation; remove and reinstall it');
      const snapshot = path.join(temporary, `${snapshots.size}.wasm`);
      const handle = await fs.open(snapshot, 'wx', 0o600);
      snapshots.set(plugin.id, snapshot);
      try { await handle.writeFile(bytes); }
      finally { await handle.close(); }
    }
    return {
      async run(plugin, source, timeout = 5000) {
        const fuel = repoChecks.has(plugin.id) ? 50000000 : 10000000;
        const result = await execute(runtime, [
          'run', '-W', `fuel=${fuel},max-memory-size=16777216,max-wasm-stack=1048576,max-instances=1,max-tables=1,max-table-elements=10000,threads=n,multi-memory=n`,
          '-S', 'inherit-env=n,inherit-network=n,tcp=n,udp=n,http=n',
          snapshots.get(plugin.id),
        ], source, 128 * 1024, timeout);
        if (result.code !== 0) throw new Error(`Plugin failed: ${result.stderr.trim().slice(0, 2000) || `exit ${result.code}`}`);
        const findings = [];
        const maxLine = source.toString('utf8').split('\n').length;
        for (const row of result.stdout.split(/\r?\n/).filter(Boolean)) {
          const m = /^(\d+)\t(info|warning|error)\t([^\t]{1,1000})$/.exec(row);
          if (!m || +m[1] < 1 || +m[1] > maxLine) throw new Error('Plugin returned invalid findings');
          if (findings.length >= 200) throw new Error('Plugin returned more than 200 findings');
          findings.push({ line: +m[1], severity: m[2], message: m[3] });
        }
        return { findings, warning: result.stderr.trim().slice(0, 2000) };
      },
      async close() {
        for (const snapshot of snapshots.values()) await fs.rm(snapshot, { force: true });
        await fs.rmdir(temporary);
      },
    };
  } catch (err) {
    if (temporary) {
      for (const snapshot of snapshots.values()) await fs.rm(snapshot, { force: true });
      await fs.rmdir(temporary);
    }
    throw err;
  }
}

export async function runWasiPlugin(cwd, p) {
  const plugin = (await listWasiPlugins()).plugins.find((item) => item.id === p.id);
  if (!plugin) throw new Error('Plugin not found');
  if (active >= 2) throw new Error('Two plugins are already running');
  active++;
  let runner;
  try {
    const reader = await revisionReader(cwd, p.rev);
    if (!reader.files.includes(p.path)) throw new Error('Selected file is not available at this revision');
    const source = await reader.read(p.path, 64 * 1024);
    if (!source || typeof p.content !== 'string' || source.toString('utf8') !== p.content) throw new Error('The selected file changed; reopen it and try again');
    runner = await prepareRunner([plugin]);
    return { name: plugin.name, revision: reader.revision, ...await runner.run(plugin, source) };
  } finally {
    active--;
    if (runner) await runner.close();
  }
}

export async function scanWasiRepository(cwd, p) {
  if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > repoChecks.size || p.ids.some((id) => !repoChecks.has(id)) || new Set(p.ids).size !== p.ids.length) {
    throw new Error('Select one or more repository check plugins');
  }
  if (active >= 2) throw new Error('Two plugins are already running');
  active++;
  let runner;
  try {
    const plugins = p.ids.map((id) => builtins.find((plugin) => plugin.id === id));
    const reader = await revisionReader(cwd, p.rev);
    const files = reader.files.filter((file) => plugins.some((plugin) =>
      (plugin.id === 'typescript-unsafe' || plugin.id === 'typescript-switch' ? typescript : jsOrTs).test(file))).sort();
    if (p.after != null && (typeof p.after !== 'string' || !files.includes(p.after))) {
      throw new Error('The previous scan position is no longer available; start a new scan');
    }
    const start = p.after == null ? 0 : files.indexOf(p.after) + 1;
    runner = await prepareRunner(plugins);
    const deadline = Date.now() + 60000;
    const findings = [];
    const notices = [];
    let scanned = 0;
    let skipped = 0;
    let failures = 0;
    let bytes = 0;
    let processed = 0;
    let last = p.after ?? null;
    let outputLimit = false;
    let byteLimit = false;
    let timedOut = false;
    const notice = (message) => { if (notices.length < 20) notices.push(message); };
    const advance = (file) => { last = file; processed++; };
    for (const file of files.slice(start, start + 200)) {
      if (Date.now() >= deadline) { timedOut = true; break; }
      let source;
      try { source = await reader.read(file, 64 * 1024); }
      catch (err) { skipped++; notice(`${file}: ${err.message}`); advance(file); continue; }
      if (!source || source.includes(0)) { skipped++; advance(file); continue; }
      try { new TextDecoder('utf-8', { fatal: true }).decode(source); }
      catch { skipped++; advance(file); continue; }
      if (bytes + source.length > 8 * 1024 * 1024) { byteLimit = true; break; }
      bytes += source.length;
      const fileFindings = [];
      for (const plugin of plugins) {
        if (!(plugin.id === 'typescript-unsafe' || plugin.id === 'typescript-switch' ? typescript : jsOrTs).test(file)) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) { timedOut = true; break; }
        try {
          const result = await runner.run(plugin, source, Math.min(5000, remaining));
          if (result.warning) notice(`${file} (${plugin.name}): ${result.warning}`);
          for (const finding of result.findings) {
            fileFindings.push({ ...finding, path: file, plugin: plugin.name });
          }
        } catch (err) {
          failures++;
          notice(`${file} (${plugin.name}): ${err.message}`);
        }
      }
      if (timedOut) { notice(`${file}: the incomplete file will be retried in the next batch.`); break; }
      if (findings.length + fileFindings.length > 1000) { outputLimit = true; break; }
      findings.push(...fileFindings);
      scanned++;
      advance(file);
    }
    const hasMore = start + processed < files.length;
    if (processed === 200 && hasMore) notices.push(`Only 200 of ${files.length - start} remaining matching files were considered in this batch.`);
    if (skipped) notices.push(`${skipped} file(s) were unavailable, binary, not UTF-8, unsafe or exceeded a scan limit.`);
    if (failures) notices.push(`${failures} plugin invocation(s) failed; findings may be incomplete.`);
    if (timedOut) notices.push('The repository scan reached its 60-second processing budget.');
    if (byteLimit) notices.push('This batch reached its 8 MiB source limit.');
    if (outputLimit) notices.push('This batch reached its 1,000-finding limit.');
    return { revision: reader.revision, scanned, findings, notices, hasMore, nextAfter: last };
  } finally {
    active--;
    if (runner) await runner.close();
  }
}
