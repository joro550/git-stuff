import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewProgressKey, loadReviewProgress, saveReviewProgress } from '../web/src/lib/review-progress.js';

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
