import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileCoverage, parseLcov } from '../src/coverage.js';

test('LCOV line counts merge records and preserve uncovered lines', () => {
  const root = path.resolve('fixture');
  const source = path.join(root, 'src', 'a.ts');
  const report = 'TN:one\nSF:src/a.ts\nDA:1,0\nDA:2,2\nend_of_record\nTN:two\nSF:src/a.ts\nDA:2,3\nend_of_record\nSF:src/b.ts\nDA:1,9\nend_of_record\n';
  assert.deepEqual(parseLcov(report, root, source), { 1: 0, 2: 5 });
  assert.throws(() => parseLcov('SF:src/a.ts\nDA:0,1\nend_of_record\n', root, source), /Invalid LCOV/);
  assert.throws(() => parseLcov('SF:src/a.ts\nDA:1,1\n', root, source), /end_of_record/);
});

test('coverage requires a matching local source and repository-local report', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-coverage-'));
  try {
    await fs.mkdir(path.join(dir, 'coverage'));
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(dir, 'coverage', 'lcov.info'), 'SF:a.ts\nDA:1,0\nend_of_record\n');
    const params = { path: 'a.ts', content: 'export const a = 1;\n' };
    assert.deepEqual((await fileCoverage(dir, params)).lines, { 1: 0 });
    await assert.rejects(fileCoverage(dir, { ...params, content: 'old' }), /differs/);
    await assert.rejects(fileCoverage(dir, { ...params, report: '../other' }), /inside/);
    await fs.writeFile(path.join(dir, 'coverage', 'lcov.info'), 'SF:other.ts\nDA:1,1\nend_of_record\n');
    await assert.rejects(fileCoverage(dir, params), /No line coverage/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
