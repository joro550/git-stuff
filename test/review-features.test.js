import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewDraftKey, loadReviewDrafts, saveReviewDrafts, suggestionBody, publishReviewDrafts } from '../web/src/lib/review-drafts.js';
import { reviewDependencies } from '../web/src/lib/review-dependencies.js';
import { loadReviewFilters, saveReviewFilters } from '../web/src/lib/review-filters.js';

test('drafts persist per repository and PR and suggestions use provider syntax', () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  const forge = { apiUrl: 'https://example.test', repo: 'a/b' };
  const key = reviewDraftKey('repo', forge, 1);
  saveReviewDrafts(storage, key, [{ id: '1', body: 'comment' }]);
  assert.deepEqual(loadReviewDrafts(storage, key), [{ id: '1', body: 'comment' }]);
  assert.deepEqual(loadReviewDrafts(storage, reviewDraftKey('repo', forge, 2)), []);
  saveReviewDrafts(storage, key, []);
  assert.equal(values.has(key), false);
  assert.equal(suggestionBody('fix', 'new line', 'gitlab'), 'fix\n\n```suggestion:-0+0\nnew line\n```');
  assert.equal(suggestionBody('', 'new line', 'github'), '```suggestion\nnew line\n```');
  assert.throws(() => suggestionBody('', '```\nbad', 'github'), /backticks/);
});

test('draft submission preserves remaining comments after a partial failure', async () => {
  const drafts = [{ id: 1 }, { id: 2 }, { id: 3 }];
  let saved = drafts;
  await assert.rejects(publishReviewDrafts(drafts, {
    post: async (draft) => { if (draft.id === 2) throw new Error('host rejected comment'); },
    save: (next) => { saved = next; },
    onChange: () => {},
  }), /1 comment\(s\) posted.*host rejected comment/);
  assert.deepEqual(saved, drafts.slice(1));
  await assert.rejects(publishReviewDrafts(drafts, {
    post: async () => {},
    save: () => { throw new Error('storage unavailable'); },
    onChange: () => {},
  }), /1 comment\(s\) posted.*Check the host before retrying/);
});

test('dependency view orders parents before children and handles cycles and ambiguous branches', () => {
  const prs = [
    { number: 2, head: 'child', base: 'parent' },
    { number: 1, head: 'parent', base: 'main' },
    { number: 3, head: 'cycle-a', base: 'cycle-b' },
    { number: 4, head: 'cycle-b', base: 'cycle-a' },
    { number: 5, head: 'parent', base: 'other' },
  ];
  assert.equal(reviewDependencies(prs).find((row) => row.pr.number === 2).parent, null);
  const rows = reviewDependencies(prs.filter((pr) => pr.number !== 5));
  assert.deepEqual(rows.slice(0, 2).map((row) => [row.pr.number, row.depth]), [[1, 0], [2, 1]]);
  assert.equal(rows.filter((row) => row.cycle).length, 2);
});

test('named review filters preserve scope and reject corrupt saved data', () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  const filters = [{ name: 'Failed inbox', query: 'alice', state: 'open', failedOnly: true, inbox: true }];
  saveReviewFilters(storage, filters);
  assert.deepEqual(loadReviewFilters(storage), filters);
  saveReviewFilters(storage, [filters[0], { ...filters[0], name: 'failed inbox' }]);
  assert.throws(() => loadReviewFilters(storage), /Duplicate/);
});
