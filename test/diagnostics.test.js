import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticBundle } from '../web/src/lib/diagnostics.js';

test('diagnostic export only contains allowlisted status categories', () => {
  const bundle = diagnosticBundle([
    { name: 'Git', ok: true, detail: 'secret-token C:\\private\\path' },
    { name: 'Repository', ok: false, detail: 'private error text' },
    { name: 'secret-token', ok: true },
  ]);
  const serialized = JSON.stringify(bundle);
  assert.equal(bundle.checks.Git, 'ok');
  assert.equal(bundle.checks.Repository, 'needs-attention');
  assert.equal(bundle.checks['Commit name'], 'unknown');
  assert.equal(diagnosticBundle([], 'Win32').environment.browserPlatform, 'Windows');
  assert.equal(diagnosticBundle([], 'secret-token').environment.browserPlatform, 'unknown');
  assert.doesNotMatch(serialized, /secret|private|path/);
  assert.throws(() => diagnosticBundle(null), /Run health checks/);
});
