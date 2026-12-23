import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { codeKnowledge, codeKnowledgeHistory, reviewKnowledge } from '../src/knowledge.js';
import { linkAliases, isInactive, groupContributors, knowledgeEntries, knowledgeFolders, layoutKnowledgeMap } from '../web/src/lib/knowledge.js';
import { repoMethods } from '../src/repo.js';
import { overdueHandoffEvents } from '../src/notify.js';

test('shared knowledge handovers persist and reject stale edits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-handoff-'));
  try {
    const empty = await repoMethods.knowledgeHandoffs(dir);
    assert.deepEqual(empty.items, []);
    const item = { id: 'one', area: 'src', from: 'Alice', to: 'Bob', notes: 'Walk through tests', status: 'planned' };
    const saved = await repoMethods.saveKnowledgeHandoffs(dir, { items: [item], revision: empty.revision });
    assert.deepEqual((await repoMethods.knowledgeHandoffs(dir)).items, [item]);
    await assert.rejects(repoMethods.saveKnowledgeHandoffs(dir, { items: [], revision: null }), /changed on disk/);
    await assert.rejects(repoMethods.saveKnowledgeHandoffs(dir, { items: [{ ...item, status: 'invalid' }], revision: saved.revision }), /Invalid/);
    await assert.rejects(repoMethods.saveKnowledgeHandoffs(dir, { items: [{ ...item, dueDate: '2025-02-29' }], revision: saved.revision }), /Invalid/);
    const dated = { ...item, dueDate: '2024-02-29' };
    await repoMethods.saveKnowledgeHandoffs(dir, { items: [dated], revision: saved.revision });
    assert.deepEqual((await repoMethods.knowledgeHandoffs(dir)).items, [dated]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('overdue handover alerts are deduplicated and reset when resolved', () => {
  const now = Date.parse('2025-02-02T00:00:00Z');
  const item = { id: 'one', area: 'src', status: 'planned', dueDate: '2025-02-01' };
  const first = overdueHandoffEvents('repo', [item], new Map(), now);
  assert.equal(first.events.length, 1);
  assert.equal(overdueHandoffEvents('repo', [item], first.alerts, now).events.length, 0);
  const resolved = overdueHandoffEvents('repo', [{ ...item, status: 'done' }], first.alerts, now);
  assert.equal(resolved.alerts.size, 0);
  assert.equal(overdueHandoffEvents('repo', [item], resolved.alerts, now).events.length, 1);
  assert.equal(overdueHandoffEvents('repo', [{ ...item, dueDate: '2025-02-02' }], new Map(), now).events.length, 0);
});

test('knowledge counts blamed lines and historical commits, excluding binary files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-knowledge-'));
  try {
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'user.name', 'Alice']);
    await git(dir, ['config', 'user.email', 'alice@example.test']);
    await fs.mkdir(path.join(dir, 'folder'));
    await fs.writeFile(path.join(dir, 'folder', 'a.txt'), 'alice\nold\n');
    await fs.writeFile(path.join(dir, 'folder', 'image.bin'), Buffer.from([0, 1, 2]));
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'first']);
    await git(dir, ['config', 'user.name', 'Bob']);
    await git(dir, ['config', 'user.email', 'bob@example.test']);
    await fs.writeFile(path.join(dir, 'folder', 'a.txt'), 'alice\nbob\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'second']);
    const result = await codeKnowledge(dir, { path: 'folder', rev: 'HEAD' });
    assert.equal(result.analyzed, 1);
    assert.deepEqual(result.skipped.map((f) => f.reason), ['Binary file']);
    assert.deepEqual(Object.fromEntries(result.contributors.map((p) => [p.id, [p.lines, p.commits]])), {
      'alice@example.test': [1, 1], 'bob@example.test': [1, 1],
    });
    assert.deepEqual(Object.fromEntries(result.files[0].owners.map((p) => [p.id, p.lines])), { 'alice@example.test': 1, 'bob@example.test': 1 });
    assert.equal(result.files[0].touches, 2);
    const reviewers = await reviewKnowledge(dir, { rev: 'HEAD', paths: ['folder/a.txt', 'folder/new.txt', 'folder/image.bin'] });
    assert.deepEqual(Object.fromEntries(reviewers.contributors.map((p) => [p.id, p.lines])), { 'alice@example.test': 1, 'bob@example.test': 1 });
    assert.equal(reviewers.skipped.length, 2);
    assert.ok(reviewers.skipped.some((f) => /target revision/.test(f.reason)));
    assert.ok(reviewers.skipped.some((f) => /Binary/.test(f.reason)));
    assert.equal((await codeKnowledge(dir, { path: 'folder/a.txt', rev: 'WORKTREE' })).analyzed, 1);
    await assert.rejects(codeKnowledge(dir, { path: '../outside' }), /Invalid repository path/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('historical knowledge samples the selected revisions and reports absent paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-knowledge-history-'));
  try {
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'user.name', 'Alice']);
    await git(dir, ['config', 'user.email', 'alice@example.test']);
    await fs.writeFile(path.join(dir, 'a.txt'), 'old\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'old'], { env: { GIT_AUTHOR_DATE: '2025-01-15T12:00:00Z', GIT_COMMITTER_DATE: '2025-01-15T12:00:00Z' } });
    await git(dir, ['config', 'user.name', 'Bob']);
    await git(dir, ['config', 'user.email', 'bob@example.test']);
    await fs.writeFile(path.join(dir, 'a.txt'), 'new\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'new'], { env: { GIT_AUTHOR_DATE: '2025-04-15T12:00:00Z', GIT_COMMITTER_DATE: '2025-04-15T12:00:00Z' } });
    const { points } = await codeKnowledgeHistory(dir, { path: 'a.txt', rev: 'HEAD' });
    assert.equal(points.length, 6);
    assert.ok(points[0].missing);
    assert.equal(points[3].contributors[0].id, 'alice@example.test');
    assert.equal(points[5].contributors[0].id, 'bob@example.test');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('aliases and map aggregate line counts and rank risk accurately', () => {
  const aliases = linkAliases([], 'alice@one.test', 'alice@two.test');
  assert.equal(isInactive('alice@two.test', ['alice@one.test'], aliases), true);
  const people = groupContributors([{ id: 'alice@one.test', name: 'Alice', lines: 2, commits: 1 }, { id: 'alice@two.test', name: 'A', lines: 1, commits: 2 }], aliases, ['alice@one.test']);
  assert.deepEqual([people.length, people[0].lines, people[0].commits], [1, 3, 3]);
  const files = [
    { path: 'src/a/one', lines: 2, touches: 3, owners: [{ id: 'alice@two.test', lines: 1 }, { id: 'bob', lines: 1 }] },
    { path: 'src/b/two', lines: 3, touches: 1, owners: [{ id: 'alice@one.test', lines: 3 }] },
  ];
  const entries = knowledgeEntries(files, 'src', ['alice@one.test'], aliases);
  assert.deepEqual(entries.map((x) => [x.name, x.lines, x.unknown]), [['b', 3, 3], ['a', 2, 1]]);
  assert.deepEqual(knowledgeFolders(files, 'src', ['alice@one.test'], aliases).map((x) => x.name), ['b', 'a']);
  const boxes = layoutKnowledgeMap(entries);
  assert.ok(Math.abs(boxes.reduce((sum, b) => sum + b.width * b.height, 0) - 10000) < 0.0001);
  assert.ok(Math.abs(boxes[0].width * boxes[0].height / 10000 - 0.6) < 0.0001);
});
