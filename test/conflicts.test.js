import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConflicts, buildFile, resolutionText } from '../web/src/lib/conflicts.js';

const MERGE = 'top\n<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature\nmiddle\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> feature\nend\n';

test('parses blocks and rebuilds a fully resolved file', () => {
  const p = parseConflicts(MERGE);
  const conflicts = p.segments.filter((s) => s.type === 'conflict');
  assert.equal(conflicts.length, 2);
  assert.deepEqual(conflicts[0].ours, ['ours 1', 'ours 2']);
  assert.equal(conflicts[0].theirsLabel, 'feature');
  const out = buildFile(p, [{ text: resolutionText(conflicts[0], 'theirs') }, { text: resolutionText(conflicts[1], 'ours+theirs') }]);
  assert.equal(out, 'top\ntheirs\nmiddle\nA\nB\nend\n');
});

test('unresolved conflicts keep their markers; empty resolution removes the block', () => {
  const p = parseConflicts(MERGE);
  assert.equal(buildFile(p, [null, null]), MERGE);
  assert.equal(buildFile(p, [{ text: '' }, null]), 'top\nmiddle\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> feature\nend\n');
});

test('diff3 base sections, CRLF line endings and missing final newline are preserved', () => {
  const text = 'a\r\n<<<<<<< ours\r\nx\r\n||||||| base\r\no\r\n=======\r\ny\r\n>>>>>>> theirs\r\nz';
  const p = parseConflicts(text);
  const [c] = p.segments.filter((s) => s.type === 'conflict');
  assert.deepEqual(c.base, ['o']);
  assert.equal(resolutionText(c, 'base'), 'o');
  assert.equal(buildFile(p, [null]), text);
  assert.equal(buildFile(p, [{ text: 'merged\nlines' }]), 'a\r\nmerged\r\nlines\r\nz');
});

test('no markers or unterminated blocks are not treated as editable conflicts', () => {
  assert.equal(parseConflicts('plain\nfile\n'), null);
  assert.equal(parseConflicts('<<<<<<< HEAD\nx\n=======\ny\n'), null);
  // ======= on its own outside a conflict is ordinary text (e.g. Markdown underline)
  assert.equal(parseConflicts('Title\n=======\n'), null);
});
