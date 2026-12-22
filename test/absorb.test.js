import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'"; // local-path submodules in tests
const { git } = await import('../src/git.js');
const { repoMethods: m } = await import('../src/repo.js');
const { applyHunks, parseHunks } = await import('../src/absorb.js');
const { lfsPointer, lfsSmudge, hasLfs } = await import('../src/modules.js');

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
const show = (rev, file) => g('show', `${rev}:${file}`);
const auto = (plan) => Object.fromEntries(plan.files.flatMap((f) => f.hunks).filter((h) => h.target).map((h) => [h.id, h.target]));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-absorb-'));
  await git(dir, ['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@t'], ['core.autocrlf', 'false']]) await git(dir, ['config', k, v]);
  await commit('base.txt', 'base\n', 'base');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('applyHunks applies -U0 hunks, including insertions and deletions', () => {
  const diff = '@@ -1 +1 @@\n-a\n+A\n@@ -2,0 +3,2 @@\n+x\n+y\n@@ -4 +5,0 @@\n-d\n';
  const { hunks } = parseHunks(diff);
  assert.equal(applyHunks('a\nb\nc\nd\n', hunks), 'A\nb\nx\ny\nc\n');
  assert.equal(applyHunks('a\nb\nc\nd\n', [hunks[1]]), 'a\nb\nx\ny\nc\nd\n');
});

test('absorb folds each change into the commit that wrote those lines', async () => {
  await g('switch', '-q', '-c', 'feat');
  await commit('a.txt', 'a1\na2\na3\n', 'add a');
  await commit('b.txt', 'b1\nb2\n', 'add b');
  write('a.txt', 'a1\nA2 fixed\na3\n');
  write('b.txt', 'b1\nb2\nb3 more\n');
  write('base.txt', 'base edited\n'); // older than the branch: must stay uncommitted
  write('new.txt', 'brand new\n');
  await g('add', 'new.txt');
  await g('add', '-A');

  const plan = await m.absorbPlan(dir, {});
  assert.equal(plan.source, 'staged');
  const byPath = Object.fromEntries(plan.files.map((f) => [f.path, f]));
  assert.equal(byPath['a.txt'].hunks[0].target, (await g('rev-parse', 'HEAD~1')));
  assert.equal(byPath['b.txt'].hunks[0].target, (await g('rev-parse', 'HEAD')));
  assert.equal(byPath['base.txt'].hunks[0].target, null);
  assert.match(byPath['base.txt'].hunks[0].reason, /older than this branch/);
  assert.equal(byPath['new.txt'].reason, 'new file');

  const r = await m.absorbApply(dir, { fingerprint: plan.fingerprint, assignments: auto(plan) });
  assert.equal(r.folded, 2);
  assert.deepEqual(await subjects('main..feat'), ['add b', 'add a'], 'no fixup commits left behind');
  assert.equal(await show('HEAD~1', 'a.txt'), 'a1\nA2 fixed\na3');
  assert.equal(await show('HEAD', 'b.txt'), 'b1\nb2\nb3 more');
  // Unabsorbed work is still there, still staged.
  const status = await g('status', '--porcelain');
  assert.match(status, /^M  base\.txt$/m);
  assert.match(status, /^A  new\.txt$/m);
  assert.doesNotMatch(status, /a\.txt|b\.txt/);

  await assert.rejects(m.absorbApply(dir, { fingerprint: plan.fingerprint, assignments: auto(plan) }), /changed since/);
});

test('unstaged changes are used when nothing is staged; manual assignment and leftovers', async () => {
  await g('switch', '-q', '-c', 'feat');
  await commit('a.txt', 'one\ntwo\n', 'first');
  await commit('a.txt', 'one\ntwo\nthree\n', 'second');
  write('a.txt', 'ONE\ntwo\nthree\nfour\n');
  const plan = await m.absorbPlan(dir, {});
  assert.equal(plan.source, 'worktree');
  const [top, bottom] = plan.files[0].hunks;
  assert.equal(top.target, await g('rev-parse', 'HEAD~1'));
  // Leave the appended line out; it stays as an uncommitted change.
  await m.absorbApply(dir, { fingerprint: plan.fingerprint, assignments: { [top.id]: top.target } });
  assert.equal(await show('HEAD~1', 'a.txt'), 'ONE\ntwo');
  assert.equal(await show('HEAD', 'a.txt'), 'ONE\ntwo\nthree');
  assert.equal(read('a.txt'), 'ONE\ntwo\nthree\nfour\n');
  assert.equal(await g('status', '--porcelain'), 'M a.txt');
  assert.ok(bottom);
});

test('absorbing into a lower stacked branch rewrites it and syncs the branches above', async () => {
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('f.txt', 'from b1\n', 'b1 work');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await commit('g.txt', 'from b2\n', 'b2 work');
  await m.createBranch(dir, { name: 'b3', checkout: true });
  await commit('h.txt', 'from b3\n', 'b3 work');
  await g('switch', '-q', 'b2');

  write('f.txt', 'from b1, fixed while on b2\n');
  const plan = await m.absorbPlan(dir, {});
  const c = plan.commits.find((x) => x.subject === 'b1 work');
  assert.equal(c.branch, 'b1', 'commit is labelled with the stack branch it belongs to');
  assert.equal(plan.files[0].hunks[0].target, c.sha);

  const r = await m.absorbApply(dir, { fingerprint: plan.fingerprint, assignments: auto(plan) });
  assert.ok(!r.stopped, r.output);
  assert.deepEqual(r.rewritten.sort(), ['b1', 'b2']);
  assert.equal(await show('b1', 'f.txt'), 'from b1, fixed while on b2');
  for (const b of ['b2', 'b3']) assert.equal(await show(b, 'f.txt'), 'from b1, fixed while on b2', `${b} has the fix`);
  assert.deepEqual(await subjects('main..b3'), ['b3 work', 'b2 work', 'b1 work']);
  assert.equal(await g('branch', '--show-current'), 'b2');
  assert.equal(await g('status', '--porcelain'), '');
  assert.equal((await m.stacks(dir)).stacks[0].children[0].upToDate, true);
});

