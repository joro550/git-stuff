import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods as m } from '../src/repo.js';

let dir;
let wtDir;
const write = (f, c) => fs.writeFileSync(path.join(dir, f), c);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-test-'));
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  write('a.txt', 'one\ntwo\nthree\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'first' });
  write('a.txt', 'one\nTWO\nthree\nfour\n');
  await m.stage(dir, { paths: ['a.txt'] });
  await m.commit(dir, { message: 'second' });
  await git(dir, ['mv', 'a.txt', 'b.txt']);
  await m.commit(dir, { message: 'rename' });
  write('b.txt', 'one\nTWO\nthree\nfour\nfive\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'third' });
});

after(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    if (wtDir) fs.rmSync(wtDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

test('overview + log', async () => {
  const ov = await m.overview(dir);
  assert.equal(ov.status.branch.head, 'main');
  assert.equal(ov.headSubject, 'third');
  assert.equal(ov.state.op, null);
  const { commits } = await m.log(dir, { all: true });
  assert.deepEqual(commits.map((c) => c.subject), ['third', 'rename', 'second', 'first']);
  assert.ok(commits[0].refs.some((r) => r.type === 'branch' && r.name === 'main' && r.head));
});

test('commit details and file diff', async () => {
  const { commits } = await m.log(dir, {});
  const d = await m.commitDetails(dir, { sha: commits[2].sha });
  assert.equal(d.subject, 'second');
  assert.equal(d.files[0].path, 'a.txt');
  assert.equal(d.files[0].added, 2);
  const diff = await m.commitFileDiff(dir, { sha: d.sha, parent: d.parents[0], path: 'a.txt' });
  assert.match(diff.diff, /\+TWO/);
  const root = await m.commitDetails(dir, { sha: commits[3].sha });
  const rootDiff = await m.commitFileDiff(dir, { sha: root.sha, path: 'a.txt' });
  assert.match(rootDiff.diff, /\+one/);
});

test('file history follows renames and fileRevision produces diffs', async () => {
  const { commits } = await m.fileHistory(dir, { path: 'b.txt' });
  assert.deepEqual(commits.map((c) => c.subject), ['third', 'rename', 'second', 'first']);
  assert.equal(commits[3].path, 'a.txt');
  assert.equal(commits[3].fileStatus, 'A');
  const chrono = commits.slice().reverse();
  const first = await m.fileRevision(dir, { sha: chrono[0].sha, path: chrono[0].path, status: 'A' });
  assert.equal(first.mode, 'added');
  assert.equal(first.content, 'one\ntwo\nthree\n');
  const second = await m.fileRevision(dir, { sha: chrono[1].sha, path: chrono[1].path, prevSha: chrono[0].sha, prevPath: chrono[0].path });
  assert.equal(second.mode, 'diff');
  assert.match(second.diff, /-two\n\+TWO/);
  const renamed = await m.fileRevision(dir, { sha: chrono[2].sha, path: chrono[2].path, prevSha: chrono[1].sha, prevPath: chrono[1].path });
  assert.equal(renamed.mode, 'same');
});

test('hunk staging via applyPatch', async () => {
  write('b.txt', 'zero\none\nTWO\nthree\nfour\nfive\nsix\n');
  const { diff } = await m.diffFile(dir, { path: 'b.txt', kind: 'unstaged' });
  // Stage only the "+zero" line: unselected added lines are dropped, like the UI does.
  const patch = diff.split('\n').filter((l) => l !== '+six').join('\n');
  await m.applyPatch(dir, { patch, cached: true });
  const staged = await m.diffFile(dir, { path: 'b.txt', kind: 'staged' });
  assert.match(staged.diff, /\+zero/);
  assert.doesNotMatch(staged.diff, /\+six/);
  await m.discardAll(dir, {});
});

test('branches, checkout, merge, delete', async () => {
  await m.createBranch(dir, { name: 'feature', checkout: true });
  write('c.txt', 'feature\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'feature commit' });
  await m.checkout(dir, { ref: 'main' });
  const br = await m.branches(dir);
  assert.deepEqual(br.local.map((b) => b.name).sort(), ['feature', 'main']);
  assert.equal(br.local.find((b) => b.name === 'feature').merged, false);
  const r = await m.merge(dir, { ref: 'feature', noFf: true });
  assert.equal(r.code, 0);
  const br2 = await m.branches(dir);
  assert.equal(br2.local.find((b) => b.name === 'feature').merged, true);
  await m.deleteBranch(dir, { names: ['feature'] });
  assert.equal((await m.branches(dir)).local.length, 1);
});

test('stash save/list/files/pop', async () => {
  write('b.txt', 'stashed change\n');
  write('new.txt', 'untracked\n');
  await m.stashSave(dir, { message: 'my stash', untracked: true });
  const { stashes } = await m.stashes(dir);
  assert.equal(stashes.length, 1);
  assert.match(stashes[0].message, /my stash/);
  const { files } = await m.stashFiles(dir, { ref: stashes[0].ref });
  assert.ok(files.some((f) => f.path === 'b.txt'));
  assert.ok(files.some((f) => f.path === 'new.txt' && f.untracked));
  await m.stashApply(dir, { ref: stashes[0].ref, pop: true });
  assert.equal((await m.stashes(dir)).stashes.length, 0);
  await m.discardAll(dir, { untracked: true });
});

test('worktrees add/list/remove', async () => {
  wtDir = path.join(path.dirname(dir), path.basename(dir) + '-wt');
  await m.addWorktree(dir, { path: wtDir, newBranch: 'wt-branch' });
  const { worktrees } = await m.worktrees(dir);
  assert.equal(worktrees.length, 2);
  const wt = worktrees.find((w) => w.branch === 'wt-branch');
  assert.ok(wt);
  assert.equal(wt.changes, 0);
  await m.removeWorktree(dir, { path: wt.path });
  assert.equal((await m.worktrees(dir)).worktrees.length, 1);
});

test('interactive rebase: squash + reword + drop', async () => {
  for (const n of [1, 2, 3]) {
    write(`r${n}.txt`, `${n}\n`);
    await m.stageAll(dir);
    await m.commit(dir, { message: `r${n}` });
  }
  const todo = await m.rebaseTodo(dir, { base: 'HEAD~3' });
  assert.deepEqual(todo.map((c) => c.subject), ['r1', 'r2', 'r3']);
  const r = await m.rebaseInteractive(dir, {
    base: 'HEAD~3',
    todo: [
      { action: 'reword', sha: todo[0].sha, message: 'r1 reworded' },
      { action: 'squash', sha: todo[1].sha },
      { action: 'drop', sha: todo[2].sha },
    ],
  });
  assert.equal(r.code, 0, r.output);
  const { commits } = await m.log(dir, { limit: 2 });
  assert.match(commits[0].subject, /r1 reworded/);
  assert.ok(!fs.existsSync(path.join(dir, 'r3.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'r2.txt')));
});

test('conflict detection and abort', async () => {
  await m.createBranch(dir, { name: 'conflict', checkout: true });
  write('b.txt', 'conflict side\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'conflict side' });
  await m.checkout(dir, { ref: 'main' });
  write('b.txt', 'main side\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'main side' });
  const r = await m.merge(dir, { ref: 'conflict' });
  assert.equal(r.conflicts, true);
  const ov = await m.overview(dir);
  assert.equal(ov.state.op, 'merge');
  assert.equal(ov.status.conflicted[0].path, 'b.txt');
  const versions = await m.conflictVersions(dir, { path: 'b.txt' });
  assert.equal(versions.ours.content, 'main side\n');
  assert.equal(versions.theirs.content, 'conflict side\n');
  await m.opControl(dir, { op: 'merge', action: 'abort' });
  assert.equal((await m.overview(dir)).state.op, null);
});

test('tags, grep, blame, reflog, insights, config, run', async () => {
  await m.createTag(dir, { name: 'v1.0', message: 'release' });
  const { tags } = await m.tags(dir);
  assert.equal(tags[0].name, 'v1.0');
  assert.equal(tags[0].annotated, true);
  const g = await m.grep(dir, { pattern: 'main side' });
  assert.equal(g.results[0].path, 'b.txt');
  const b = await m.blame(dir, { path: 'b.txt' });
  assert.equal(b.lines[0].text, 'main side');
  const rl = await m.reflog(dir, {});
  assert.ok(rl.entries.length > 5);
  const ins = await m.insights(dir, {});
  assert.ok(ins.commitCount > 5);
  assert.equal(ins.contributors[0].name, 'Test User');
  const cfg = await m.config(dir);
  assert.ok(cfg.entries.some((e) => e.key === 'user.name' && e.value === 'Test User' && e.scope === 'local'));
  const run = await m.run(dir, { command: 'git rev-parse --abbrev-ref HEAD' });
  assert.equal(run.stdout.trim(), 'main');
  const tree = await m.tree(dir, {});
  assert.ok(tree.entries.some((e) => e.name === 'b.txt'));
  const cmp = await m.compare(dir, { base: 'HEAD~1', head: 'HEAD' });
  assert.equal(cmp.ahead.length, 1);
});
