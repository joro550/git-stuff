// Static checks for the browser bundle: every named import resolves to a real export,
// every RPC the UI calls exists on the server, and the theme list matches the CSS build config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoMethods } from '../src/repo.js';
import { appMethods } from '../src/app.js';

const root = path.resolve('public/js');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.js')) files.push(p);
  }
})(root);

function exportsOf(src) {
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) m[1].split(',').forEach((n) => names.add(n.trim().split(/\s+as\s+/).pop()));
  if (/export default/.test(src)) names.add('default');
  return names;
}

test('all frontend imports resolve to existing exports', () => {
  const problems = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]+)\})?\s*from\s*'([^']+)'/g)) {
      const target = path.resolve(path.dirname(f), m[3]);
      if (!fs.existsSync(target)) {
        problems.push(`${path.relative(root, f)}: missing file ${m[3]}`);
        continue;
      }
      const ex = exportsOf(fs.readFileSync(target, 'utf8'));
      if (m[1] && !ex.has('default')) problems.push(`${path.relative(root, f)}: no default export in ${m[3]}`);
      for (const n of (m[2] || '').split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (!ex.has(n)) problems.push(`${path.relative(root, f)}: ${n} not exported by ${m[3]}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('all RPC methods used by the UI exist on the server', () => {
  const known = new Set([...Object.keys(repoMethods), ...Object.keys(appMethods), 'bootstrap']);
  const unknown = [];
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\b(?:api|act)\('(\w+)'/g)) {
      if (!known.has(m[1])) unknown.push(`${path.relative(root, f)}: ${m[1]}`);
    }
  }
  assert.deepEqual(unknown, []);
});

test('theme picker matches themes compiled into the stylesheet', () => {
  const appJs = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const list = JSON.parse(appJs.match(/const THEMES = (\[[^\]]+\])/)[1].replace(/'/g, '"'));
  const css = fs.readFileSync(path.resolve('public/css/app.css'), 'utf8');
  for (const t of list) assert.ok(css.includes(`[data-theme=${t}]`), `theme ${t} missing from public/css/app.css`);
});
