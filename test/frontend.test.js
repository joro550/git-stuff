// Static checks for the Svelte frontend: every relative import resolves to a real export,
// every RPC the UI calls exists on the server, and the production build is present and consistent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repoMethods } from '../src/repo.js';
import { appMethods } from '../src/app.js';
import { forgeAppMethods } from '../src/forge.js';
import { dashboardAppMethods } from '../src/dashboard.js';
import { notifyAppMethods } from '../src/notify.js';

const root = path.resolve('web/src');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|svelte)$/.test(p)) files.push(p);
  }
})(root);

const rel = (f) => path.relative(root, f);

function exportsOf(file) {
  if (file.endsWith('.svelte')) return new Set(['default']);
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) m[1].split(',').forEach((n) => names.add(n.trim().split(/\s+as\s+/).pop()));
  if (/export default/.test(src)) names.add('default');
  return names;
}

test('all relative imports resolve to existing exports', () => {
  const problems = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]+)\})?\s*from\s*'([^']+)'/g)) {
      if (!m[3].startsWith('.')) continue;
      const target = path.resolve(path.dirname(f), m[3]);
      if (!fs.existsSync(target)) {
        problems.push(`${rel(f)}: missing file ${m[3]}`);
        continue;
      }
      const ex = exportsOf(target);
      if (m[1] && !ex.has('default')) problems.push(`${rel(f)}: no default export in ${m[3]}`);
      for (const n of (m[2] || '').split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (!ex.has(n)) problems.push(`${rel(f)}: ${n} not exported by ${m[3]}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('all RPC methods used by the UI exist on the server', () => {
  const known = new Set([...Object.keys(repoMethods), ...Object.keys(appMethods), ...Object.keys(forgeAppMethods), ...Object.keys(dashboardAppMethods), ...Object.keys(notifyAppMethods), 'bootstrap']);
  const unknown = [];
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\b(?:api|act)\('(\w+)'/g)) {
      if (!known.has(m[1])) unknown.push(`${rel(f)}: ${m[1]}`);
    }
  }
  assert.deepEqual(unknown, []);
});

test('every route in the sidebar has a view component', () => {
  const nav = fs.readFileSync(path.join(root, 'lib/nav.js'), 'utf8');
  const appSvelte = fs.readFileSync(path.join(root, 'App.svelte'), 'utf8');
  const ids = [...nav.matchAll(/\['(\w+)', '[^']+', '[^']+', '[^']+'\]/g)].map((m) => m[1]);
  assert.ok(ids.length >= 16);
  for (const id of ids) assert.match(appSvelte, new RegExp(`\\b${id}: \\w+`), `view "${id}" is not registered in App.svelte`);
});

test('production build is present, keeps the token placeholder, and includes every theme', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  assert.match(html, /content="__GITSTUFF_TOKEN__"/, 'server injects the session token into this placeholder');
  const cssFile = html.match(/href="\/(assets\/[^"]+\.css)"/)?.[1];
  assert.ok(cssFile, 'built index.html should link a stylesheet (run `npm run build`)');
  const css = fs.readFileSync(path.resolve('public', cssFile), 'utf8');
  const themes = JSON.parse(fs.readFileSync(path.join(root, 'lib/theme.js'), 'utf8').match(/THEMES = (\[[^\]]+\])/)[1].replace(/'/g, '"'));
  for (const t of themes) assert.ok(css.includes(`[data-theme=${t}]`), `theme ${t} missing from the built CSS`);
});
