import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { createComposeMethods } from '../src/docker-compose.js';
import { executeDocker } from '../src/docker-runner.js';

async function awaitJob(methods, dir, id) {
  for (let i = 0; i < 200; i++) {
    const job = await methods.dockerComposeJob(dir, { id });
    if (job.finished) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Compose job timed out');
}

test('prepares an isolated Compose snapshot, labels services and removes only its project', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-compose-test-'));
  let project;
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'source.txt'), 'committed');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    await fs.writeFile(path.join(dir, 'source.txt'), 'modified');
    const calls = [];
    let variablePath;
    let override;
    const id = 'a'.repeat(64);
    const run = async (command, args, options) => {
      if (command === 'tar') return executeDocker(command, args, options);
      calls.push(args);
      if (args[0] === 'compose') {
        variablePath = args.includes('--env-file') ? args[args.indexOf('--env-file') + 1] : null;
        assert.ok(!Object.hasOwn(options.env, 'GITHUB_TOKEN'));
        assert.equal(await fs.readFile(variablePath, 'utf8'), "SECRET='value\\'$test'\n");
        assert.equal(await fs.readFile(path.join(options.cwd, 'source.txt'), 'utf8'), 'committed');
        if (args.includes('config')) return JSON.stringify({ services: { app: { build: { context: '.' } }, db: { image: 'example' } } });
        override = JSON.parse(await fs.readFile(args[args.lastIndexOf('-f') + 1], 'utf8'));
        options.onOutput("received value'");
        options.onOutput('$test in output\n');
        return '';
      }
      if (args[0] === 'ps') return `${id}\n`;
      if (args[0] === 'stop' || args[0] === 'rm') return `${id}\n`;
      if (args[0] === 'network' && args[1] === 'ls') return '';
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    };
    const methods = createComposeMethods(run);
    const started = await methods.dockerComposeStart(dir, {
      rev: 'HEAD', config: { kind: 'editor', text: 'services:\n  app:\n    build: .\n  db:\n    image: example\n' },
      primary: 'app', template: 'FROM scratch\n', environment: [{ name: 'SECRET', value: "value'$test", secret: true }],
    });
    project = started.project;
    const job = await awaitJob(methods, dir, started.id);
    assert.equal(job.phase, 'complete', job.error);
    assert.equal(override.services.app.labels['com.gitstuff.compose'], project);
    assert.equal(override.services.db.labels['com.gitstuff.managed'], 'true');
    assert.match(override.services.app.image, /^gitstuff-[a-f0-9]{24}:/);
    assert.equal(override.services.app.build.context.endsWith(`${path.sep}source`), true);
    await assert.rejects(fs.access(variablePath));
    assert.ok(!JSON.stringify(job).includes("value'$test"));
    assert.match(job.output, /\[REDACTED\]/);
    assert.equal((await methods.dockerComposeProjects(dir))[0].project, project);
    await methods.dockerComposeStop(dir, { project });
    await methods.dockerComposeRemove(dir, { project });
    assert.equal((await methods.dockerComposeProjects(dir)).length, 0);
    assert.equal(calls.filter((args) => args[0] === 'stop').length, 1);
    project = null;
  } finally {
    if (project) await fs.rm(path.join(os.tmpdir(), 'gitstuff-compose', project), { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejects unsafe symlinks in Compose snapshots', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-compose-links-'));
  let project;
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const hash = (await git(dir, ['hash-object', '-w', '--stdin'], { input: '../outside' })).stdout.trim();
    await git(dir, ['update-index', '--add', '--cacheinfo', `120000,${hash},link`]);
    await git(dir, ['commit', '-qm', 'link']);
    const methods = createComposeMethods(async () => { throw new Error('Unexpected external command'); });
    const started = await methods.dockerComposeStart(dir, { rev: 'HEAD', config: { kind: 'editor', text: 'services: {}' } });
    project = started.project;
    const job = await awaitJob(methods, dir, started.id);
    assert.equal(job.phase, 'failed');
    assert.match(job.error, /symbolic links/);
  } finally {
    if (project) await fs.rm(path.join(os.tmpdir(), 'gitstuff-compose', project), { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports committed Compose configuration failures and cleans up secret files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-compose-error-'));
  let project;
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  app:\n    build: .\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    let variablePath;
    let dockerCalls = 0;
    const methods = createComposeMethods(async (command, args, options) => {
      if (command === 'tar') return executeDocker(command, args, options);
      if (args[0] === 'compose') {
        dockerCalls++;
        variablePath = args[args.indexOf('--env-file') + 1];
        throw new Error('invalid configuration: sample-secret');
      }
      if (args[0] === 'ps' || (args[0] === 'network' && args[1] === 'ls')) return '';
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    const missing = await methods.dockerComposeStart(dir, { rev: 'HEAD', config: { kind: 'file', path: 'missing.yaml' } });
    project = missing.project;
    assert.match((await awaitJob(methods, dir, missing.id)).error, /not present/);
    assert.equal(dockerCalls, 0);
    await methods.dockerComposeRemove(dir, { project });
    project = null;
    const started = await methods.dockerComposeStart(dir, { rev: 'HEAD', config: { kind: 'file', path: 'compose.yaml' },
      environment: [{ name: 'TOKEN', value: 'sample-secret', secret: true }] });
    project = started.project;
    const result = await awaitJob(methods, dir, started.id);
    assert.equal(result.phase, 'failed');
    assert.match(result.error, /invalid configuration: \[REDACTED\]/);
    assert.ok(!JSON.stringify(result).includes('sample-secret'));
    await assert.rejects(fs.access(variablePath));
    assert.equal(dockerCalls, 1);
    await methods.dockerComposeRemove(dir, { project });
    project = null;
  } finally {
    if (project) await fs.rm(path.join(os.tmpdir(), 'gitstuff-compose', project), { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});
