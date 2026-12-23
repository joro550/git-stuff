import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { cachedInspection } from '../web/src/lib/inspection-cache.js';

globalThis.crypto ||= webcrypto;

function storage() {
  const entries = new Map();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  };
}

test('inspection cache respects content, revision, repository and explicit refresh', async () => {
  const store = storage();
  let calls = 0;
  const options = {
    storage: store, repo: 'one', revision: 'WORKTREE', path: 'a.ts', content: 'first',
    load: async () => ({ value: ++calls }),
  };
  assert.equal((await cachedInspection(options)).result.value, 1);
  const cached = await cachedInspection(options);
  assert.equal(cached.result.value, 1);
  assert.equal(cached.cached, true);
  assert.equal((await cachedInspection({ ...options, content: 'changed' })).result.value, 2);
  assert.equal((await cachedInspection({ ...options, revision: 'HEAD' })).result.value, 3);
  assert.equal((await cachedInspection({ ...options, repo: 'two' })).result.value, 4);
  assert.equal((await cachedInspection({ ...options, content: 'changed', force: true })).result.value, 5);
  assert.equal((await cachedInspection({ ...options, content: 'changed' })).result.value, 5);
});

test('concurrent inspections share work, while refresh supersedes an older result', async () => {
  const store = storage();
  let resolveFirst;
  let calls = 0;
  const options = {
    storage: store, repo: 'parallel', revision: 'WORKTREE', path: 'a.ts', content: 'text',
    load: () => { calls++; return new Promise((resolve) => { resolveFirst = resolve; }); },
  };
  const first = cachedInspection(options);
  while (!resolveFirst) await new Promise((resolve) => setTimeout(resolve, 0));
  const second = cachedInspection(options);
  const refreshed = await cachedInspection({ ...options, force: true, load: async () => ({ value: 'new' }) });
  resolveFirst({ value: 'old' });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(refreshed.result.value, 'new');
  assert.equal((await cachedInspection(options)).result.value, 'new');
});

test('storage failures are reported without suppressing the inspection result', async () => {
  const result = await cachedInspection({
    storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); } },
    repo: 'blocked', revision: 'HEAD', path: 'a.ts', content: '',
    load: async () => ({ symbols: [] }),
  });

  assert.deepEqual(result.result, { symbols: [] });
  assert.match(result.warning, /full/);
});

test('a failed manual refresh does not silently reuse the old cache entry', async () => {
  const store = storage();
  const options = {
    storage: store, repo: 'refresh-error', revision: 'HEAD', path: 'a.ts', content: 'text',
    load: async () => ({ value: 'old' }),
  };
  await cachedInspection(options);
  await assert.rejects(cachedInspection({ ...options, force: true, load: async () => { throw new Error('server failed'); } }), /server failed/);
  const next = await cachedInspection({ ...options, load: async () => ({ value: 'new' }) });
  assert.equal(next.cached, false);
  assert.equal(next.result.value, 'new');
});
