import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods as m } from '../src/repo.js';
import { readStackConfig } from '../src/stack.js';
import { createServer } from '../src/server.js';

let dir;
const g = async (...args) => (await git(dir, args)).stdout.trim();
const write = (f, c) => fs.writeFileSync(path.join(dir, f), c);
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
async function commit(file, content, msg) {
  write(file, content);
  await g('add', '-A');
  await g('commit', '-q', '-m', msg);
}
const subjects = async (range) => (await g('log', '--format=%s', range)).split('\n').filter(Boolean);
const contains = async (a, b) => (await git(dir, ['merge-base', '--is-ancestor', a, b], { allowFail: true })).code === 0;

/** main -> b1 -> b2 */
async function makeStack() {
  await commit('base.txt', 'base\n', 'main 1');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('one.txt', 'one\n', 'b1 work');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await commit('two.txt', 'two\n', 'b2 work');
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-stack-'));
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'T']);
  await git(dir, ['config', 'user.email', 't@t']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('creating a branch off a local branch records the parent; stacks() builds the tree', async () => {
  await makeStack();
  const s = await m.stacks(dir);
  assert.equal(s.stacks.length, 1);
  const [main] = s.stacks;
  assert.equal(main.name, 'main');
  assert.equal(main.children[0].name, 'b1');
  assert.equal(main.children[0].children[0].name, 'b2');
  assert.equal(main.children[0].own, 1);
  assert.equal(main.children[0].upToDate, true);
  assert.deepEqual(s.untracked, []);
});

test('stack and module RPCs are registered and branch creation can opt out', async () => {
  await commit('base.txt', 'base\n', 'main');
  await m.createBranch(dir, { name: 'loose', stack: false });
  const app = createServer({ initialRepo: dir });
  const port = await app.listen(0);
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const response = await fetch(`${root}/api/stacks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
      body: JSON.stringify({ repo: dir }),
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(result.data.stacks, []);
    assert.ok(result.data.untracked.includes('loose'));
    for (const method of ['submodules', 'lfsInfo']) {
      const response = await fetch(`${root}/api/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
        body: JSON.stringify({ repo: dir }),
      });
      assert.equal(response.status, 200, method);
      assert.equal((await response.json()).ok, true, method);
    }
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('failed branch deletion restores child stack metadata', async () => {
  await makeStack();
  await g('switch', '-q', 'main');
  const before = await readStackConfig(dir);
  await assert.rejects(m.deleteBranch(dir, { name: 'b1' }));
  assert.deepEqual(await readStackConfig(dir), before);
});

test('sync pulls new parent commits up the whole stack and returns to the original branch', async () => {
  await makeStack();
  await g('switch', '-q', 'main');
  await commit('base.txt', 'base v2\n', 'main 2');
  await g('switch', '-q', 'b2');
  write('scratch.txt', 'uncommitted\n'); // dirty work tree must survive

  const st = await m.stacks(dir);
  assert.equal(st.stacks[0].children[0].upToDate, false);
  assert.equal(st.stacks[0].children[0].behindParent, 1);

  const r = await m.stackSync(dir, { branch: 'main' });
  assert.deepEqual(r.done, ['b1', 'b2']);
  assert.ok(await contains('main', 'b1'));
  assert.ok(await contains('b1', 'b2'));
  assert.deepEqual(await subjects('main..b2'), ['b2 work', 'b1 work']);
  assert.equal(await g('branch', '--show-current'), 'b2');
  assert.equal(read('scratch.txt'), 'uncommitted\n');
  assert.equal(read('base.txt'), 'base v2\n');
});

test('rewriting a parent (amend) does not duplicate its old commits in children', async () => {
  await makeStack();
  await g('switch', '-q', 'b1');
  await commit('one.txt', 'one amended\n', 'b1 extra');
  await g('reset', '-q', '--soft', 'HEAD~2');
  await g('commit', '-q', '-m', 'b1 rewritten'); // b1 history rewritten: old "b1 work" no longer exists in b1

  const r = await m.stackSync(dir, { branch: 'b1' });
  assert.deepEqual(r.done, ['b2']);
  assert.deepEqual(await subjects('main..b2'), ['b2 work', 'b1 rewritten']);
  assert.equal((await g('show', 'b2:one.txt')), 'one amended');
});

test('conflicts pause the sync; resume finishes the rest of the stack', async () => {
  await commit('f.txt', 'start\n', 'main 1');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('f.txt', 'b1 change\n', 'b1 edits f');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await commit('g.txt', 'b2\n', 'b2 work');
  await g('switch', '-q', 'main');
  await commit('f.txt', 'main change\n', 'main edits f');

  const r = await m.stackSync(dir, { branch: 'main' });
  assert.equal(r.stopped, true);
  assert.equal(r.branch, 'b1');
  assert.deepEqual(r.remaining, ['b2']);
  const ov = await m.overview(dir);
  assert.equal(ov.state.op, 'rebase');
  assert.equal(ov.stack.sync.branch, 'b1');
  await assert.rejects(m.stackSyncResume(dir), /Finish the rebase/);

  write('f.txt', 'resolved\n');
  await g('add', 'f.txt');
  await git(dir, ['rebase', '--continue'], { env: { GIT_EDITOR: 'true' } });
  const r2 = await m.stackSyncResume(dir);
  assert.deepEqual(r2.done, ['b1', 'b2']);
  assert.ok(await contains('main', 'b2'));
  assert.ok(await contains('b1', 'b2'));
  assert.equal(await g('branch', '--show-current'), 'main');
  assert.equal((await m.overview(dir)).stack.sync, null);
});

test('cancel aborts the stopped rebase and clears the sync', async () => {
  await commit('f.txt', 'start\n', 'main 1');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('f.txt', 'b1\n', 'b1 edits f');
  await g('switch', '-q', 'main');
  await commit('f.txt', 'main\n', 'main edits f');
  const before = await g('rev-parse', 'b1');
  assert.equal((await m.stackSync(dir, { branch: 'main' })).stopped, true);
  await m.stackSyncCancel(dir);
  const ov = await m.overview(dir);
  assert.equal(ov.state.op, null);
  assert.equal(ov.stack.sync, null);
  assert.equal(await g('rev-parse', 'b1'), before);
  assert.equal(await g('branch', '--show-current'), 'main');
});

test('merge strategy merges parents instead of rebasing', async () => {
  await makeStack();
  await g('switch', '-q', 'main');
  await commit('base.txt', 'v2\n', 'main 2');
  const b1Before = await g('rev-parse', 'b1');
  const r = await m.stackSync(dir, { branch: 'main', strategy: 'merge' });
  assert.deepEqual(r.done, ['b1', 'b2']);
  assert.ok(await contains(b1Before, 'b1'), 'b1 history is preserved');
  assert.ok(await contains('main', 'b2'));
  assert.match(await g('log', '-1', '--format=%s', 'b1'), /Merge main into b1/);
});

test('deleting a squash-merged branch re-parents children and drops its commits on next sync', async () => {
  await makeStack();
  await g('switch', '-q', 'main');
  await g('merge', '-q', '--squash', 'b1');
  await g('commit', '-q', '-m', 'Squashed b1');
  await m.stackRemove(dir, { branch: 'b1', dropCommits: true });
  await m.deleteBranch(dir, { names: ['b1'], force: true });
  const s = await m.stacks(dir);
  assert.equal(s.stacks[0].children[0].name, 'b2');
  await m.stackSync(dir, { branch: 'main' });
  assert.deepEqual(await subjects('main..b2'), ['b2 work']);
});

test('dropping a removed branch\'s commits works even when the child already contains the new parent tip', async () => {
  await makeStack(); // main -> b1 -> b2, and b2 already contains main's tip
  await m.stackRemove(dir, { branch: 'b1', dropCommits: true });
  await m.deleteBranch(dir, { names: ['b1'], force: true });
  const b2 = (await m.stacks(dir)).stacks[0].children[0];
  assert.equal(b2.upToDate, false, 'b1 commits still need dropping');
  assert.equal(b2.behindParent, 0);
  await m.stackSync(dir, { branch: 'main' });
  assert.deepEqual(await subjects('main..b2'), ['b2 work']);
  assert.equal((await m.stacks(dir)).stacks[0].children[0].upToDate, true);
});

test('a diverged trunk is not fast-forwarded but the sync still runs', async () => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-remote-'));
  try {
    await git(remote, ['init', '-q', '--bare']);
    await makeStack();
    await g('remote', 'add', 'origin', remote);
    await g('switch', '-q', 'main');
    await commit('remote.txt', 'r\n', 'someone else');
    await g('push', '-q', '-u', 'origin', 'main');
    await g('reset', '-q', '--hard', 'HEAD~1');
    await commit('local.txt', 'x\n', 'local only'); // local main and origin/main have diverged
    const r = await m.stackSync(dir, { branch: 'main', updateRoot: true });
    assert.match(r.output, /main has diverged from origin\/main/);
    assert.ok(await contains('main', 'b2'));
    assert.equal(await g('log', '-1', '--format=%s', 'main'), 'local only');
  } finally {
    fs.rmSync(remote, { recursive: true, force: true });
  }
});

