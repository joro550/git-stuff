import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { git, gitOut } from './git.js';
import { executeDocker, parsePorts, rootAndLabel, tailLog } from './docker-runner.js';
import { likelyTest } from './test-paths.js';

const SHA = /^[a-f0-9]{40,64}$/;
const MAX_SUGGESTIONS = 50;

export function testStem(file) {
  return path.posix.basename(file).replace(/\.[^.]+$/, '')
    .replace(/^test[_\-.]/i, '').replace(/(?:[._-](?:test|tests|spec)|Tests?)$/i, '').toLowerCase();
}

export async function suggestPrTests(root, head, base) {
  if (!base || !SHA.test(base)) return { tests: [], warning: 'The PR base commit is unavailable; test suggestions were not computed.' };
  const mergeBase = await gitOut(root, ['merge-base', base, head]);
  if (!SHA.test(mergeBase)) throw new Error('Git returned an invalid merge base');
  const [changedResult, treeResult] = await Promise.all([
    git(root, ['diff', '--name-only', '-z', mergeBase, head, '--'], { maxBuffer: 16 * 1024 * 1024 }),
    git(root, ['ls-tree', '-r', '--name-only', '-z', head], { maxBuffer: 16 * 1024 * 1024 }),
  ]);
  const changed = changedResult.stdout.split('\0').filter(Boolean);
  const tracked = treeResult.stdout.split('\0').filter(Boolean);
  const changedSet = new Set(changed);
  const names = new Set(changed.filter((file) => !likelyTest(file)).map(testStem).filter((name) => name && name !== 'index'));
  const candidates = tracked.filter((file) => likelyTest(file) && (changedSet.has(file) || names.has(testStem(file))));
  return {
    tests: candidates.slice(0, MAX_SUGGESTIONS).map((file) => ({ path: file, reason: changedSet.has(file) ? 'changed in PR' : 'matching file name' })),
    warning: candidates.length > MAX_SUGGESTIONS ? `Only the first ${MAX_SUGGESTIONS} suggested tests are shown.` : null,
    mergeBase,
  };
}

