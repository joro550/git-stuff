import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedSymbols, addedLineCoverage } from '../web/src/lib/review-impact.js';

test('PR impact selects only methods intersecting added lines and reports removals', () => {
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -4,2 +4,2 @@\n-old\n+new\n context\n';
  const symbols = [
    { name: 'changed', kind: 12, line: 3, endLine: 6 },
    { name: 'unchanged', kind: 6, line: 10, endLine: 15 },
    { name: 'class', kind: 5, line: 1, endLine: 20 },
  ];
  assert.deepEqual(changedSymbols(diff, symbols), { symbols: [symbols[0]], hasAdded: true, hasRemoved: true });
  assert.deepEqual(changedSymbols('', symbols), { symbols: [], hasAdded: false, hasRemoved: false });
});

test('PR coverage distinguishes covered, uncovered and unknown added lines', () => {
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n';
  assert.deepEqual(addedLineCoverage(diff, { 1: 2, 2: 0 }), { covered: 1, uncovered: 1, unknown: 1 });
});
