import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import rpc from 'vscode-jsonrpc/node.js';
import { git, gitOut, safeRef } from './git.js';

const require = createRequire(import.meta.url);
const MAX_FILE = 2 * 1024 * 1024;
const MAX_REFERENCES = 3000;
const MAX_HIERARCHY = 100;
const MAX_EXPANSIONS = 20;
const TIMEOUT = 60000;
const MAX_SNAPSHOT_FILES = 15000;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const OPERATIONS = new Set(['references', 'definition', 'implementation', 'callers', 'callees', 'impact', 'tests', 'rename', 'inspect', 'outline', 'hover', 'workspace', 'graph']);
const POSITIONLESS = new Set(['inspect', 'outline', 'workspace', 'angular-counts']);
const MAX_INLINE_SYMBOLS = 40;
const renamePreviews = new Map();
const LANGUAGES = {
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact',
  '.py': 'python', '.cs': 'csharp', '.html': 'angular-template',
};

function isWithin(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function serverFor(language, file, root, toolingRoot) {
  if (language === 'csharp') return { command: 'csharp-ls', args: ['server', '--stdio'] };
  if (language === 'angular-template') {
    const projectFile = path.resolve(toolingRoot, path.relative(root, file));
    const projectRequire = createRequire(projectFile);
    function resolveProject(name) {
      try {
        return projectRequire.resolve(name);
      } catch (err) {
        if (err.code !== 'MODULE_NOT_FOUND' && err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
        return null;
      }
    }
    function resolveBundled(name) {
      try {
        return require.resolve(name);
      } catch (err) {
        if (err.code !== 'MODULE_NOT_FOUND' && err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
        throw new Error('Bundled Angular tooling is missing; run npm install in gitstuff');
      }
    }
    const projectServer = resolveProject('@angular/language-server/bin/ngserver');
    const projectService = resolveProject('@angular/language-service/package.json');
    const server = projectServer || resolveBundled('@angular/language-server/bin/ngserver');
    if (!projectService) {
      resolveBundled('@angular/language-service/package.json');
      const coreFile = resolveProject('@angular/core/package.json');
      if (!coreFile) throw new Error('Install the Angular project dependencies with npm install before analyzing templates');
      const core = JSON.parse(readFileSync(coreFile, 'utf8'));
      if (typeof core.version !== 'string' || !/^21\./.test(core.version)) {
        throw new Error(`Bundled Angular 21 tooling cannot safely analyze Angular ${core.version || '(unknown version)'} without a compatible project-installed @angular/language-service`);
      }
    }
    const probes = [path.dirname(projectFile), toolingRoot, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')].join(',');
    const scope = !projectServer || !projectService ? 'Using bundled Angular 21 tooling where project tooling is unavailable.' : '';
    return { command: process.execPath, args: [server, '--stdio', '--ngProbeLocations', probes, '--tsProbeLocations', probes], scope };
  }
  const pkg = language === 'python' ? 'pyright' : 'typescript-language-server';
  const entry = language === 'python' ? 'langserver.index.js' : 'lib/cli.mjs';
  const packageRoot = path.dirname(require.resolve(`${pkg}/package.json`));
  return { command: process.execPath, args: [path.join(packageRoot, entry), '--stdio'] };
}

async function locations(result, root) {
  if (result === null) return { references: [], outside: 0, truncated: false };
  if (!Array.isArray(result)) throw new Error('Language server returned an invalid references response');
  const unique = new Map();
  const resolved = new Map();
  let outside = 0;
  let truncated = false;
  for (const location of result) {
    const uri = location.uri || location.targetUri;
    const range = location.range || location.targetSelectionRange;
    if (typeof uri !== 'string' || !range?.start || !Number.isInteger(range.start.line)
      || !Number.isInteger(range.start.character) || range.start.line < 0 || range.start.character < 0) {
      throw new Error('Language server returned an invalid reference location');
    }
    let file;
    try {
      file = fileURLToPath(uri);
    } catch {
      outside++;
      continue;
    }
    if (!isWithin(root, file)) {
      outside++;
      continue;
    }
    if (!resolved.has(file)) {
      try {
        resolved.set(file, isWithin(root, await fs.realpath(file)));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        resolved.set(file, false);
      }
    }
    if (!resolved.get(file)) {
      outside++;
      continue;
    }
    const item = { path: path.relative(root, file).split(path.sep).join('/'), line: range.start.line + 1, column: range.start.character + 1 };
    unique.set(JSON.stringify(item), item);
    if (unique.size > MAX_REFERENCES) {
      truncated = true;
      unique.delete(JSON.stringify(item));
      break;
    }
  }
  const references = [...unique.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
  return { references, outside, truncated };
}

function documentSymbols(items, uri) {
  if (items == null) return { symbols: [], truncated: false };
  if (!Array.isArray(items)) throw new Error('Language server returned invalid document symbols');
  const symbols = [];
  let truncated = false;
  const walk = (list, parent = '') => {
    for (const item of list) {
      if (symbols.length >= 500) { truncated = true; return; }
      const range = item.selectionRange || item.location?.range;
      const whole = item.range || item.location?.range;
      if (typeof item.name !== 'string' || !Number.isInteger(item.kind) || !range?.start || !whole?.end
        || !Number.isInteger(range.start.line) || !Number.isInteger(range.start.character)
        || !Number.isInteger(whole.end.line) || !Number.isInteger(whole.end.character)
        || range.start.line < 0 || range.start.character < 0 || whole.end.line < range.start.line) {
        throw new Error('Language server returned an invalid document symbol');
      }
      if (item.location?.uri && item.location.uri !== uri) continue;
      symbols.push({
        name: item.name, kind: item.kind, container: item.containerName || parent,
        line: range.start.line + 1, column: range.start.character + 1,
        endLine: whole.end.line + 1, endColumn: whole.end.character + 1,
      });
      if (Array.isArray(item.children)) walk(item.children, item.name);
    }
  };
  walk(items);
  return { symbols, truncated };
}

function hoverText(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(hoverText).filter(Boolean).join('\n\n');
  if (typeof value === 'string') return value.slice(0, 20000);
  if (typeof value.value === 'string') return value.value.slice(0, 20000);
  throw new Error('Language server returned invalid hover information');
}

async function linkAngularDependencies(snapshot, sourceRoot, relativeFile) {
  let dir = path.dirname(path.resolve(sourceRoot, relativeFile));
  let linked = false;
  while (dir === sourceRoot || isWithin(sourceRoot, dir)) {
    const source = path.join(dir, 'node_modules');
    let stat;
    try { stat = await fs.stat(source); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (stat?.isDirectory()) {
      const target = path.join(snapshot, path.relative(sourceRoot, dir), 'node_modules');
      try {
        await fs.lstat(target);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      }
    }
    if (dir === sourceRoot) break;
    dir = path.dirname(dir);
  }
  return linked;
}

async function isAngularProject(root, file) {
  let dir = path.dirname(file);
  while (dir === root || isWithin(root, dir)) {
    try {
      if ((await fs.stat(path.join(dir, 'angular.json'))).isFile()) return true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.dependencies?.['@angular/core'] || pkg.devDependencies?.['@angular/core']) return true;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        if (!(err instanceof SyntaxError)) throw err;
        console.warn(`Cannot inspect Angular project metadata in ${dir}: ${err.message}`);
      }
    }
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return false;
}

function likelyTest(file) {
  return /(^|\/)(__tests__|tests?|specs?)(\/|$)/i.test(file)
    || /(?:^|\/)test_[^/]+\.py$/i.test(file)
    || /(?:^|\/)[^/]+(?:[._-](?:test|tests|spec)|Tests?)\.(?:[cm]?[jt]sx?|py|cs)$/i.test(file);
}

async function hierarchy(connection, uri, position, root, operation) {
  const starts = await connection.sendRequest('textDocument/prepareCallHierarchy', { textDocument: { uri }, position });
  if (starts == null || (Array.isArray(starts) && starts.length === 0)) return { references: [], outside: 0, truncated: false };
  if (!Array.isArray(starts)) throw new Error('Language server returned an invalid call hierarchy');
  const outgoing = operation === 'callees';
  const method = outgoing ? 'callHierarchy/outgoingCalls' : 'callHierarchy/incomingCalls';
  const queue = starts.map((item) => ({ item, depth: 1 }));
  const expanded = new Set();
  const found = new Map();
  let outside = 0;
  let truncated = false;
  while (queue.length) {
    const { item, depth } = queue.shift();
    const key = JSON.stringify([item.uri, item.selectionRange]);
    if (expanded.has(key)) continue;
    if (expanded.size >= MAX_EXPANSIONS) { truncated = true; break; }
    expanded.add(key);
    const edges = await connection.sendRequest(method, { item });
    if (edges == null) continue;
    if (!Array.isArray(edges)) throw new Error('Language server returned invalid calls');
    for (const edge of edges) {
      const target = outgoing ? edge.to : edge.from;
      if (!target || typeof target.name !== 'string') throw new Error('Language server returned an invalid call target');
      const loc = await locations([{ uri: target.uri, range: target.selectionRange }], root);
      outside += loc.outside;
      if (!loc.references.length) continue;
      const place = loc.references[0];
      const id = JSON.stringify([place.path, place.line, place.column, item.uri, item.selectionRange]);
      if (!found.has(id)) found.set(id, { ...place, name: target.name, via: item.name, depth, calls: Array.isArray(edge.fromRanges) ? edge.fromRanges.length : null });
      if (found.size >= MAX_HIERARCHY) { truncated = true; break; }
      if ((operation === 'impact' || operation === 'tests') && depth < 2) queue.push({ item: target, depth: depth + 1 });
    }
    if (found.size >= MAX_HIERARCHY) break;
  }
  return { references: [...found.values()], outside, truncated };
}

async function waitFor(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function offsetAt(text, position) {
  if (!Number.isInteger(position?.line) || !Number.isInteger(position?.character) || position.line < 0 || position.character < 0) throw new Error('Invalid rename edit position');
  const lines = text.split('\n');
  if (position.line >= lines.length || position.character > lines[position.line].replace(/\r$/, '').length) throw new Error('Rename edit position is outside the file');
  let offset = 0;
  for (let i = 0; i < position.line; i++) offset += lines[i].length + 1;
  return offset + position.character;
}

async function renamePreview(root, edit, openUri) {
  if (!edit || typeof edit !== 'object') throw new Error('Language server could not rename this symbol');
  if (edit.changeAnnotations && Object.keys(edit.changeAnnotations).length) throw new Error('Rename contains annotations that cannot be reviewed safely');
  const documents = [];
  if (edit.changes && typeof edit.changes === 'object') {
    for (const [uri, edits] of Object.entries(edit.changes)) documents.push({ uri, edits });
  }
  if (edit.documentChanges != null) {
    if (!Array.isArray(edit.documentChanges)) throw new Error('Invalid rename edits');
    for (const doc of edit.documentChanges) {
      if (!doc?.textDocument?.uri || !Array.isArray(doc.edits)) throw new Error('Rename requires unsupported file operations');
      if (doc.textDocument.version != null && (doc.textDocument.uri !== openUri || doc.textDocument.version !== 1)) throw new Error('Rename includes an unexpected document version');
      documents.push({ uri: doc.textDocument.uri, edits: doc.edits });
    }
  }
  if (!documents.length || documents.length > 100) throw new Error('Rename contains no edits or exceeds 100 files');
  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  let totalEdits = 0;
  let totalReplacementBytes = 0;
  for (const doc of documents) {
    let input;
    try { input = fileURLToPath(doc.uri); } catch { throw new Error('Rename includes a non-file location'); }
    if (!isWithin(root, input)) throw new Error('Rename includes a file outside the repository');
    const file = await fs.realpath(input);
    if (!isWithin(root, file) || path.relative(input, file) !== '') throw new Error('Rename cannot edit symlinked files or files outside the repository');
    if (seen.has(file)) throw new Error('Rename contains duplicate file edits');
    seen.add(file);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_FILE || stat.nlink > 1) throw new Error('Rename contains a file that is not regular, is hard-linked, or is too large');
    totalBytes += stat.size;
    if (totalBytes > 10 * 1024 * 1024) throw new Error('Rename preview exceeds 10 MiB');
    const bytes = await fs.readFile(file);
    const before = bytes.toString('utf8');
    if (bytes.includes(0) || !Buffer.from(before, 'utf8').equals(bytes)) throw new Error('Rename cannot edit binary files or files that are not UTF-8');
    if (!Array.isArray(doc.edits) || !doc.edits.length || doc.edits.length > MAX_REFERENCES) throw new Error('Invalid or too many rename edits');
    totalEdits += doc.edits.length;
    if (totalEdits > MAX_REFERENCES) throw new Error('Rename contains too many edits');
    const edits = doc.edits.map((e) => {
      if (e.annotationId) throw new Error('Rename contains annotations that cannot be reviewed safely');
      if (typeof e.newText !== 'string' || e.newText.includes('\0')) throw new Error('Invalid replacement text');
      totalReplacementBytes += Buffer.byteLength(e.newText);
      if (totalReplacementBytes > 5 * 1024 * 1024) throw new Error('Rename replacement text exceeds 5 MiB');
      const start = offsetAt(before, e.range?.start);
      const end = offsetAt(before, e.range?.end);
      if (end < start) throw new Error('Invalid rename edit range');
      return { start, end, text: e.newText, line: e.range.start.line + 1, column: e.range.start.character + 1 };
    }).sort((a, b) => b.start - a.start || b.end - a.end);
    let after = before;
    let previous = before.length + 1;
    for (const e of edits) {
      if (e.end > previous || (e.start === previous && e.start === e.end)) throw new Error('Overlapping rename edits');
      after = after.slice(0, e.start) + e.text + after.slice(e.end);
      previous = e.start;
    }
    files.push({ file, path: path.relative(root, file).split(path.sep).join('/'), before, after, edits });
  }
  for (const [id, entry] of renamePreviews) if (entry.expires <= Date.now()) renamePreviews.delete(id);
  if (renamePreviews.size >= 20) throw new Error('Too many pending rename previews; wait for them to expire');
  const id = crypto.randomUUID();
  renamePreviews.set(id, { root, files, expires: Date.now() + 5 * 60000 });
  return { previewId: id, files: files.map((f) => ({ path: f.path, edits: f.edits.map((e) => ({ line: e.line, column: e.column, before: f.before.slice(e.start, e.end), after: e.text })) })) };
}

async function replaceFile(file, expected, replacement) {
  const handle = await fs.open(file, 'r+');
  try {
    const stat = await handle.stat();
    const original = await handle.readFile();
    if (!stat.isFile() || stat.nlink > 1 || await fs.realpath(file) !== file || !original.equals(Buffer.from(expected, 'utf8'))) throw new Error('File changed during rename');
    async function write(text) {
      const buffer = Buffer.from(text, 'utf8');
      let position = 0;
      while (position < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, position, buffer.length - position, position);
        if (!bytesWritten) throw new Error('Could not write rename');
        position += bytesWritten;
      }
      await handle.truncate(buffer.length);
      await handle.sync();
    }
    try {
      await write(replacement);
    } catch (err) {
      try {
        await write(expected);
      } catch (rollback) {
        throw new Error(`${err.message}; could not restore file: ${rollback.message}`);
      }
      throw err;
    }
  } finally {
    await handle.close();
  }
}

export async function applySymbolRename(cwd, p) {
  const entry = renamePreviews.get(p.previewId);
  if (!entry || entry.expires <= Date.now() || entry.root !== await fs.realpath(cwd)) throw new Error('Rename preview expired or is for a different repository; preview again');
  renamePreviews.delete(p.previewId);
  for (const f of entry.files) {
    if (await fs.realpath(f.file) !== f.file || !(await fs.readFile(f.file)).equals(Buffer.from(f.before, 'utf8'))) throw new Error(`File changed since preview: ${f.path}`);
  }
  const written = [];
  try {
    for (const f of entry.files) {
      if (await fs.realpath(f.file) !== f.file || !(await fs.readFile(f.file)).equals(Buffer.from(f.before, 'utf8'))) throw new Error(`File changed since preview: ${f.path}`);
      written.push(f);
      await replaceFile(f.file, f.before, f.after);
    }
  } catch (err) {
    const failures = [];
    for (const f of written.reverse()) {
      try {
        if (await fs.realpath(f.file) !== f.file) throw new Error('file path changed after rename');
        const current = await fs.readFile(f.file);
        if (current.equals(Buffer.from(f.before, 'utf8'))) continue;
        if (!current.equals(Buffer.from(f.after, 'utf8'))) throw new Error('file changed after rename');
        await replaceFile(f.file, f.after, f.before);
      } catch (rollback) {
        failures.push(`${f.path}: ${rollback.message}`);
      }
    }
    throw new Error(`Rename failed: ${err.message}${failures.length ? `; could not restore ${failures.join(', ')}` : '; prior edits restored'}`);
  }
  return { files: entry.files.map((f) => f.path) };
}

export async function symbolReferences(cwd, p) {
  const operation = p.operation || 'references';
  if (!OPERATIONS.has(operation)) throw new Error('Unsupported symbol operation');
  if (operation === 'rename' && (typeof p.newName !== 'string' || !p.newName || p.newName.length > 200 || /\s|\0/.test(p.newName))) throw new Error('Enter a valid new symbol name');
  if (typeof p.path !== 'string' || !p.path || path.isAbsolute(p.path) || p.path.includes('\0')) throw new Error('Invalid file path');
  if (!isWithin(path.resolve(cwd), path.resolve(cwd, p.path))) throw new Error('File must be inside the repository');
  if (!POSITIONLESS.has(operation) && (!Number.isInteger(p.line) || p.line < 1 || !Number.isInteger(p.column) || p.column < 1)) throw new Error('Invalid symbol position');
  if (operation === 'workspace' && (typeof p.query !== 'string' || !p.query.trim() || p.query.length > 200)) throw new Error('Enter a workspace symbol search');
  if (!LANGUAGES[path.extname(p.path).toLowerCase()]) throw new Error('Analysis supports C#, TypeScript, JavaScript, Python and Angular HTML templates');
  if (!p.rev || p.rev === 'WORKTREE') return analyzeSymbol(cwd, p);
  if (operation === 'rename') throw new Error('Rename is only available in the working tree; historical revisions are read-only');
  const ref = safeRef(p.rev, 'revision');
  const revision = await gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const listing = await git(cwd, ['ls-tree', '-r', '-z', '-l', '--full-tree', revision], { maxBuffer: 16 * 1024 * 1024 });
  const entries = [];
  let bytes = 0;
  let omitted = 0;
  for (const line of listing.stdout.split('\0')) {
    if (!line) continue;
    const match = /^(\d+) (blob|commit) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) throw new Error('Could not read the revision tree');
    const [, mode, , hash, size, name] = match;
    if (mode !== '100644' && mode !== '100755') {
      if (name === p.path.replace(/\\/g, '/')) throw new Error('Historical analysis cannot open symlinks or submodules');
      omitted++;
      continue;
    }
    bytes += Number(size);
    entries.push({ hash, size: Number(size), name });
    if (entries.length > MAX_SNAPSHOT_FILES || bytes > MAX_SNAPSHOT_BYTES) {
      throw new Error('Revision is too large to analyze in an isolated snapshot (limit: 15,000 files and 128 MiB)');
    }
  }
  const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-revision-'));
  try {
    const objects = await git(cwd, ['cat-file', '--batch'], {
      input: entries.map((entry) => entry.hash).join('\n') + '\n',
      buffer: true,
      maxBuffer: MAX_SNAPSHOT_BYTES + MAX_SNAPSHOT_FILES * 100,
      env: { GIT_NO_LAZY_FETCH: '1' },
    });
    let offset = 0;
    for (const entry of entries) {
      const end = objects.stdout.indexOf(10, offset);
      if (end < 0 || objects.stdout.toString('ascii', offset, end) !== `${entry.hash} blob ${entry.size}`) throw new Error('Could not read a revision file');
      offset = end + 1;
      const file = path.resolve(snapshot, entry.name);
      if (!isWithin(snapshot, file)) throw new Error('Revision contains an unsafe file path');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, objects.stdout.subarray(offset, offset + entry.size), { flag: 'wx' });
      offset += entry.size;
      if (objects.stdout[offset++] !== 10) throw new Error('Could not read a complete revision file');
    }
    const toolingRoot = await fs.realpath(cwd);
    const snapshotFile = path.resolve(snapshot, p.path);
    const isAngular = LANGUAGES[path.extname(p.path).toLowerCase()] === 'angular-template'
      || (/\.[cm]?tsx?$/i.test(p.path) && await isAngularProject(snapshot, snapshotFile));
    const linked = isAngular
      && await linkAngularDependencies(snapshot, toolingRoot, p.path);
    const result = await analyzeSymbol(snapshot, p, toolingRoot);
    const dependencies = linked ? 'Angular analysis uses currently installed project dependencies, which may differ from this revision' : 'Untracked dependencies are unavailable';
    const notice = `Analyzed revision ${revision.slice(0, 12)} in an isolated snapshot. ${dependencies}${omitted ? '; symlinks and submodules were omitted' : ''}.`;
    return { ...result, revision, scope: [notice, result.scope].filter(Boolean).join(' ') };
  } finally {
    await fs.rm(snapshot, { recursive: true, force: true });
  }
}

async function analyzeSymbol(cwd, p, toolingRoot = cwd, forceAngular = false) {
  const operation = p.operation || 'references';
  const root = await fs.realpath(cwd);
  const input = path.resolve(root, p.path);
  if (!isWithin(root, input)) throw new Error('File must be inside the repository');
  const file = await fs.realpath(input);
  if (!isWithin(root, file)) throw new Error('File must be inside the repository');
  const fileLanguage = LANGUAGES[path.extname(file).toLowerCase()];
  const language = forceAngular ? 'angular-template' : fileLanguage;
  if (!language) throw new Error('Analysis supports C#, TypeScript, JavaScript, Python and Angular HTML templates');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('File is not a regular file or is too large');
  const text = await fs.readFile(file, 'utf8');
  if (typeof p.content !== 'string' || p.content !== text) throw new Error('File changed since it was displayed; reopen it and try again');
  const lines = text.split('\n');
  if (!POSITIONLESS.has(operation) && (p.line > lines.length || p.column > lines[p.line - 1].replace(/\r$/, '').length + 1)) throw new Error('Symbol position is outside the file');
  const spec = serverFor(language, file, root, toolingRoot);
  const angularProject = !forceAngular && fileLanguage === 'typescript' && await isAngularProject(root, file);
  const child = spawn(spec.command, spec.args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-4000); });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (err) => reject(err.code === 'ENOENT' && language === 'csharp'
      ? new Error('C# references require csharp-ls on PATH and a .NET SDK for the project')
      : err));
  });
  const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(child.stdout), new rpc.StreamMessageWriter(child.stdin));
  let diagnosticsReady;
  let diagnosticsTimer;
  const diagnostics = new Promise((resolve) => {
    diagnosticsReady = (items) => {
      clearTimeout(diagnosticsTimer);
      diagnosticsTimer = setTimeout(() => resolve(items), 600);
    };
  });
  connection.onNotification('textDocument/publishDiagnostics', (params) => {
    try {
      if (path.relative(file, fileURLToPath(params.uri)) === '') diagnosticsReady(params.diagnostics);
    } catch (err) {
      console.warn(`Invalid language server diagnostic URI: ${err.message}`);
    }
  });
  connection.onRequest('workspace/configuration', (params) => (params?.items || []).map(() => null));
  connection.onRequest('client/registerCapability', () => null);
  connection.onRequest('client/unregisterCapability', () => null);
  connection.onRequest('window/workDoneProgress/create', () => null);
  connection.listen();
  let timer;
  const failure = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Language server timed out while finding references')), TIMEOUT);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Language server exited unexpectedly (${code})${stderr ? `: ${stderr}` : ''}`)));
  });
  const uri = pathToFileURL(file).href;
  const closed = new Promise((resolve) => child.once('close', resolve));
  let initialized = false;
  let scope = spec.scope || '';
  try {
    return await Promise.race([failure, (async () => {
      const init = await connection.sendRequest('initialize', {
        processId: process.pid, rootUri: pathToFileURL(root).href,
        capabilities: { general: { positionEncodings: ['utf-16'] }, workspace: { configuration: true }, window: { workDoneProgress: true }, textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: { relatedInformation: true }, callHierarchy: { dynamicRegistration: false } } },
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: path.basename(root) }],
      });
      if (init?.capabilities?.positionEncoding && init.capabilities.positionEncoding !== 'utf-16') throw new Error('Language server does not support UTF-16 positions');
      const capability = operation === 'rename' ? 'renameProvider' : operation === 'definition' ? 'definitionProvider' : operation === 'implementation' ? 'implementationProvider'
        : operation === 'outline' ? 'documentSymbolProvider' : operation === 'inspect' ? null : operation === 'workspace' ? 'workspaceSymbolProvider' : operation === 'hover' ? 'hoverProvider'
        : ['callers', 'callees', 'impact', 'tests', 'graph'].includes(operation) ? 'callHierarchyProvider' : 'referencesProvider';
      if (capability && !init?.capabilities?.[capability]) throw new Error(`Language server does not support ${operation}`);
      await connection.sendNotification('initialized', {});
      initialized = true;
      await connection.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: language === 'angular-template' ? (fileLanguage === 'angular-template' ? 'html' : fileLanguage) : language, version: 1, text } });
      if (language === 'python') await diagnostics;
      else if (language !== 'csharp' && language !== 'angular-template') {
        const info = await connection.sendRequest('workspace/executeCommand', {
          command: 'typescript.tsserverRequest', arguments: ['projectInfo', { file: uri, needFileNameList: true }],
        });
        if (!info?.success || info.body?.languageServiceDisabled) throw new Error('TypeScript project could not be initialized');
        if (!info.body?.configFileName || info.body.configFileName.includes('inferredProject')) {
          scope = 'No TypeScript project configuration was found; results may not include other files.';
          if (operation === 'rename') throw new Error('Rename requires a TypeScript or JavaScript project configuration so references are not limited to an inferred file');
        }
      }
      const position = POSITIONLESS.has(operation) ? null : { line: p.line - 1, character: p.column - 1 };
      let result;
      if (operation === 'angular-counts') {
        const counts = [];
        for (const item of p.positions) {
          const raw = await connection.sendRequest('textDocument/references', { textDocument: { uri }, position: { line: item.line - 1, character: item.column - 1 }, context: { includeDeclaration: false } });
          counts.push(await locations(raw, root));
        }
        result = { counts };
      } else if (operation === 'outline') {
        result = documentSymbols(await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } }), uri);
      } else if (operation === 'inspect') {
        const outlineAvailable = !!init.capabilities.documentSymbolProvider;
        const countsAvailable = !!init.capabilities.referencesProvider && outlineAvailable;
        const outline = outlineAvailable ? documentSymbols(await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } }), uri) : { symbols: [], truncated: false };
        const candidates = outline.symbols.filter((item) => item.kind === 6 || item.kind === 12);
        const counts = [];
        const locationsBySymbol = [];
        for (const item of (countsAvailable ? candidates : []).slice(0, MAX_INLINE_SYMBOLS)) {
          const raw = await connection.sendRequest('textDocument/references', { textDocument: { uri }, position: { line: item.line - 1, character: item.column - 1 }, context: { includeDeclaration: false } });
          const found = await locations(raw, root);
          locationsBySymbol.push(found.references);
          counts.push({ ...item, count: found.references.length, truncated: found.truncated, outside: found.outside });
        }
        if (angularProject && counts.length) {
          try {
            const extra = await analyzeSymbol(root, { ...p, operation: 'angular-counts', positions: counts }, toolingRoot, true);
            if (extra.scope) scope = [scope, extra.scope].filter(Boolean).join(' ');
            counts.forEach((item, index) => {
              const found = extra.counts[index];
              const unique = new Set(locationsBySymbol[index].map((loc) => JSON.stringify(loc)));
              for (const loc of found.references) {
                if (loc.path === p.path.replace(/\\/g, '/') && loc.line === item.line && loc.column === item.column) continue;
                unique.add(JSON.stringify(loc));
              }
              item.count = unique.size;
              item.outside += found.outside;
              item.truncated ||= found.truncated;
            });
          } catch (err) {
            scope = [scope, `Angular template references unavailable: ${err.message}`].filter(Boolean).join(' ');
            counts.forEach((item) => { item.truncated = true; });
          }
        }
        const received = await waitFor(diagnostics, 10000);
        if (!Array.isArray(received)) throw new Error('Language server did not provide diagnostics for this file');
        const problems = received.slice(0, 500).map((item) => {
          if (typeof item.message !== 'string' || !Number.isInteger(item.range?.start?.line) || !Number.isInteger(item.range?.start?.character)) throw new Error('Language server returned invalid diagnostics');
          return { line: item.range.start.line + 1, column: item.range.start.character + 1, severity: item.severity || 1, message: item.message.slice(0, 5000) };
        });
        result = { ...outline, outlineAvailable, countsAvailable, counts, countsTruncated: candidates.length > MAX_INLINE_SYMBOLS, diagnostics: problems, diagnosticsTruncated: received.length > 500 };
      } else if (operation === 'workspace') {
        const raw = await connection.sendRequest('workspace/symbol', { query: p.query.trim() });
        if (raw != null && !Array.isArray(raw)) throw new Error('Language server returned invalid workspace symbols');
        const symbols = [];
        let omitted = 0;
        for (const item of (raw || []).slice(0, 500)) {
          if (typeof item.name !== 'string' || !item.location?.uri || !item.location?.range) { omitted++; continue; }
          const located = await locations([{ uri: item.location.uri, range: item.location.range }], root);
          if (!located.references.length) { omitted++; continue; }
          symbols.push({ ...located.references[0], name: item.name, kind: item.kind, container: item.containerName || '' });
        }
        result = { symbols, omitted, truncated: (raw || []).length > 500 };
      } else if (operation === 'hover') {
        const hover = await connection.sendRequest('textDocument/hover', { textDocument: { uri }, position });
        result = { text: hoverText(hover?.contents) };
      } else if (operation === 'graph') {
        const callers = await hierarchy(connection, uri, position, root, 'callers');
        const callees = await hierarchy(connection, uri, position, root, 'callees');
        result = { callers: callers.references, callees: callees.references, outside: callers.outside + callees.outside, truncated: callers.truncated || callees.truncated };
      } else if (operation === 'rename') {
        if (angularProject) return analyzeSymbol(root, p, toolingRoot, true);
        const edit = await connection.sendRequest('textDocument/rename', { textDocument: { uri }, position, newName: p.newName });
        if (await fs.readFile(file, 'utf8') !== text) throw new Error('File changed during analysis; reopen it and try again');
        return { ...(await renamePreview(root, edit, uri)), language, scope, operation };
      } else if (['callers', 'callees', 'impact', 'tests'].includes(operation)) {
        result = await hierarchy(connection, uri, position, root, operation);
        if (operation === 'tests') {
          if (!init.capabilities.referencesProvider) throw new Error('Language server does not support finding references for test discovery');
          const direct = await connection.sendRequest('textDocument/references', { textDocument: { uri }, position, context: { includeDeclaration: false } });
          const loc = await locations(direct, root);
          const tests = new Map();
          for (const item of [...result.references, ...loc.references]) {
            if (likelyTest(item.path)) tests.set(JSON.stringify([item.path, item.line, item.column]), item);
          }
          result = { references: [...tests.values()], outside: result.outside + loc.outside, truncated: result.truncated || loc.truncated };
        }
      } else {
        const method = operation === 'definition' ? 'textDocument/definition' : operation === 'implementation' ? 'textDocument/implementation' : 'textDocument/references';
        const raw = await connection.sendRequest(method, {
          textDocument: { uri }, position, ...(operation === 'references' ? { context: { includeDeclaration: false } } : {}),
        });
        result = await locations(raw == null ? null : Array.isArray(raw) ? raw : [raw], root);
        if (angularProject && operation === 'references') {
          try {
            const extra = await analyzeSymbol(root, p, toolingRoot, true);
            if (extra.scope) scope = [scope, extra.scope].filter(Boolean).join(' ');
            const unique = new Map(result.references.map((loc) => [JSON.stringify(loc), loc]));
            for (const loc of extra.references) unique.set(JSON.stringify(loc), loc);
            result = { references: [...unique.values()], outside: result.outside + extra.outside, truncated: result.truncated || extra.truncated };
          } catch (err) {
            scope = [scope, `Angular template references unavailable: ${err.message}`].filter(Boolean).join(' ');
            result.truncated = true;
          }
        }
        if (operation === 'references' && init.capabilities.definitionProvider) {
          const definitions = await connection.sendRequest('textDocument/definition', { textDocument: { uri }, position });
          const declared = await locations(definitions == null ? null : Array.isArray(definitions) ? definitions : [definitions], root);
          const keys = new Set(declared.references.map((loc) => JSON.stringify(loc)));
          result.references = result.references.filter((loc) => !keys.has(JSON.stringify(loc)));
        }
      }
      if (await fs.readFile(file, 'utf8') !== text) throw new Error('File changed during analysis; reopen it and try again');
      return { ...result, language, scope, operation };
    })()]);
  } finally {
    clearTimeout(timer);
    clearTimeout(diagnosticsTimer);
    if (initialized && child.exitCode === null) {
      try {
        await waitFor(connection.sendRequest('shutdown'), 2000);
        await connection.sendNotification('exit');
      } catch (err) {
        console.warn(`Language server shutdown failed: ${err.message}`);
      }
    }
    if (child.exitCode === null) {
      await waitFor(closed, 2000);
    }
    if (child.exitCode === null) child.kill();
    await closed;
    connection.dispose();
  }
}
