import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { createPrVerificationMethods, suggestPrTests } from '../src/pr-verification.js';
import { executeDocker } from '../src/docker-runner.js';
import { parseDockerPorts } from '../web/src/lib/docker-ports.js';
import { createServer } from '../src/server.js';

const forge = { type: 'github', apiUrl: 'https://fixture.invalid', repo: 'fixture/repo', project: null };

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-pr-verify-test-'));
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.name', 'Test']);
  await git(dir, ['config', 'user.email', 'test@example.test']);
  await fs.mkdir(path.join(dir, 'src'));
  await fs.mkdir(path.join(dir, 'tests'));
  await fs.writeFile(path.join(dir, 'src', 'cart.js'), 'old');
  await fs.writeFile(path.join(dir, 'tests', 'cart.test.js'), 'test');
  await fs.writeFile(path.join(dir, 'tests', 'unrelated.test.js'), 'test');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'base']);
  const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  await fs.writeFile(path.join(dir, 'src', 'cart.js'), 'new');
  await fs.writeFile(path.join(dir, 'tests', 'changed.test.js'), 'new test');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'head']);
  const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  return { dir, base, head };
}

async function finished(methods, dir, id) {
  for (let i = 0; i < 200; i++) {
    const job = await methods.prVerificationJob(dir, { id });
    if (job.finished) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Verification did not finish');
}

test('suggests changed and matching test files at the exact PR head', async () => {
  const { dir, base, head } = await fixture();
  try {
    await fs.writeFile(path.join(dir, 'tests', 'cart.test.js'), 'uncommitted');
    const result = await suggestPrTests(dir, head, base);
    assert.deepEqual(result.tests, [
      { path: 'tests/cart.test.js', reason: 'matching file name' },
      { path: 'tests/changed.test.js', reason: 'changed in PR' },
    ]);
    assert.match((await suggestPrTests(dir, head, null)).warning, /base commit is unavailable/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('verifies the PR head, runs the configured command and keeps the container', async () => {
  const { dir, base, head } = await fixture();
  try {
    const container = 'a'.repeat(64);
    const calls = [];
    const docker = {
      async dockerStart(_cwd, params) { calls.push(['start', params]); return { id: 'build', revision: head }; },
      async dockerJob() { return { finished: Date.now(), phase: 'complete', container, imageTag: 'managed:tag', output: 'build output' }; },
      async dockerLogs(_cwd, p) { assert.equal(p.id, container); return { output: 'app output' }; },
      async dockerContainers() { return [{ id: container, state: 'running', health: 'healthy', bindings: [] }]; },
    };
    const methods = createPrVerificationMethods({
      docker, interval: 1,
      resolveHead: async (_cwd, p) => { calls.push(['resolve', p]); return { sha: head, baseSha: base, ref: '#1', forge }; },
      run: async (_name, args, options) => {
        calls.push(['exec', args]);
        options.onOutput('test output');
        return { code: 0 };
      },
    });
    const started = await methods.prVerificationStart(dir, { number: 1, sha: head, template: 'FROM scratch', command: 'npm test', ports: [] });
    const job = await finished(methods, dir, started.id);
    assert.equal(job.outcome, 'passed');
    assert.equal(job.testExit, 0);
    assert.equal(job.container, container);
    assert.equal(job.buildOutput, 'build output');
    assert.equal(job.testOutput, 'test output');
    assert.equal(job.containerOutput, 'app output');
    assert.equal(job.containerState, 'running');
    assert.equal(job.containerHealth, 'healthy');
    assert.equal(job.headCheck, 'current');
    assert.deepEqual(job.forge, forge);
    assert.equal(job.suggestions.length, 2);
    assert.equal(calls.find(([kind]) => kind === 'start')[1].rev, head);
    assert.deepEqual(calls.find(([kind]) => kind === 'exec')[1], ['exec', container, '/bin/sh', '-lc', 'npm test']);
    assert.equal((await methods.prVerificationLatest(dir, { number: 1 })).id, job.id);
    assert.equal(await methods.prVerificationLatest(dir, { number: 2 }), null);
    assert.equal(calls.filter(([kind]) => kind === 'resolve').length, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('reports failed tests and a changed PR host without claiming a pass', async () => {
  const { dir, base, head } = await fixture();
  try {
    let checks = 0;
    const methods = createPrVerificationMethods({
      resolveHead: async () => ({ sha: head, baseSha: base, forge: ++checks > 1 ? { ...forge, repo: 'other/repo' } : forge }),
      docker: {
        async dockerStart() { return { id: 'build', revision: head }; },
        async dockerJob() { return { finished: Date.now(), phase: 'complete', container: 'b'.repeat(64), output: '' }; },
        async dockerLogs() { return { output: '' }; },
        async dockerContainers() { return [{ id: 'b'.repeat(64), state: 'running' }]; },
      },
      run: async (_name, _args, options) => { options.onOutput('test failed'); return { code: 1 }; },
    });
    const { id } = await methods.prVerificationStart(dir, { number: 1, sha: head, template: 'FROM scratch', command: 'test', ports: [] });
    const job = await finished(methods, dir, id);
    assert.equal(job.outcome, 'failed');
    assert.equal(job.testExit, 1);
    assert.equal(job.headCheck, 'unknown');
    assert.match(job.warnings.join(' '), /PR host, head or base changed/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('does not build when the selected PR head has changed', async () => {
  const { dir, head } = await fixture();
  try {
    let built = false;
    const methods = createPrVerificationMethods({
      resolveHead: async () => { throw new Error('The pull request head changed'); },
      docker: { async dockerStart() { built = true; } },
    });
    const { id } = await methods.prVerificationStart(dir, { number: 1, sha: head, template: 'FROM scratch', command: 'test', ports: [] });
    const job = await finished(methods, dir, id);
    assert.equal(job.outcome, 'error');
    assert.match(job.error, /head changed/);
    assert.equal(built, false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('prevents concurrent verification in one repository', async () => {
  const { dir, head } = await fixture();
  let release;
  try {
    const gate = new Promise((resolve) => { release = resolve; });
    const methods = createPrVerificationMethods({
      resolveHead: async () => { await gate; throw new Error('test complete'); },
      docker: {},
    });
    const params = { number: 1, sha: head, template: 'FROM scratch', command: 'test', ports: [] };
    const started = await methods.prVerificationStart(dir, params);
    await assert.rejects(methods.prVerificationStart(dir, params), /already running/);
    release();
    assert.equal((await finished(methods, dir, started.id)).outcome, 'error');
  } finally { release?.(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('reports a test timeout and preserves available container logs', async () => {
  const { dir, head } = await fixture();
  try {
    const container = 'c'.repeat(64);
    const methods = createPrVerificationMethods({
      resolveHead: async () => ({ sha: head, baseSha: null, forge }),
      docker: {
        async dockerStart() { return { id: 'build', revision: head }; },
        async dockerJob() { return { finished: Date.now(), phase: 'complete', container, output: '' }; },
        async dockerLogs() { return { output: 'application logs' }; },
        async dockerContainers() { return [{ id: container, state: 'running' }]; },
      },
      run: async (_name, _args, options) => { options.onOutput('partial test output'); throw new Error('docker timed out'); },
    });
    const { id } = await methods.prVerificationStart(dir, { number: 1, sha: head, template: 'FROM scratch', command: 'test', ports: [] });
    const job = await finished(methods, dir, id);
    assert.equal(job.outcome, 'error');
    assert.equal(job.testExit, null);
    assert.equal(job.testOutput, 'partial test output');
    assert.equal(job.containerOutput, 'application logs');
    assert.match(job.warnings.join(' '), /may still be running/);
    assert.match(job.warnings.join(' '), /base commit is unavailable/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('preserves nonzero command exit codes and parses automatic host ports', async () => {
  const result = await executeDocker(process.execPath, ['-e', 'process.stdout.write("failure"); process.exit(7)'], { allowExit: true });
  assert.equal(result.code, 7);
  assert.equal(result.output, 'failure');
  await assert.rejects(executeDocker(process.execPath, ['-e', 'process.exit(7)']), /exit 7/);
  assert.deepEqual(parseDockerPorts('auto:3000, 8080:80'), [{ host: 0, container: 3000 }, { host: 8080, container: 80 }]);
  assert.throws(() => parseDockerPorts('auto:0'), /Ports/);
  assert.throws(() => parseDockerPorts('8080:80, 8080:81'), /unique/);
});

test('exposes verification through the authenticated repository API', async () => {
  const { dir } = await fixture();
  const server = createServer({ initialRepo: dir });
  try {
    const port = await server.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const html = await (await fetch(url)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)[1];
    const request = (headers) => fetch(`${url}/api/prVerificationStart`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ repo: dir, number: 1, sha: 'not-a-commit', template: 'FROM scratch', command: 'test', ports: [] }),
    });
    assert.equal((await request({})).status, 401);
    const response = await request({ 'X-GitStuff-Token': token });
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.match(payload.error, /exact PR head/);
  } finally {
    server.server.closeAllConnections();
    await new Promise((resolve) => server.server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
