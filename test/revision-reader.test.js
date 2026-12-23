import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { revisionReader } from '../src/revision-reader.js';

test('reads bounded revision contents and rejects paths outside the repository', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-revision-reader-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-revision-outside-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'file.txt'), 'original');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    const revision = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'file.txt'), 'changed');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
    await fs.symlink(outside, path.join(dir, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
    const worktree = await revisionReader(dir, 'WORKTREE');
    const historical = await revisionReader(dir, revision);
    assert.equal((await worktree.read('file.txt', 10)).toString(), 'changed');
    assert.equal((await historical.read('file.txt', 10)).toString(), 'original');
    assert.equal(await worktree.read('missing.txt', 10), null);
    assert.equal(await historical.read('missing.txt', 10), null);
    await assert.rejects(worktree.read('outside-link/secret.txt', 100), /inside the repository/);
    await assert.rejects(worktree.read('../secret.txt', 100), /inside the repository/);
    await assert.rejects(historical.read('file.txt', 3), /limit/);
    await assert.rejects(worktree.read('file.txt', 3), /limit/);
  } finally {
    await fs.rm(path.join(dir, 'outside-link'), { force: true });
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});
