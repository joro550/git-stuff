import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { prImpactMap } from '../src/pr-impact-map.js';
import { createServer } from '../src/server.js';

test('maps import evidence, Angular components, routes and tests at the PR head', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-pr-map-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'service.ts'), 'export const value = 1;\n');
    await fs.writeFile(path.join(dir, 'card.ts'), "import { Component, Directive } from '@angular/core';\nimport { value } from './service';\n@Component({ selector: 'app-card', template: '' })\nexport class Card { value = value; }\n@Directive()\nexport class EmptyDirective {}\n");
    await fs.writeFile(path.join(dir, 'app.routes.ts'), "import { Routes } from '@angular/router';\nimport { Card } from './card';\nexport const routes: Routes = [{ path: 'shop', component: Card }];\n");
    await fs.writeFile(path.join(dir, 'service.test.ts'), "import { value } from './service';\nconsole.log(value);\n");
    await fs.writeFile(path.join(dir, 'service.spec.ts'), 'export const fixture = 1;\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'base']);
    const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'service.ts'), 'export const value = 2;\n');
    await git(dir, ['commit', '-qam', 'change service']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'card.ts'), 'uncommitted edit must not influence the map');
    const result = await prImpactMap(dir, { head, base });
    const card = result.importers.find((item) => item.path === 'card.ts');
    assert.equal(card.source, 'service.ts');
    assert.deepEqual(card.chain, [{ path: 'card.ts', line: 2, imports: 'service.ts' }]);
    assert.equal(result.importers.find((item) => item.path === 'app.routes.ts').chain.length, 2);
    assert.ok(result.components.some((item) => item.path === 'card.ts' && item.name === 'Card' && item.line === 3));
    assert.ok(result.notices.some((notice) => notice.includes('unsupported metadata')));
    assert.ok(result.routes.some((item) => item.name === 'shop' && item.path === 'app.routes.ts' && item.via === 'card.ts'));
    assert.ok(result.tests.some((item) => item.path === 'service.test.ts' && item.reason === 'imports affected code'));
    assert.ok(result.tests.some((item) => item.path === 'service.spec.ts' && item.reason === 'matching file name' && item.source === 'service.ts'));
    assert.equal(result.head, head);
    assert.equal(result.mergeBase, base);
    await assert.rejects(prImpactMap(dir, { head: 'HEAD', base }), /Exact PR/);
    const server = createServer({ initialRepo: dir });
    try {
      const port = await server.listen(0);
      const url = `http://127.0.0.1:${port}`;
      const html = await (await fetch(url)).text();
      const token = html.match(/name="gitstuff-token" content="([^"]+)"/)[1];
      const response = await fetch(`${url}/api/prImpactMap`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
        body: JSON.stringify({ repo: dir, head, base }),
      });
      const payload = await response.json();
      assert.equal(payload.ok, true);
      assert.equal(payload.data.head, head);
      assert.ok(payload.data.components.some((item) => item.name === 'Card'));
    } finally {
      server.server.closeAllConnections();
      await new Promise((resolve) => server.server.close(resolve));
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('bounds source count and import depth and reports omitted analysis', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-pr-map-limits-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    for (let i = 0; i < 21; i++) await fs.writeFile(path.join(dir, `source${String(i).padStart(2, '0')}.ts`), 'export const value = 1;\n');
    let previous = 'source00';
    for (let i = 1; i <= 5; i++) {
      await fs.writeFile(path.join(dir, `level${i}.ts`), `import { value } from './${previous}';\nexport { value };\n`);
      previous = `level${i}`;
    }
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'base']);
    const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    for (let i = 0; i < 21; i++) await fs.writeFile(path.join(dir, `source${String(i).padStart(2, '0')}.ts`), 'export const value = 2;\n');
    await git(dir, ['commit', '-qam', 'change']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const result = await prImpactMap(dir, { head, base });
    assert.ok(result.importers.some((item) => item.path === 'level4.ts' && item.chain.length === 4));
    assert.ok(!result.importers.some((item) => item.path === 'level5.ts'));
    assert.ok(result.notices.some((notice) => notice.includes('first 20')));
    assert.ok(result.notices.some((notice) => notice.includes('4 dependency levels')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('links changed Angular templates and styles to components and routes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-pr-map-angular-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'card.ts'), "import { Component } from '@angular/core';\n@Component({ selector: 'app-card', templateUrl: './card.html', styleUrls: ['./card.css'] })\nexport class Card {}\n");
    await fs.writeFile(path.join(dir, 'card.html'), '<p>before</p>\n');
    await fs.writeFile(path.join(dir, 'card.css'), 'p { color: red; }\n');
    await fs.writeFile(path.join(dir, 'routes.ts'), "import { Routes } from '@angular/router';\nimport { Card } from './card';\nexport const routes: Routes = [{ path: 'shop', component: Card }];\n");
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'base']);
    const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'card.html'), '<p>after</p>\n');
    await git(dir, ['commit', '-qam', 'change template']);
    const templateHead = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const template = await prImpactMap(dir, { head: templateHead, base });
    const card = template.components.find((item) => item.name === 'Card');
    assert.equal(card.source, 'card.html');
    assert.deepEqual(card.chain[0], { path: 'card.ts', line: 2, imports: 'card.html', kind: 'template' });
    assert.ok(template.routes.some((item) => item.name === 'shop' && item.source === 'card.html'));
    await fs.writeFile(path.join(dir, 'card.css'), 'p { color: blue; }\n');
    await git(dir, ['commit', '-qam', 'change style']);
    const styleHead = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const style = await prImpactMap(dir, { head: styleHead, base: templateHead });
    assert.equal(style.components.find((item) => item.name === 'Card').chain[0].kind, 'style');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('uses base evidence for removed files and reports unsupported changes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-pr-map-removed-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'removed.ts'), 'export const old = 1;\n');
    await fs.writeFile(path.join(dir, 'consumer.ts'), "import { old } from './removed';\nconsole.log(old);\n");
    await fs.writeFile(path.join(dir, 'notes.txt'), 'before\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'base']);
    const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.unlink(path.join(dir, 'removed.ts'));
    await fs.writeFile(path.join(dir, 'notes.txt'), 'after\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-qm', 'remove']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const result = await prImpactMap(dir, { head, base });
    const consumer = result.importers.find((item) => item.path === 'consumer.ts');
    assert.equal(consumer.revision, base);
    assert.equal(consumer.source, 'removed.ts');
    assert.equal(consumer.chain[0].line, 1);
    assert.ok(result.notices.some((notice) => notice.includes('unsupported types')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
