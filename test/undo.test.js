import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods as m } from '../src/repo.js';
import { withUndo } from '../src/undo.js';
import { createServer } from '../src/server.js';

let dir;
const g = async (...args) => (await git(dir, args)).stdout.trim();
const write = (f, c) => fs.writeFileSync(path.join(dir, f), c);
const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
/** Call an RPC method the way the server does (records undo entries). */
const run = async (method, params = {}) => (await withUndo(dir, method, params, () => m[method](dir, params))).undo;
const undo = (p = {}) => m.undo(dir, p);
const status = async () => g('status', '--porcelain', '--untracked-files=all');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-undo-'));
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'T']);
  await git(dir, ['config', 'user.email', 't@t']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  write('a.txt', 'one\n');
  await g('add', '-A');
  await g('commit', '-q', '-m', 'first');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('activity and undo RPCs record, report and undo server operations', async () => {
  const app = createServer({ initialRepo: dir });
  const port = await app.listen(0);
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const call = async (method, params = {}) => (await fetch(`${root}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
      body: JSON.stringify({ repo: dir, ...params }),
    })).json();

    write('a.txt', 'edited\n');
    const stage = await call('stage', { paths: ['a.txt'] });
    assert.equal(stage.ok, true);
    assert.equal(stage.undo.label, 'Stage a.txt');
    const list = await call('undoList');
    assert.equal(list.data.entries[0].id, stage.undo.id);
    assert.equal((await call('overview')).data.undo.count, 1);
    write('a.txt', 'changed after staging\n');
    const stale = await call('undo', { id: stage.undo.id });
    assert.equal(stale.ok, false);
    assert.equal(stale.stale, true);
    write('a.txt', 'edited\n');
    assert.equal((await call('undo', { id: stage.undo.id })).ok, true);
    assert.equal((await git(dir, ['status', '--porcelain', '--untracked-files=all'])).stdout, ' M a.txt\n');
    assert.equal((await call('undoClear')).ok, true);
    assert.deepEqual((await call('undoList')).data.entries, []);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('undo a commit: branch moves back and the changes are staged again', async () => {
  write('a.txt', 'two\n');
  await run('stage', { paths: ['a.txt'] });
  const u = await run('commit', { message: 'second' });
  assert.equal(u.label, 'Commit “second”');
  assert.equal((await m.overview(dir)).undo.label, 'Commit “second”');
  await undo();
  assert.equal(await g('log', '-1', '--format=%s'), 'first');
  assert.equal(await status(), 'M  a.txt');
  // ...and undoing the staging puts the change back in the work tree only.
  await undo();
  assert.equal(await status(), 'M a.txt');
  assert.equal(read('a.txt'), 'two\n');
  await assert.rejects(undo(), /Nothing to undo/);
});

test('undo a hard reset brings back the commit and the uncommitted edits', async () => {
  write('a.txt', 'two\n');
  await g('commit', '-qam', 'second');
  write('a.txt', 'dirty edit\n');
  await run('reset', { ref: 'HEAD~1', mode: 'hard' });
  assert.equal(read('a.txt'), 'one\n');
  await undo();
  assert.equal(await g('log', '-1', '--format=%s'), 'second');
  assert.equal(read('a.txt'), 'dirty edit\n');
});

test('undo branch delete, rename and create (including stack parent config)', async () => {
  await run('createBranch', { name: 'feat', checkout: true });
  write('f.txt', 'f\n');
  await g('add', '-A');
  await g('commit', '-qm', 'feat work');
  const featSha = await g('rev-parse', 'feat');
  await g('switch', '-q', 'main');

  await run('deleteBranch', { names: ['feat'], force: true });
  assert.equal((await git(dir, ['rev-parse', '-q', '--verify', 'refs/heads/feat'], { allowFail: true })).code, 1);
  await undo();
  assert.equal(await g('rev-parse', 'feat'), featSha);
  assert.equal(await g('config', 'branch.feat.gitstuff-parent'), 'main', 'stack parent restored');

  await run('renameBranch', { oldName: 'feat', newName: 'feature' });
  await undo();
  assert.equal(await g('rev-parse', 'feat'), featSha);
  assert.equal((await git(dir, ['rev-parse', '-q', '--verify', 'refs/heads/feature'], { allowFail: true })).code, 1);

  // Undoing the original "create branch" would delete a commit made on it since, so it asks first.
  await assert.rejects(undo(), /feat has moved since/);
  await undo({ force: true });
  assert.equal((await git(dir, ['rev-parse', '-q', '--verify', 'refs/heads/feat'], { allowFail: true })).code, 1);
  assert.equal(await g('branch', '--show-current'), 'main');
});

test('undo a branch switch carries uncommitted changes back', async () => {
  await g('branch', 'other');
  write('a.txt', 'local edit\n');
  await run('checkout', { ref: 'other' });
  assert.equal(await g('branch', '--show-current'), 'other');
  await undo();
  assert.equal(await g('branch', '--show-current'), 'main');
  assert.equal(read('a.txt'), 'local edit\n');
});

test('undo stash save (with untracked files), pop and drop', async () => {
  write('a.txt', 'edited\n');
  write('new.txt', 'untracked\n');
  await run('stashSave', { untracked: true, message: 'wip' });
  assert.equal(await status(), '');
  await undo();
  assert.equal(read('a.txt'), 'edited\n');
  assert.equal(read('new.txt'), 'untracked\n');
  assert.equal(await g('stash', 'list'), '');

  await g('stash', 'push', '-q', '-u', '-m', 'saved');
  await run('stashApply', { ref: 'stash@{0}', pop: true });
  assert.equal(read('new.txt'), 'untracked\n');
  await undo();
  assert.equal(await status(), '', 'popped changes removed again');
  assert.match(await g('stash', 'list'), /saved/);

  await run('stashDrop', { ref: 'stash@{0}' });
  assert.equal(await g('stash', 'list'), '');
  await undo();
  assert.match(await g('stash', 'list'), /saved/);
});

test('undo discard restores tracked edits and deleted untracked files', async () => {
  write('a.txt', 'precious\n');
  write('scratch.txt', 'notes\n');
  await run('discard', { paths: ['a.txt', 'scratch.txt'], untracked: ['scratch.txt'] });
  assert.equal(read('a.txt'), 'one\n');
  assert.equal(read('scratch.txt'), null);
  await undo();
  assert.equal(read('a.txt'), 'precious\n');
  assert.equal(read('scratch.txt'), 'notes\n');
});

test('undo staging and unstaging a brand-new file', async () => {
  write('n.txt', 'new\n');
  await run('stage', { paths: ['n.txt'] });
  assert.equal(await status(), 'A  n.txt');
  await run('unstage', { paths: ['n.txt'] });
  assert.equal(await status(), '?? n.txt');
  await undo();
  assert.equal(await status(), 'A  n.txt');
  await undo();
  assert.equal(await status(), '?? n.txt');
  assert.equal(read('n.txt'), 'new\n');
});

test('undo a stack sync puts every branch and the stack bookkeeping back', async () => {
  await m.createBranch(dir, { name: 'b1', checkout: true });
  write('b1.txt', '1\n');
  await g('add', '-A');
  await g('commit', '-qm', 'b1');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  write('b2.txt', '2\n');
  await g('add', '-A');
  await g('commit', '-qm', 'b2');
  await g('switch', '-q', 'main');
  write('a.txt', 'main 2\n');
  await g('commit', '-qam', 'main 2');
  const before = { b1: await g('rev-parse', 'b1'), b2: await g('rev-parse', 'b2'), base: await g('config', 'branch.b2.gitstuff-base') };
  await run('stackSync', { branch: 'main' });
  assert.notEqual(await g('rev-parse', 'b1'), before.b1);
  await undo();
  assert.equal(await g('rev-parse', 'b1'), before.b1);
  assert.equal(await g('rev-parse', 'b2'), before.b2);
  assert.equal(await g('config', 'branch.b2.gitstuff-base'), before.base);
  assert.equal(await g('branch', '--show-current'), 'main');
});

test('refuses to undo when things moved on, unless forced; conflicted merges are not recorded', async () => {
  write('a.txt', 'two\n');
  await g('add', '-A');
  await run('commit', { message: 'second' });
  write('a.txt', 'three\n');
  await g('commit', '-qam', 'made outside gitstuff');
  await assert.rejects(undo(), (err) => err.stale && /has moved since/.test(err.message));
  await undo({ force: true });
  assert.equal(await g('log', '-1', '--format=%s'), 'first');

  await g('reset', '-q', '--hard');
  await g('switch', '-q', '-c', 'side');
  write('a.txt', 'side\n');
  await g('commit', '-qam', 'side');
  await g('switch', '-q', 'main');
  write('a.txt', 'main\n');
  await g('commit', '-qam', 'main change');
  const count = (await m.undoList(dir)).entries.length;
  const r = await m.merge(dir, { ref: 'side' });
  assert.equal(r.conflicts, true);
  await withUndo(dir, 'merge', { ref: 'side' }, async () => r);
  assert.equal((await m.undoList(dir)).entries.length, count);
  await assert.rejects(undo(), /in progress/);
});