export function createPrVerificationMethods({ resolveHead, docker, run = executeDocker, interval = 500 }) {
  const jobs = new Map();
  const publicJob = (job) => {
    const { root: _root, ...result } = job;
    return result;
  };

  async function work(job, template, command, ports) {
    try {
      const resolved = await resolveHead(job.root, { number: job.number, sha: job.sha, includeBase: true });
      if (resolved.sha !== job.sha) throw new Error('The resolved PR head does not match the selected commit');
      job.ref = resolved.ref;
      job.forge = resolved.forge || null;
      job.baseSha = resolved.baseSha || null;
      job.headCheck = 'current';
      job.phase = 'suggesting';
      try {
        const suggestions = await suggestPrTests(job.root, job.sha, job.baseSha);
        job.suggestions = suggestions.tests;
        job.mergeBase = suggestions.mergeBase || null;
        if (suggestions.warning) job.warnings.push(suggestions.warning);
      } catch (err) {
        job.warnings.push(`Test suggestions unavailable: ${err.message}`);
      }

      job.phase = 'building';
      const started = await docker.dockerStart(job.root, { rev: job.sha, template, ports });
      if (started.revision !== job.sha) throw new Error('Docker resolved a different commit');
      let build;
      do {
        build = await docker.dockerJob(job.root, { id: started.id });
        job.buildOutput = build.output;
        if (!build.finished) await new Promise((resolve) => setTimeout(resolve, interval));
      } while (!build.finished);
      if (build.warning) job.warnings.push(build.warning);
      if (build.phase !== 'complete' || !build.container) throw new Error(build.error || 'Docker did not start a container');
      job.container = build.container;
      job.imageTag = build.imageTag;
      job.phase = 'testing';
      const result = await run('docker', ['exec', job.container, '/bin/sh', '-lc', command], {
        cwd: job.root, timeout: 10 * 60 * 1000, allowExit: true,
        onOutput: (text) => { job.testOutput = tailLog(job.testOutput + text); },
      });
      job.testExit = result.code;
      job.outcome = result.code === 0 ? 'passed' : 'failed';
    } catch (err) {
      job.outcome = 'error';
      job.error = err.message;
      if (/timed out/i.test(err.message) && job.phase === 'testing') job.warnings.push('The test command may still be running inside the container after the Docker CLI timed out.');
    } finally {
      if (job.container) {
        try { job.containerOutput = (await docker.dockerLogs(job.root, { id: job.container })).output; }
        catch (err) { job.warnings.push(`Container logs unavailable: ${err.message}`); }
        try {
          const container = (await docker.dockerContainers(job.root)).find((item) => item.id === job.container);
          if (!container) throw new Error('The container is no longer present');
          job.containerState = container.state;
          job.containerHealth = container.health || null;
          job.bindings = container.bindings || [];
          if (container.detailsError) job.warnings.push(container.detailsError);
        } catch (err) { job.warnings.push(`Container status unavailable: ${err.message}`); }
      }
      if (job.headCheck === 'current') {
        try {
          const current = await resolveHead(job.root, { number: job.number, sha: job.sha, includeBase: true });
          if (current.sha !== job.sha || (current.baseSha || null) !== job.baseSha
            || JSON.stringify(current.forge || null) !== JSON.stringify(job.forge)) throw new Error('The PR host, head or base changed');
        }
        catch (err) { job.headCheck = 'unknown'; job.warnings.push(`Could not confirm the PR host, head and base are still current: ${err.message}`); }
      }
      job.phase = 'finished';
      job.finished = Date.now();
    }
  }

  return {
    async prVerificationStart(cwd, p) {
      if (!/^[1-9]\d*$/.test(String(p.number ?? ''))) throw new Error('Select a pull request');
      if (typeof p.sha !== 'string' || !SHA.test(p.sha)) throw new Error('The exact PR head commit is required');
      if (typeof p.template !== 'string' || !p.template.trim() || Buffer.byteLength(p.template) > 128 * 1024 || p.template.includes('\0')) throw new Error('Enter a Dockerfile template of at most 128 KiB');
      if (typeof p.command !== 'string' || !p.command.trim() || Buffer.byteLength(p.command) > 8192 || p.command.includes('\0')) throw new Error('Enter a test command of at most 8 KiB');
      const ports = parsePorts(p.ports);
      const { root } = await rootAndLabel(cwd);
      if ([...jobs.values()].some((job) => job.root === root && !job.finished)) throw new Error('A PR verification is already running for this repository');
      if ([...jobs.values()].filter((job) => !job.finished).length >= 4) throw new Error('Too many PR verifications are running');
      const job = {
        id: randomUUID(), root, number: String(p.number), sha: p.sha, baseSha: null, mergeBase: null,
        started: Date.now(), finished: null, phase: 'resolving', outcome: null, error: null, warnings: [],
        ref: null, forge: null, headCheck: 'unknown', suggestions: [], container: null, imageTag: null,
        command: p.command, ports, testExit: null, containerState: null, containerHealth: null, bindings: [],
        buildOutput: '', testOutput: '', containerOutput: '',
      };
      for (const [key, item] of jobs) if (item.finished && Date.now() - item.finished > 60 * 60 * 1000) jobs.delete(key);
      while (jobs.size >= 20) {
        const oldest = [...jobs.entries()].find(([, item]) => item.finished);
        if (!oldest) break;
        jobs.delete(oldest[0]);
      }
      jobs.set(job.id, job);
      void work(job, p.template, p.command, ports);
      return publicJob(job);
    },
    async prVerificationJob(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const job = jobs.get(p.id);
      if (!job || job.root !== root) throw new Error('PR verification is unavailable; the server may have restarted');
      return publicJob(job);
    },
    async prVerificationLatest(cwd, p) {
      const { root } = await rootAndLabel(cwd);
      const job = [...jobs.values()].reverse().find((item) => item.root === root && item.number === String(p.number));
      return job ? publicJob(job) : null;
    },
  };
}
