import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods } from '../src/repo.js';

test('blame can trace copied lines and skip formatting revisions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-blame-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const text = 'const somethingVeryLongAndUnique = "a rather distinctive example line";\n';
    await fs.writeFile(path.join(dir, 'a.js'), text);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'original']);
    const original = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'b.js'), text);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'copy']);
    const copy = await repoMethods.blame(dir, { path: 'b.js', detectCopies: true });
    assert.equal(copy.lines[0].sha, original);
    assert.equal(copy.lines[0].filename, 'a.js');
    await fs.writeFile(path.join(dir, 'a.js'), 'const  somethingVeryLongAndUnique = "a rather distinctive example line";\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'format']);
    const formatting = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const without = await repoMethods.blame(dir, { path: 'a.js' });
    const whitespace = await repoMethods.blame(dir, { path: 'a.js', ignoreWs: true });
    assert.equal(without.lines[0].sha, formatting);
    assert.equal(whitespace.lines[0].sha, original);
    await fs.writeFile(path.join(dir, '.git-blame-ignore-revs'), `${formatting}\n`);
    const ignored = await repoMethods.blame(dir, { path: 'a.js', ignoreRevs: true });
    assert.equal(ignored.lines[0].sha, original);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
