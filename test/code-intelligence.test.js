import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { symbolReferences, applySymbolRename } from '../src/code-intelligence.js';
import { apiChanges } from '../src/api-changes.js';
import { git } from '../src/git.js';
import { repoMethods } from '../src/repo.js';
import { symbolHistory } from '../src/symbol-history.js';

test('finds semantic TypeScript references across files and rejects stale contents', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-ts-references-'));
  try {
    const text = 'export function greet(name: string) { return name; }\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    const b = "import { greet } from './a';\nexport function wrapper() { return greet('one'); }\n";
    await fs.writeFile(path.join(dir, 'b.ts'), b);
    await fs.writeFile(path.join(dir, 'greet.test.ts'), "import { wrapper } from './b';\nexport function testGreet() { wrapper(); }\n");
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const result = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text });
    assert.ok(result.references.some((r) => r.path === 'b.ts' && r.line === 2), JSON.stringify(result));
    const inspection = await symbolReferences(dir, { path: 'a.ts', content: text, operation: 'inspect' });
    assert.ok(inspection.symbols.some((s) => s.name === 'greet'));
    assert.ok(inspection.counts.some((s) => s.name === 'greet' && s.count >= 1));
    assert.ok(Array.isArray(inspection.diagnostics));
    const hover = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text, operation: 'hover' });
    assert.match(hover.text, /greet/);
    const workspace = await symbolReferences(dir, { path: 'a.ts', content: text, operation: 'workspace', query: 'wrapper' });
    assert.ok(workspace.symbols.some((s) => s.name === 'wrapper' && s.path === 'b.ts'), JSON.stringify(workspace));
    const graph = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text, operation: 'graph' });
    assert.ok(graph.callers.some((s) => s.name === 'wrapper'), JSON.stringify(graph));
    const definition = await symbolReferences(dir, { path: 'b.ts', line: 2, column: b.split('\n')[1].indexOf('greet') + 1, content: b, operation: 'definition' });
    assert.ok(definition.references.some((r) => r.path === 'a.ts' && r.line === 1), JSON.stringify(definition));
    const callers = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text, operation: 'callers' });
    assert.ok(callers.references.some((r) => r.path === 'b.ts' && r.name === 'wrapper'), JSON.stringify(callers));
    const tests = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text, operation: 'tests' });
    assert.ok(tests.references.some((r) => r.path === 'greet.test.ts' && r.depth === 2), JSON.stringify(tests));
    await assert.rejects(symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: 'old' }), /changed/);
    await assert.rejects(symbolReferences(dir, { path: path.join('..', 'outside.ts'), line: 1, column: 1, content: text }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('finds TypeScript interface implementations', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-implementation-'));
  try {
    const text = 'export interface Worker { run(): void }\nexport class WorkerImpl implements Worker { run() {} }\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const result = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 18, content: text, operation: 'implementation' });
    assert.ok(result.references.some((r) => r.path === 'a.ts' && r.line === 2), JSON.stringify(result));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports TypeScript semantic diagnostics', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-diagnostics-'));
  try {
    const text = 'const value: number = "wrong";\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const result = await symbolReferences(dir, { path: 'a.ts', content: text, operation: 'inspect' });
    assert.ok(result.diagnostics.some((d) => d.severity === 1 && /string.*number/i.test(d.message)), JSON.stringify(result));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('analyzes historical references and API signatures without changing the working tree', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-revision-test-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const text = 'export function greet(name: string): string { return name; }\n';
    const changed = 'export function greet(name: number): number { return name; }\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'old.ts'), "import { greet } from './a';\ngreet('old');\n");
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'old']);
    const old = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const listed = await repoMethods.listFiles(dir, { rev: 'HEAD' });
    assert.equal(listed.revision, old);
    const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    assert.ok((await repoMethods.listFiles(dir, { rev: tree })).files.includes('a.ts'));
    await fs.writeFile(path.join(dir, 'a.ts'), changed);
    await fs.rm(path.join(dir, 'old.ts'));
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-qm', 'new']);
    const current = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'untracked.ts'), "import { greet } from './a'; greet(1);\n");
    const status = (await git(dir, ['status', '--porcelain'])).stdout;
    const request = { rev: old, path: 'a.ts', line: 1, column: 17, content: text };
    const result = await symbolReferences(dir, request);
    assert.equal(result.revision, old);
    assert.ok(result.references.some((r) => r.path === 'old.ts' && r.line === 2), JSON.stringify(result));
    assert.ok(!result.references.some((r) => r.path === 'untracked.ts'));
    assert.match(result.scope, /isolated snapshot/);
    await assert.rejects(symbolReferences(dir, { ...request, content: changed }), /changed since/);
    await assert.rejects(symbolReferences(dir, { ...request, operation: 'rename', newName: 'welcome' }), /working tree/);
    const api = await apiChanges(dir, { rev: old, path: 'a.ts', content: text, base: current });
    assert.equal(api.revision, old);
    assert.deepEqual(api.changes, [{ name: 'greet', kind: 'changed' }]);
    await assert.rejects(apiChanges(dir, { rev: old, path: 'a.ts', content: changed, base: current }), /changed since/);
    const history = await symbolHistory(dir, { rev: current, path: 'a.ts', content: changed, start: 1, end: 1 });
    assert.ok(history.commits.some((c) => c.sha === old));
    assert.ok(history.commits.some((c) => c.sha === current));
    await assert.rejects(symbolHistory(dir, { rev: 'WORKTREE', path: 'a.ts', content: text, start: 1, end: 1 }), /differs/);
    assert.equal((await git(dir, ['status', '--porcelain'])).stdout, status);
    assert.equal(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), changed);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports missing Angular project dependencies for templates', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-angular-'));
  try {
    const text = '<p>{{ title }}</p>\n';
    await fs.writeFile(path.join(dir, 'app.html'), text);
    await assert.rejects(symbolReferences(dir, { path: 'app.html', line: 1, column: 7, content: text, operation: 'hover' }), /Install the Angular project dependencies/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('uses bundled Angular tooling for Angular 21 and rejects mismatched fallback versions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-angular-bundled-'));
  try {
    const core = path.join(dir, 'node_modules', '@angular', 'core');
    await fs.mkdir(core, { recursive: true });
    await fs.writeFile(path.join(core, 'package.json'), JSON.stringify({ name: '@angular/core', version: '21.0.0' }));
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const text = '<p>{{ title }}</p>\n';
    await fs.writeFile(path.join(dir, 'app.html'), text);
    const params = { path: 'app.html', line: 1, column: 8, content: text, operation: 'hover' };
    const result = await symbolReferences(dir, params);
    assert.match(result.scope, /bundled Angular 21/);
    await fs.writeFile(path.join(core, 'package.json'), JSON.stringify({ name: '@angular/core', version: '20.0.0' }));
    await assert.rejects(symbolReferences(dir, params), /cannot safely analyze Angular 20/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('includes Angular template references and edits in component analysis', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-angular-project-'));
  try {
    const require = createRequire(import.meta.url);
    const rpc = require.resolve('vscode-jsonrpc/node.js');
    const typescript = path.dirname(require.resolve('typescript/package.json'));
    const modules = path.join(dir, 'node_modules');
    const server = path.join(modules, '@angular', 'language-server', 'bin');
    await fs.mkdir(server, { recursive: true });
    await fs.mkdir(path.join(modules, '@angular', 'language-service'), { recursive: true });
    await fs.writeFile(path.join(modules, '@angular', 'language-service', 'package.json'), '{}');
    await fs.symlink(typescript, path.join(modules, 'typescript'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(server, 'ngserver'), `
const rpc = require(${JSON.stringify(rpc)});
const { pathToFileURL, fileURLToPath } = require('node:url');
const path = require('node:path');
const c = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout));
let uri;
const range = (line, character, end) => ({ start: { line, character }, end: { line, character: end } });
const template = () => pathToFileURL(path.join(path.dirname(fileURLToPath(uri)), 'template.html')).href;
c.onRequest('initialize', () => ({ capabilities: { referencesProvider: true, definitionProvider: true, renameProvider: true } }));
c.onNotification('textDocument/didOpen', (p) => { uri = p.textDocument.uri; });
c.onRequest('textDocument/references', () => [{ uri, range: range(0, 16, 21) }, { uri: template(), range: range(0, 2, 7) }]);
c.onRequest('textDocument/definition', () => [{ uri, range: range(0, 16, 21) }]);
c.onRequest('textDocument/rename', (p) => ({ changes: { [uri]: [{ range: range(0, 16, 21), newText: p.newName }], [template()]: [{ range: range(0, 2, 7), newText: p.newName }] } }));
c.onRequest('shutdown', () => null);
c.onNotification('exit', () => process.exit(0));
c.listen();
`);
    const text = 'export function greet() {}\n';
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@angular/core': '1' } }));
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'template.html'), '{{greet()}}\n');
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await git(dir, ['add', 'a.ts', 'template.html', 'package.json', 'tsconfig.json']);
    await git(dir, ['commit', '-qm', 'fixture']);
    const params = { path: 'a.ts', line: 1, column: 17, content: text };
    const refs = await symbolReferences(dir, { ...params, operation: 'references' });
    assert.ok(refs.references.some((ref) => ref.path === 'template.html'));
    assert.ok(!refs.references.some((ref) => ref.path === 'a.ts'));
    const inspect = await symbolReferences(dir, { ...params, operation: 'inspect' });
    assert.equal(inspect.counts.find((s) => s.name === 'greet').count, 1);
    const rename = await symbolReferences(dir, { ...params, operation: 'rename', newName: 'welcome' });
    assert.ok(rename.files.some((f) => f.path === 'template.html'));
    const historical = await symbolReferences(dir, { ...params, rev: 'HEAD', operation: 'references' });
    assert.ok(historical.references.some((ref) => ref.path === 'template.html'));
    assert.ok((await fs.stat(path.join(modules, 'typescript'))).isDirectory());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('finds Python references in the selected historical revision', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-py-revision-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const text = 'def greet():\n    return 1\n';
    await fs.writeFile(path.join(dir, 'a.py'), text);
    await fs.writeFile(path.join(dir, 'b.py'), 'from a import greet\ngreet()\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'old']);
    const old = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.rm(path.join(dir, 'b.py'));
    const result = await symbolReferences(dir, { rev: old, path: 'a.py', line: 1, column: 5, content: text });
    assert.ok(result.references.some((r) => r.path === 'b.py' && r.line === 2), JSON.stringify(result));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports changed and removed explicit TypeScript public signatures against a revision', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-api-changes-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const before = 'export function greet(x: string): string { return x; }\nexport class Box { public get(): string { return ""; } private hidden() {} }\nexport function gone() {}\n';
    await fs.writeFile(path.join(dir, 'api.ts'), before);
    await git(dir, ['add', 'api.ts']);
    await git(dir, ['commit', '-qm', 'baseline']);
    const after = 'export function greet(x: number): string { return String(x); }\nexport class Box { public get(): string { return "new body"; } private hidden(x: number) {} }\n';
    await fs.writeFile(path.join(dir, 'api.ts'), after);
    const result = await apiChanges(dir, { path: 'api.ts', content: after, base: 'HEAD' });
    assert.deepEqual(result.changes, [{ name: 'gone', kind: 'removed' }, { name: 'greet', kind: 'changed' }]);
    await assert.rejects(apiChanges(dir, { path: 'api.ts', content: before }), /changed since/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rename previews all edits and rejects stale files before applying', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-rename-'));
  try {
    const text = 'export function greet() { return 1; }\n';
    const other = "import { greet } from './a';\ngreet();\n";
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'b.ts'), other);
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const request = { path: 'a.ts', line: 1, column: 17, content: text, operation: 'rename', newName: 'welcome' };
    const preview = await symbolReferences(dir, request);
    assert.deepEqual(preview.files.map((f) => f.path).sort(), ['a.ts', 'b.ts']);
    assert.equal(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), text);
    await fs.writeFile(path.join(dir, 'b.ts'), other + '// changed\n');
    await assert.rejects(applySymbolRename(dir, { previewId: preview.previewId }), /changed since preview/);
    assert.equal(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), text);
    await fs.writeFile(path.join(dir, 'b.ts'), other);
    const next = await symbolReferences(dir, request);
    await applySymbolRename(dir, { previewId: next.previewId });
    assert.match(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), /function welcome/);
    assert.match(await fs.readFile(path.join(dir, 'b.ts'), 'utf8'), /welcome\(\)/);
    await assert.rejects(applySymbolRename(dir, { previewId: next.previewId }), /expired/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rename refuses TypeScript inferred projects', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-rename-inferred-'));
  try {
    const text = 'export function greet() {}\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await assert.rejects(symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text, operation: 'rename', newName: 'welcome' }), /requires a TypeScript or JavaScript project configuration/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('finds semantic Python references across files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-py-references-'));
  try {
    const text = 'def greet(name):\n    return name\n';
    await fs.writeFile(path.join(dir, 'a.py'), text);
    await fs.writeFile(path.join(dir, 'b.py'), 'from a import greet\ndef wrapper():\n    greet("one")\n');
    const result = await symbolReferences(dir, { path: 'a.py', line: 1, column: 5, content: text });
    assert.ok(result.references.some((r) => r.path === 'b.py' && r.line === 3), JSON.stringify(result));
    const inspection = await symbolReferences(dir, { path: 'a.py', content: text, operation: 'inspect' });
    assert.ok(inspection.counts.some((s) => s.name === 'greet' && s.count >= 1), JSON.stringify(inspection));
    const callers = await symbolReferences(dir, { path: 'a.py', line: 1, column: 5, content: text, operation: 'callers' });
    assert.ok(callers.references.some((r) => r.path === 'b.py' && r.name === 'wrapper'), JSON.stringify(callers));
    const preview = await symbolReferences(dir, { path: 'a.py', line: 1, column: 5, content: text, operation: 'rename', newName: 'welcome' });
    assert.deepEqual(preview.files.map((file) => file.path).sort(), ['a.py', 'b.py']);
    await applySymbolRename(dir, { previewId: preview.previewId });
    assert.match(await fs.readFile(path.join(dir, 'b.py'), 'utf8'), /welcome\("one"\)/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports when the C# language server is not installed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-cs-references-'));
  const oldPath = process.env.PATH;
  try {
    const text = 'class C { void Run() {} }\n';
    await fs.writeFile(path.join(dir, 'a.cs'), text);
    process.env.PATH = '';
    await assert.rejects(symbolReferences(dir, { path: 'a.cs', line: 1, column: 16, content: text }), /csharp-ls on PATH/);
  } finally {
    process.env.PATH = oldPath;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
