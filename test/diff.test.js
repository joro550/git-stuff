import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { repoMethods as m } from '../src/repo.js';
import '../web/src/lib/syntax.js';

// diff.js lives in the browser bundle; stub the few DOM globals touched at import time.
globalThis.document ??= { addEventListener() {} };
globalThis.window ??= { addEventListener() {} };
const { parseDiff, buildPatch } = await import('../public/js/diff.js');
const { renderDiff } = await import('../web/src/lib/diff.js');

let dir;
const write = (c) => fs.writeFileSync(path.join(dir, 'f.txt'), c);
const read = () => fs.readFileSync(path.join(dir, 'f.txt'), 'utf8');
const staged = async () => (await git(dir, ['show', ':f.txt'])).stdout;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-diff-'));
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'T']);
  await git(dir, ['config', 'user.email', 't@t']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  write('a\nb\nc\nd\ne\n');
  await m.stageAll(dir);
  await m.commit(dir, { message: 'base' });
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

function selectLines(hunk, pred) {
  const set = new Set();
  hunk.lines.forEach((l, i) => pred(l) && set.add(i));
  return set;
}

test('parseDiff handles lines that look like headers inside hunks', () => {
  const files = parseDiff('diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- not a header\n+++ also content\n context\n');
  assert.equal(files.length, 1);
  assert.equal(files[0].hunks[0].lines.length, 3);
  assert.equal(files[0].hunks[0].lines[0].t, '-');
  assert.equal(files[0].hunks[0].lines[0].text, '-- not a header');
});

test('diff tables specify line-number columns before spanning hunk headers', () => {
  const savedDocument = globalThis.document;
  const savedNode = globalThis.Node;
  class Element {
    constructor() { this.children = []; this.innerHTML = ''; }
    append(...children) { this.children.push(...children); }
    addEventListener() {}
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element() };
  try {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n';
    for (const [opts, columns] of [
      [{}, '<col class="ln-col"><col class="ln-col"><col>'],
      [{ singleColumn: true }, '<col class="ln-col"><col>'],
      [{ mode: 'split' }, '<col class="ln-col"><col><col class="ln-col"><col>'],
    ]) {
      const container = new Element();
      const { root } = renderDiff(container, diff, opts);
      const table = root.children[0].children[0];
      assert.ok(table.innerHTML.startsWith(`<colgroup>${columns}</colgroup><tr class="hunk-row"`));
    }
  } finally {
    globalThis.document = savedDocument;
    globalThis.Node = savedNode;
  }
});

test('diff highlighting preserves intra-line changes and side-specific syntax', () => {
  const savedDocument = globalThis.document;
  const savedNode = globalThis.Node;
  class Element {
    constructor() { this.children = []; this.innerHTML = ''; }
    append(...children) { this.children.push(...children); }
    addEventListener() {}
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element() };
  try {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-/* old\n+const old\n context */\n';
    for (const mode of ['unified', 'split']) {
      const { root } = renderDiff(new Element(), diff, { mode, path: 'example.js' });
      const html = root.children[0].children[0].innerHTML;
      assert.match(html, /syntax-keyword/);
      assert.match(html, /<mark>/);
      if (mode === 'split') assert.match(html, /syntax-comment">context \*\/<\/span>.*>context /);
    }
  } finally {
    globalThis.document = savedDocument;
    globalThis.Node = savedNode;
  }
});

test('rendering a large diff on demand exposes the new controller', () => {
  const savedDocument = globalThis.document;
  const savedNode = globalThis.Node;
  class Element {
    constructor() { this.children = []; this.listeners = {}; this.innerHTML = ''; }
    append(...children) { this.children.push(...children); }
    addEventListener(name, fn) { this.listeners[name] = fn; }
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element(), createTextNode: (text) => text };
  try {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,25001 @@\n' + '+line\n'.repeat(25001);
    for (const withCallback of [false, true]) {
      const container = new Element();
      let rendered;
      const opts = withCallback ? { onRender: (ctl) => { rendered = ctl; } } : {};
      assert.equal(renderDiff(container, diff, opts).root, undefined);
      container.children[0].children[1].listeners.click();
      if (withCallback) assert.ok(rendered.root);
      else assert.ok(container.children.length > 1);
    }
  } finally {
    globalThis.document = savedDocument;
    globalThis.Node = savedNode;
  }
});

test('patch applicability check does not change the working tree', async () => {
  const original = 'a\nb\nc\nd\ne\n';
  write('a\nchanged\nc\nd\ne\n');
  const { diff } = await m.diffFile(dir, { path: 'f.txt', kind: 'unstaged' });
  write(original);
  await m.applyPatch(dir, { patch: diff, check: true });
  assert.equal(read(), original);
  await m.applyPatch(dir, { patch: diff });
  assert.equal(read(), 'a\nchanged\nc\nd\ne\n');
  write(original);
});

test('stage selected lines only (forward patch)', async () => {
  write('a\nB\nc\nd\nE\nnew\n');
  const { diff } = await m.diffFile(dir, { path: 'f.txt', kind: 'unstaged', context: 10 });
  const [file] = parseDiff(diff);
  const hunk = file.hunks[0];
  // Select only the "b" -> "B" change.
  const sel = selectLines(hunk, (l) => (l.t === '-' && l.text === 'b') || (l.t === '+' && l.text === 'B'));
  await m.applyPatch(dir, { patch: buildPatch(file, [{ hunk, lines: sel }], false), cached: true });
  assert.equal(await staged(), 'a\nB\nc\nd\ne\n');
  assert.equal(read(), 'a\nB\nc\nd\nE\nnew\n', 'working tree untouched');
});

test('unstage selected lines (reverse patch against index)', async () => {
  await m.stageAll(dir); // index now = a B c d E new
  const { diff } = await m.diffFile(dir, { path: 'f.txt', kind: 'staged', context: 10 });
  const [file] = parseDiff(diff);
  const hunk = file.hunks[0];
  // Unstage only the added "new" line.
  const sel = selectLines(hunk, (l) => l.t === '+' && l.text === 'new');
  await m.applyPatch(dir, { patch: buildPatch(file, [{ hunk, lines: sel }], true), cached: true, reverse: true });
  assert.equal(await staged(), 'a\nB\nc\nd\nE\n');
});

test('discard selected lines from working tree (reverse patch)', async () => {
  await m.unstageAll(dir);
  const { diff } = await m.diffFile(dir, { path: 'f.txt', kind: 'unstaged', context: 10 });
  const [file] = parseDiff(diff);
  const hunk = file.hunks[0];
  // Discard only the e -> E change.
  const sel = selectLines(hunk, (l) => (l.t === '-' && l.text === 'e') || (l.t === '+' && l.text === 'E'));
  await m.applyPatch(dir, { patch: buildPatch(file, [{ hunk, lines: sel }], true), reverse: true });
  assert.equal(read(), 'a\nB\nc\nd\ne\nnew\n');
});
