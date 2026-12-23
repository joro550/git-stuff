import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { packageVersions } from '../src/package-versions.js';

test('compares workspace declarations against npm lockfile resolutions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-package-versions-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.mkdir(path.join(dir, 'packages', 'app'), { recursive: true });
    const manifest = JSON.stringify({ dependencies: {
      alpha: '^1.0.0', bad: '^2.0.0', missing: '^1.0.0', alias: 'npm:alpha@^1.0.0', local: 'file:../local',
    } });
    const lock = JSON.stringify({ lockfileVersion: 3, packages: {
      '': {}, 'packages/app': { dependencies: { alpha: '^0.9.0' } },
      'node_modules/alpha': { version: '1.2.0' }, 'node_modules/bad': { version: '3.0.0' },
      'node_modules/alias': { version: '1.1.0' }, 'node_modules/local': { link: true, resolved: 'packages/local' },
      'packages/local': { version: '4.0.0' },
    } });
    await fs.writeFile(path.join(dir, 'packages', 'app', 'package.json'), manifest);
    await fs.writeFile(path.join(dir, 'package-lock.json'), lock);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'lock']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const params = { path: 'packages/app/package.json', content: manifest };
    const result = await packageVersions(dir, { ...params, rev: head });
    const byName = Object.fromEntries(result.dependencies.map((item) => [item.name, item]));
    assert.equal(result.lock, 'package-lock.json');
    assert.equal(byName.alpha.status, 'satisfied');
    assert.equal(byName.alpha.recorded, '^0.9.0');
    assert.equal(byName.bad.status, 'mismatch');
    assert.equal(byName.missing.status, 'missing');
    assert.equal(byName.alias.status, 'satisfied');
    assert.equal(byName.local.status, 'unknown');
    assert.equal(byName.local.version, '4.0.0');
    await assert.rejects(packageVersions(dir, { ...params, content: 'old' }), /changed/);
    await assert.rejects(packageVersions(dir, { path: '../package.json', content: '' }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('compares v1 lockfiles and reports workspace results as unknown', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-package-v1-'));
  try {
    await git(dir, ['init', '-q']);
    await fs.mkdir(path.join(dir, 'packages', 'app'), { recursive: true });
    const manifest = JSON.stringify({ dependencies: { alpha: '^1.0.0' } });
    await fs.writeFile(path.join(dir, 'package.json'), manifest);
    await fs.writeFile(path.join(dir, 'packages', 'app', 'package.json'), manifest);
    await fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 1, dependencies: { alpha: { version: '1.2.0' } } }));
    const root = await packageVersions(dir, { path: 'package.json', content: manifest });
    const workspace = await packageVersions(dir, { path: 'packages/app/package.json', content: manifest });
    assert.equal(root.dependencies[0].status, 'satisfied');
    assert.equal(workspace.dependencies[0].status, 'unknown');
    assert.match(workspace.notices[0], /do not provide workspace/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
