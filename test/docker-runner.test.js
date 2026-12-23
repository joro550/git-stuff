import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { createDockerMethods } from '../src/docker-runner.js';

test('builds a committed revision with the supplied Dockerfile and manages only owned containers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-docker-test-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'source.txt'), 'committed source');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    const revision = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'source.txt'), 'uncommitted source');
    const id = 'a'.repeat(64);
    const image = `sha256:${'b'.repeat(64)}`;
    let context;
    let runArgs;
    let labels;
    const calls = [];
    const run = async (_command, args, options) => {
      calls.push(args);
      if (args[0] === 'build') {
        const chunks = [];
        for await (const chunk of options.input) chunks.push(chunk);
        context = Buffer.concat(chunks);
        await fs.writeFile(args[args.indexOf('--iidfile') + 1], image);
        options.onOutput(`${'😀'.repeat(270000)}\nbuild succeeded\n`);
        return '';
      }
      if (args[0] === 'run') {
        runArgs = args;
        labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
        return `${id}\n`;
      }
      if (args[0] === 'inspect') return JSON.stringify(labels);
      if (args[0] === 'logs') return 'application output';
      if (args[0] === 'stop' || args[0] === 'rm') return `${id}\n`;
      if (args[0] === 'ps') return JSON.stringify({ ID: id, Names: 'app', State: 'running', Status: 'Up', Ports: '127.0.0.1:8080->80/tcp' });
      throw new Error(`Unexpected docker command: ${args.join(' ')}`);
    };
    const methods = createDockerMethods(run);
    const template = 'FROM scratch\nCOPY source.txt /source.txt\n';
    const started = await methods.dockerStart(dir, { rev: revision, template, ports: [{ host: 8080, container: 80 }] });
    let job;
    for (let i = 0; i < 100; i++) {
      job = await methods.dockerJob(dir, { id: started.id });
      if (job.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job.phase, 'complete', job.error);
    assert.equal(job.container, id);
    assert.ok(Buffer.byteLength(job.output, 'utf8') <= 1024 * 1024);
    assert.match(job.output, /build succeeded/);
    assert.ok(context.includes(Buffer.from(template)));
    assert.ok(context.includes(Buffer.from('committed source')));
    assert.ok(!context.includes(Buffer.from('uncommitted source')));
    assert.ok(runArgs.includes('127.0.0.1:8080:80/tcp'));
    assert.equal((await methods.dockerContainers(dir))[0].id, id);
    assert.equal((await methods.dockerLogs(dir, { id })).output, 'application output');
    await methods.dockerStop(dir, { id });
    await methods.dockerRemove(dir, { id });
    labels['com.gitstuff.managed'] = 'false';
    await assert.rejects(methods.dockerStop(dir, { id }), /not managed/);
    assert.equal(calls.filter((args) => args[0] === 'stop').length, 1);
    await assert.rejects(methods.dockerStart(dir, { rev: revision, template, ports: [{ host: 0, container: 80 }] }), /Ports/);
    assert.equal(await fs.readFile(path.join(dir, 'source.txt'), 'utf8'), 'uncommitted source');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports build failures and never starts a container after a failed build', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-docker-failure-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'source.txt'), 'source');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    const calls = [];
    const methods = createDockerMethods(async (_command, args, options) => {
      calls.push(args[0]);
      if (args[0] === 'build') {
        options.input.destroy();
        throw new Error('Docker daemon unavailable');
      }
      throw new Error('Unexpected Docker command');
    });
    const started = await methods.dockerStart(dir, { rev: 'HEAD', template: 'FROM scratch', ports: [] });
    let job;
    for (let i = 0; i < 100; i++) {
      job = await methods.dockerJob(dir, { id: started.id });
      if (job.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job.phase, 'failed');
    assert.match(job.error, /Docker daemon unavailable/);
    assert.deepEqual(calls, ['build']);
    assert.equal((await methods.dockerLatest(dir)).id, started.id);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
