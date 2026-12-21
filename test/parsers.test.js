import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStatus, parseDecorations, parseWorktrees, parseTrack, parseNameStatusZ, parseNumstatZ } from '../src/parsers.js';
import { tokenize } from '../src/git.js';

test('parseStatus handles branch headers, renames, conflicts and untracked', () => {
  const out = [
    '# branch.oid 1234567890abcdef1234567890abcdef12345678',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 aaa bbb src/a file.js',
    '1 .M N... 100644 100644 100644 aaa bbb b.js',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new.js',
    'old.js',
    'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
    '? untracked.txt',
    '',
  ].join('\0');
  const s = parseStatus(out);
  assert.equal(s.branch.head, 'main');
  assert.equal(s.branch.upstream, 'origin/main');
  assert.equal(s.branch.ahead, 2);
  assert.equal(s.branch.behind, 1);
  assert.deepEqual(s.staged.map((f) => f.path), ['src/a file.js', 'new.js']);
  assert.equal(s.staged[1].orig, 'old.js');
  assert.deepEqual(s.unstaged.map((f) => f.path), ['b.js']);
  assert.equal(s.conflicted[0].path, 'conflict.txt');
  assert.equal(s.conflicted[0].kind, 'both modified');
  assert.equal(s.untracked[0].path, 'untracked.txt');
});

test('parseDecorations', () => {
  const r = parseDecorations('HEAD -> refs/heads/main, tag: refs/tags/v1.0, refs/remotes/origin/main, refs/stash');
  assert.deepEqual(r, [
    { type: 'branch', name: 'main', head: true },
    { type: 'tag', name: 'v1.0' },
    { type: 'remote', name: 'origin/main' },
    { type: 'stash', name: 'stash' },
  ]);
});

test('parseWorktrees', () => {
  const out = 'worktree C:/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree C:/repo-feat\nHEAD def\ndetached\nlocked reason here\n\n';
  const w = parseWorktrees(out);
  assert.equal(w.length, 2);
  assert.equal(w[0].branch, 'main');
  assert.equal(w[1].detached, true);
  assert.equal(w[1].locked, 'reason here');
});

test('parseTrack', () => {
  assert.deepEqual(parseTrack('[ahead 3, behind 4]'), { ahead: 3, behind: 4, gone: false });
  assert.deepEqual(parseTrack('[gone]'), { ahead: 0, behind: 0, gone: true });
});

test('name-status and numstat -z', () => {
  const ns = parseNameStatusZ('M\0a.js\0R087\0old.js\0new.js\0');
  assert.deepEqual(ns, [{ status: 'M', path: 'a.js' }, { status: 'R', score: 87, oldPath: 'old.js', path: 'new.js' }]);
  const num = parseNumstatZ('1\t2\ta.js\0' + '3\t0\t\0old.js\0new.js\0' + '-\t-\timg.png\0');
  assert.equal(num['a.js'].added, 1);
  assert.equal(num['new.js'].added, 3);
  assert.equal(num['img.png'].binary, true);
});

test('tokenize', () => {
  assert.deepEqual(tokenize('commit -m "hello world" --author=\'A B <a@b>\''), ['commit', '-m', 'hello world', '--author=A B <a@b>']);
  assert.deepEqual(tokenize('log ""'), ['log', '']);
  assert.throws(() => tokenize('log "x'));
});