test('deleting an unmerged middle branch keeps its commits in the children', async () => {
  await makeStack();
  await g('switch', '-q', 'main');
  await m.deleteBranch(dir, { names: ['b1'], force: true });
  await commit('base.txt', 'v2\n', 'main 2');
  await m.stackSync(dir, { branch: 'main' });
  assert.deepEqual(await subjects('main..b2'), ['b2 work', 'b1 work']);
});

test('rename keeps children attached; setParent rejects cycles; suggestParent guesses', async () => {
  await makeStack();
  await m.renameBranch(dir, { oldName: 'b1', newName: 'feature/one' });
  const s = await m.stacks(dir);
  assert.equal(s.stacks[0].children[0].name, 'feature/one');
  assert.equal(s.stacks[0].children[0].children[0].name, 'b2');
  await assert.rejects(m.stackSetParent(dir, { branch: 'feature/one', parent: 'b2' }), /cycle/);

  await g('switch', '-q', 'b2');
  await g('switch', '-q', '-c', 'loose'); // created outside gitstuff: not tracked
  await commit('l.txt', 'l\n', 'loose work');
  assert.ok((await m.stacks(dir)).untracked.includes('loose'));
  assert.equal((await m.suggestParent(dir, { branch: 'loose' })).parent, 'b2');
});

test('push of a non-current branch pushes that branch', async () => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-remote-'));
  try {
    await git(remote, ['init', '-q', '--bare']);
    await makeStack();
    await g('remote', 'add', 'origin', remote);
    await m.push(dir, { branch: 'b1' });
    await g('switch', '-q', 'main');
    await commit('one.txt', 'x\n', 'b1 local');
    await g('switch', '-q', 'b1');
    await commit('one.txt', 'y\n', 'b1 more');
    await g('switch', '-q', 'main');
    await m.push(dir, { branch: 'b1' }); // has upstream now, not current
    assert.equal((await git(remote, ['log', '-1', '--format=%s', 'b1'])).stdout.trim(), 'b1 more');
  } finally {
    fs.rmSync(remote, { recursive: true, force: true });
  }
});
