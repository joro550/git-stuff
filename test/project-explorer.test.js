import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { angularDeclarations, angularExplorer, dependencyGraph } from '../src/project-explorer.js';

test('Angular declarations skip absent or dynamic decorator metadata without stopping the scan', () => {
  const source = `import { Component, Directive, Pipe } from '@angular/core';
@Directive() class EmptyDirective {}
@Component() class EmptyComponent {}
@Pipe() class EmptyPipe {}
@Component(metadata) class DynamicComponent {}
@Component({ selector: 'app-card' }) class Card {}
`;
  const notices = [];
  const declarations = angularDeclarations('components.ts', source, notices);
  assert.deepEqual(declarations.map((item) => item.name), ['Card']);
  assert.equal(notices.length, 4);
  assert.ok(notices.every((notice) => notice.includes('metadata is not a static object')));
});

test('dependency graph finds relative importers and cycles at the selected revision', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-graph-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const a = "import { b } from './b.js';\nexport const a = b;\n";
    const b = "import { a } from './a';\nexport const b = a;\n";
    await fs.writeFile(path.join(dir, 'a.ts'), a);
    await fs.writeFile(path.join(dir, 'b.ts'), b);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'b.ts'), 'export const b = 1;\n');
    const current = await dependencyGraph(dir, { rev: 'WORKTREE', path: 'a.ts', content: a });
    assert.deepEqual(current.imports, ['b.ts']);
    assert.deepEqual(current.cycles, []);
    const old = await dependencyGraph(dir, { rev: head, path: 'a.ts', content: a });
    assert.deepEqual(old.importers, ['b.ts']);
    assert.ok(old.cycles.some((cycle) => cycle.join(',') === 'a.ts,b.ts,a.ts'));
    const summary = await dependencyGraph(dir, { rev: head, path: 'a.ts', content: a, paths: ['a.ts', 'missing.ts'] });
    assert.deepEqual(summary.files, [
      { path: 'a.ts', scanned: true, importers: 1, cycles: 1 },
      { path: 'missing.ts', scanned: false, importers: null, cycles: null },
    ]);
    await assert.rejects(dependencyGraph(dir, { rev: head, path: 'a.ts', content: 'stale' }), /changed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Angular explorer maps components, templates, styles and static template uses', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-angular-explorer-'));
  try {
    await git(dir, ['init', '-q']);
    const component = `import { Component as C } from '@angular/core';
import { state } from './state';
@C({ selector: 'app-card', templateUrl: './card.html', styleUrls: ['./card.css'] })
export class Card {}
`;
    const template = '<div>Card</div>\n';
    await fs.writeFile(path.join(dir, 'card.ts'), component);
    await fs.writeFile(path.join(dir, 'card.html'), template);
    await fs.writeFile(path.join(dir, 'card.css'), '');
    await fs.writeFile(path.join(dir, 'state.ts'), 'export const state = 1;\n');
    await fs.writeFile(path.join(dir, 'app.html'), '<main>\n<app-card></app-card>\n</main>\n');
    const result = await angularExplorer(dir, { rev: 'WORKTREE', path: 'card.ts', content: component });
    assert.equal(result.targets[0].name, 'Card');
    assert.equal(result.targets[0].templatePath, 'card.html');
    assert.deepEqual(result.targets[0].styles, [{ path: 'card.css', available: true }]);
    assert.deepEqual(result.targets[0].imports, ['state.ts']);
    assert.ok(result.usage.some((item) => item.path === 'app.html' && item.line === 2));
    const fromTemplate = await angularExplorer(dir, { rev: 'WORKTREE', path: 'card.html', content: template });
    assert.equal(fromTemplate.targets[0].path, 'card.ts');
    await assert.rejects(angularExplorer(dir, { rev: 'WORKTREE', path: 'card.ts', content: 'stale' }), /changed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
