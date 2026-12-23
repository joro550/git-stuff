// Bisect, conflict resolution saving, dashboard summaries and live change events.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-home-'));
process.env.GITSTUFF_HOME = home;
const { git } = await import('../src/git.js');
const { repoMethods: m } = await import('../src/repo.js');
const { repoSummary } = await import('../src/dashboard.js');
const { ignored } = await import('../src/watch.js');
const { createServer } = await import('../src/server.js');

let dir;
const g = async (...args) => (await git(dir, args)).stdout.trim();
const write = (f, c) => fs.writeFileSync(path.join(dir, f), c);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-tools-'));
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'T']);
  await git(dir, ['config', 'user.email', 't@t']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  // 10 commits; commit 7 introduces the "bug".
  for (let i = 1; i <= 10; i++) {
    write('value.txt', i >= 7 ? `bug ${i}\n` : `ok ${i}\n`);
    await g('add', '-A');
    await g('commit', '-q', '-m', `commit ${i}`);
  }
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('bisect status is available through the authenticated API', async () => {
  const app = createServer({ initialRepo: dir });
  const port = await app.listen(0);
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const response = await fetch(`${root}/api/bisectStatus`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
      body: JSON.stringify({ repo: dir }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { active: false });
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('dashboard API lists and removes recently opened repositories', async () => {
  const app = createServer();
  const port = await app.listen(0);
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const call = async (method, params = {}) => (await fetch(`${root}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
      body: JSON.stringify(params),
    })).json();
    assert.equal((await call('openRepo', { path: dir })).ok, true);
    const dashboard = await call('dashboard');
    assert.equal(dashboard.ok, true);
    assert.equal(dashboard.data.repos[0].path, dir);
    assert.equal(dashboard.data.repos[0].branch, 'main');
    assert.equal((await call('removeRecent', { path: dir })).ok, true);
    assert.deepEqual((await call('dashboard')).data.repos, []);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('worktree prune preview leaves stale records intact', async () => {
  const wt = path.join(home, 'preview-worktree');
  const moved = path.join(home, 'moved-worktree');
  await g('worktree', 'add', '-q', '--detach', wt, 'HEAD');
  try {
    fs.renameSync(wt, moved);
    const preview = await m.pruneWorktrees(dir, { dryRun: true });
    assert.match(preview.output, /Removing worktrees/);
    assert.equal((await m.worktrees(dir)).worktrees.some((w) => path.resolve(w.path).toLowerCase() === path.resolve(wt).toLowerCase() && w.prunable), true);
    await m.pruneWorktrees(dir);
    assert.equal((await m.worktrees(dir)).worktrees.some((w) => path.resolve(w.path).toLowerCase() === path.resolve(wt).toLowerCase()), false);
  } finally {
    fs.rmSync(moved, { recursive: true, force: true });
  }
});

test('repository health reports Git, identity and working tree checks', async () => {
  const { checks } = await m.repoHealth(dir);
  assert.equal(checks.find((c) => c.name === 'Git').ok, true);
  assert.equal(checks.find((c) => c.name === 'Repository').ok, true);
  assert.equal(checks.find((c) => c.name === 'Commit name').detail, 'T');
  assert.ok(checks.some((c) => c.name === 'Git LFS (optional)'));
});

test('manual bisect: good/bad marks converge on the first bad commit', async () => {
  assert.equal((await m.bisectStatus(dir)).active, false);
  await assert.rejects(m.bisectStart(dir, { bad: 'HEAD', good: [] }), /good commit/);
  await m.bisectStart(dir, { bad: 'HEAD', good: 'HEAD~9' });
  let s = await m.bisectStatus(dir);
  assert.equal(s.active, true);
  assert.ok(s.remaining > 0 && s.steps > 0);
  for (let i = 0; i < 10 && !s.firstBad; i++) {
    const bad = fs.readFileSync(path.join(dir, 'value.txt'), 'utf8').startsWith('bug');
    await m.bisectMark(dir, { verdict: bad ? 'bad' : 'good' });
    s = await m.bisectStatus(dir);
  }
  assert.equal(s.firstBad.subject, 'commit 7');
  await m.bisectReset(dir);
  assert.equal((await m.bisectStatus(dir)).active, false);
  assert.equal(await g('branch', '--show-current'), 'main');
});

test('automatic bisect runs a command at each step', async () => {
  await m.bisectStart(dir, { bad: 'HEAD', good: ['HEAD~9'] });
  const r = await m.bisectRun(dir, { command: 'git grep -q "^ok" -- value.txt' });
  assert.match(r.output, /is the first '?bad'? commit/);
  const s = await m.bisectStatus(dir);
  assert.equal(s.firstBad.subject, 'commit 7');
  await m.bisectReset(dir);
});

test('conflict sides are labelled and a resolved file can be saved and marked resolved', async () => {
  await g('switch', '-q', '-c', 'other', 'HEAD~1');
  write('value.txt', 'other side\n');
  await g('commit', '-qam', 'other');
  await g('switch', '-q', 'main');
  await m.merge(dir, { ref: 'other' });
  const sides = await m.conflictSides(dir);
  assert.equal(sides.op, 'merge');
  assert.equal(sides.ours.sub, 'main');
  assert.equal(sides.theirs.sub, 'other');
  await assert.rejects(m.saveFile(dir, { path: '../escape.txt', content: 'x' }), /outside/);
  const original = fs.readFileSync(path.join(dir, 'value.txt'), 'utf8');
  await assert.rejects(m.saveFile(dir, { path: 'value.txt', content: 'merged\n', expected: 'old' }), /changed since/);
  assert.equal(fs.readFileSync(path.join(dir, 'value.txt'), 'utf8'), original);
  await m.saveFile(dir, { path: 'value.txt', content: 'merged\n', markResolved: true });
  assert.equal((await m.overview(dir)).status.conflicted.length, 0);
  await g('commit', '-q', '--no-edit');
});

test('dashboard summary: changes, worktrees, cleanup candidates and stale stacks', async () => {
  await m.createBranch(dir, { name: 'stacked', start: 'main' });
  write('more.txt', 'x\n');
  await g('add', '-A');
  await g('commit', '-qm', 'main moves on'); // "stacked" is now behind its parent
  await g('branch', 'old-merged', 'HEAD~2');
  const wt = path.join(path.dirname(dir), path.basename(dir) + '-wt');
  await g('worktree', 'add', '-q', wt, 'stacked');
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x');
  write('local.txt', 'uncommitted');
  try {
    const s = await repoSummary(dir);
    assert.equal(s.branch, 'main');
    assert.equal(s.changes, 1);
    assert.ok(s.cleanup.includes('old-merged'));
    assert.deepEqual(s.stacks, { stacked: 1, stale: 1 });
    assert.equal(s.worktrees.length, 1);
    assert.equal(s.worktrees[0].branch, 'stacked');
    assert.equal(s.worktrees[0].changes, 1);
    const missing = await repoSummary(path.join(home, 'nope'));
    assert.equal(missing.missing, true);
  } finally {
    await g('worktree', 'remove', '--force', wt);
    fs.rmSync(path.join(dir, 'local.txt'));
  }
});

test('watcher ignores noise paths', () => {
  for (const p of ['.git/objects/ab/cdef', 'node_modules/x/index.js', '.git/index.lock', 'refs/heads/main.lock', 'objects/pack/x', '.git/gitstuff-undo.json']) assert.ok(ignored(p), p);
  for (const p of ['src/app.js', '.git/HEAD', '.git/index', 'refs/heads/main', 'HEAD']) assert.ok(!ignored(p), p);
});

test('live events: editing a file pushes a change event to subscribers', { skip: !['win32', 'darwin'].includes(process.platform) && 'recursive file watching is only used on Windows/macOS' }, async () => {
  const app = createServer({ token: 't' });
  const port = await app.listen(0);
  const events = [];
  const req = http.get({ host: '127.0.0.1', port, path: `/api/events?token=t&repo=${encodeURIComponent(dir)}` }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => events.push(chunk));
  });
  try {
    await new Promise((r) => setTimeout(r, 500));
    write('live.txt', String(Date.now()));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !events.join('').includes('event: change')) await new Promise((r) => setTimeout(r, 100));
    assert.match(events.join(''), /event: change\ndata: \{"kinds":\["files"\]\}/);
  } finally {
    req.destroy();
    app.server.close();
    fs.rmSync(path.join(dir, 'live.txt'), { force: true });
  }
});
