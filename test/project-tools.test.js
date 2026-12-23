import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { angularAccessibility, runProjectTests } from '../src/project-tools.js';

test('test commands report their actual exit status and output', async () => {
  const command = `"${process.execPath}" -e "console.log('hello'); process.exit(3)"`;
  const result = await runProjectTests(process.cwd(), { command });
  assert.equal(result.code, 3);
  assert.match(result.stdout, /hello/);
  assert.equal(result.reason, null);
});

test('Angular accessibility uses enabled project ESLint rules and rejects stale files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-a11y-'));
  try {
    const bin = path.join(dir, 'node_modules', 'eslint', 'bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'eslint.js'), `
      if (process.argv.includes('--print-config')) {
        console.log(JSON.stringify({ rules: { '@angular-eslint/template/alt-text': 'error', 'other/rule': 'warn' } }));
      } else {
        console.log(JSON.stringify([{ messages: [
          { ruleId: '@angular-eslint/template/alt-text', message: 'Missing alt', severity: 2, line: 1, column: 1 },
          { ruleId: 'other/rule', message: 'Other', severity: 1, line: 1, column: 1 }
        ] }]));
        process.exitCode = 1;
      }
    `);
    await fs.writeFile(path.join(dir, 'a.html'), '<img>\n');
    const result = await angularAccessibility(dir, { path: 'a.html', content: '<img>\n' });
    assert.deepEqual(result.rules, ['@angular-eslint/template/alt-text']);
    assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0].message, 'Missing alt');
    await assert.rejects(angularAccessibility(dir, { path: 'a.html', content: 'old' }), /changed/);
    await assert.rejects(angularAccessibility(dir, { path: '../outside.html', content: '' }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
