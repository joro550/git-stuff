import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewProgressKey, loadReviewProgress, saveReviewProgress } from '../web/src/lib/review-progress.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods } from '../src/repo.js';

test('review progress resumes only for the same verified diff', () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const data = { pr: { number: 2, sha: 'head' }, forge: { apiUrl: 'https://example.test', repo: 'a/b' }, diffHeadSha: 'head', baseMatches: true };
  const files = [{ path: 'a.js' }, { path: 'b.js' }];
  const key = reviewProgressKey('repo', data, 'base');
  saveReviewProgress(storage, key, ['a.js', 'removed.js'], 'b.js');
  assert.deepEqual(loadReviewProgress(storage, key, files), { reviewed: ['a.js'], last: 'b.js' });
  const updated = { ...data, pr: { ...data.pr, sha: 'new-head' }, diffHeadSha: 'new-head' };
  assert.deepEqual(loadReviewProgress(storage, reviewProgressKey('repo', updated, 'base'), files), { reviewed: [], last: null });
  assert.notEqual(reviewProgressKey('repo', data, 'new-base'), key);
  assert.equal(reviewProgressKey('repo', { ...data, diffHeadSha: 'stale' }, 'base'), null);
  assert.equal(reviewProgressKey('repo', { ...data, baseMatches: false }, 'base'), null);
});

test('review updates compare revisions directly even after a force push', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-review-update-'));
  try {
    const g = (...args) => git(dir, args);
    await g('init', '-q', '-b', 'main');
    await g('config', 'user.name', 'T');
    await g('config', 'user.email', 't@example.test');
    await fs.writeFile(path.join(dir, 'base.txt'), 'base\n');
    await g('add', '.');
    await g('commit', '-qm', 'base');
    await g('branch', 'other');
    await fs.writeFile(path.join(dir, 'old.txt'), 'old\n');
    await g('add', '.');
    await g('commit', '-qm', 'old revision');
    const old = (await g('rev-parse', 'HEAD')).stdout.trim();
    await g('switch', '-q', 'other');
    await fs.writeFile(path.join(dir, 'new.txt'), 'new\n');
    await g('add', '.');
    await g('commit', '-qm', 'new revision');
    const head = (await g('rev-parse', 'HEAD')).stdout.trim();
    const direct = await repoMethods.compare(dir, { base: old, head, direct: true });
    assert.deepEqual(direct.files.map((file) => file.path).sort(), ['new.txt', 'old.txt']);
    const standard = await repoMethods.compare(dir, { base: old, head });
    assert.deepEqual(standard.files.map((file) => file.path), ['new.txt']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