test('changes spanning several commits are not assigned automatically', async () => {
  await g('switch', '-q', '-c', 'feat');
  await commit('a.txt', 'x\n', 'c1');
  await commit('a.txt', 'x\ny\n', 'c2');
  write('a.txt', 'X\nY\n');
  const plan = await m.absorbPlan(dir, {});
  assert.equal(plan.files[0].hunks[0].target, null);
  assert.match(plan.files[0].hunks[0].reason, /several commits/);
});

const [gitMajor, gitMinor] = (await git(os.tmpdir(), ['--version'])).stdout.match(/(\d+)\.(\d+)/).slice(1).map(Number);
const oldGit = gitMajor < 2 || (gitMajor === 2 && gitMinor < 40);

test('conflict preview: merges, rebases and a whole stack', { skip: oldGit && 'needs git 2.40+ (merge-tree --merge-base)' }, async () => {
  await commit('f.txt', 'start\n', 'f');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('f.txt', 'b1 version\n', 'b1 edits f');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await commit('g.txt', 'g\n', 'b2 work');
  await g('switch', '-q', 'main');
  await commit('other.txt', 'o\n', 'unrelated');

  assert.deepEqual((await m.predictMerge(dir, { ref: 'b1' })).conflicts, []);
  let s = await m.predictStack(dir, { branch: 'main', includeSelf: false });
  assert.deepEqual(s.steps.map((x) => [x.branch, x.conflicts]), [['b1', []], ['b2', []]]);

  await commit('f.txt', 'main version\n', 'main edits f');
  assert.deepEqual((await m.predictMerge(dir, { ref: 'b1' })).conflicts, ['f.txt']);
  assert.deepEqual((await m.predictRebase(dir, { onto: 'main', branch: 'b1' })).conflicts, ['f.txt']);
  s = await m.predictStack(dir, { branch: 'main', includeSelf: false });
  assert.deepEqual(s.steps[0].conflicts, ['f.txt']);
  assert.match(s.steps[1].unknown, /after the conflicts in b1/);
  const all = await m.stackPredictAll(dir, {});
  assert.deepEqual(all.branches.b1.conflicts, ['f.txt']);
  // Nothing was touched.
  assert.equal(await g('branch', '--show-current'), 'main');
  assert.equal(await g('status', '--porcelain'), '');
});

test('submodules: add, list, change the recorded commit, remove', async () => {
  const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-sub-'));
  try {
    for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@t']]) await git(sub, args);
    fs.writeFileSync(path.join(sub, 'lib.txt'), 'v1\n');
    await git(sub, ['add', '-A']);
    await git(sub, ['commit', '-q', '-m', 'v1']);
    fs.writeFileSync(path.join(sub, 'lib.txt'), 'v2\n');
    await git(sub, ['commit', '-q', '-am', 'v2']);

    await m.submoduleAdd(dir, { url: sub, path: 'vendor/lib' });
    await g('commit', '-q', '-m', 'add lib');
    let list = (await m.submodules(dir)).submodules;
    assert.equal(list.length, 1);
    assert.equal(list[0].path, 'vendor/lib');
    assert.equal(list[0].state, 'ok');
    assert.equal(list[0].dirty, 0);

    await m.submoduleCheckout(dir, { path: 'vendor/lib', ref: 'HEAD~1' });
    list = (await m.submodules(dir)).submodules;
    assert.equal(list[0].state, 'ok', 'new commit was staged, so status matches the index');
    const staged = (await m.overview(dir)).status.staged.find((f) => f.path === 'vendor/lib');
    assert.ok(staged.submodule);
    const d = await m.diffFile(dir, { path: 'vendor/lib', kind: 'staged', submodule: true });
    assert.match(d.submodule.summary, /< v2/);

    await m.submoduleRemove(dir, { path: 'vendor/lib' });
    assert.equal((await m.submodules(dir)).submodules.filter((s) => s.state !== 'not added').length, 0);
  } finally {
    fs.rmSync(sub, { recursive: true, force: true });
  }
});

test('Git LFS: tracked files, pointers in views, real content when needed', { skip: !(await hasLfs(os.tmpdir())) && 'git-lfs is not installed' }, async () => {
  await m.lfsInstall(dir);
  await m.lfsTrack(dir, { pattern: '*.bin' });
  const data = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
  fs.writeFileSync(path.join(dir, 'blob.bin'), data);
  await g('add', '-A');
  await g('commit', '-q', '-m', 'lfs file');
  const info = await m.lfsInfo(dir);
  assert.equal(info.configured, true);
  assert.ok(info.patterns.some((p) => p.pattern === '*.bin'));
  assert.equal(info.files[0].path, 'blob.bin');
  assert.equal(info.files[0].downloaded, true);
  const at = await m.fileAt(dir, { rev: 'HEAD', path: 'blob.bin' });
  assert.equal(at.lfs.size, 300);
  const pointer = (await git(dir, ['cat-file', 'blob', 'HEAD:blob.bin'], { buffer: true })).stdout;
  assert.ok(lfsPointer(pointer));
  assert.ok((await lfsSmudge(dir, 'blob.bin', pointer)).equals(data));
});
