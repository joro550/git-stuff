import { test } from 'node:test';
import assert from 'node:assert/strict';
import { highlightCode, highlightLines, languageForPath, matchRanges } from '../web/src/lib/syntax.js';

test('detects languages from paths and known file names', () => {
  assert.equal(languageForPath('src\\File.TSX'), 'tsx');
  assert.equal(languageForPath('Dockerfile'), 'docker');
  assert.equal(languageForPath('source.unknown'), null);
});

test('highlights multiline syntax while escaping code and preserving marks', () => {
  const lines = highlightLines('/* <comment>\ncontinued */ const value = "x";', 'a.js', [[], [[13, 24]]]);
  assert.match(lines[0], /syntax-comment/);
  assert.match(lines[0], /&lt;comment&gt;/);
  assert.match(lines[1], /syntax-comment/);
  assert.match(lines[1], /syntax-keyword/);
  assert.match(lines[1], /<mark>/);
  assert.doesNotMatch(lines.join(''), /<comment>/);
  assert.equal(lines.map((line) => line.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')).join('\n'), '/* <comment>\ncontinued */ const value = "x";');
});

test('plain text fallback is escaped, bounded and still marks search matches', () => {
  assert.equal(highlightCode('<script>', 'x.unknown'), '&lt;script&gt;');
  assert.equal(highlightCode('a'.repeat(10001), 'x.js'), 'a'.repeat(10001));
  assert.equal(highlightCode('a\n'.repeat(131073), 'x.js'), 'a\n'.repeat(131073));
  assert.equal(highlightLines('a < b', 'x.unknown', [[[2, 3]]])[0], 'a <mark>&lt;</mark> b');
  assert.deepEqual(matchRanges('abc abc', /abc/g), [[0, 3], [4, 7]]);
  assert.deepEqual(matchRanges('abc', /(?:)/), []);
});
