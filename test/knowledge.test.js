import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { codeKnowledge } from '../src/knowledge.js';

test('knowledge counts blamed lines and historical commits, excluding binary files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-knowledge-'));
  try {
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'user.name', 'Alice']);
    await git(dir, ['config', 'user.email', 'alice@example.test']);
    await fs.mkdir(path.join(dir, 'folder'));
    await fs.writeFile(path.join(dir, 'folder', 'a.txt'), 'alice\nold\n');
    await fs.writeFile(path.join(dir, 'folder', 'image.bin'), Buffer.from([0, 1, 2]));
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'first']);
    await git(dir, ['config', 'user.name', 'Bob']);
    await git(dir, ['config', 'user.email', 'bob@example.test']);
    await fs.writeFile(path.join(dir, 'folder', 'a.txt'), 'alice\nbob\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'second']);
    const result = await codeKnowledge(dir, { path: 'folder', rev: 'HEAD' });
    assert.equal(result.analyzed, 1);
    assert.deepEqual(result.skipped.map((f) => f.reason), ['Binary file']);
    assert.deepEqual(Object.fromEntries(result.contributors.map((p) => [p.id, [p.lines, p.commits]])), {
      'alice@example.test': [1, 1], 'bob@example.test': [1, 1],
    });
    assert.equal((await codeKnowledge(dir, { path: 'folder/a.txt', rev: 'WORKTREE' })).analyzed, 1);
    await assert.rejects(codeKnowledge(dir, { path: '../outside' }), /Invalid repository path/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
