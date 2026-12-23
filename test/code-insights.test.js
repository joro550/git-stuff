import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { deadCodeCandidates, semanticDiff, testSuggestions } from '../src/code-insights.js';
import { startExecution, executionStatus, controlExecution } from '../src/execution-visualizer.js';

test('semantic diff and test suggestions compare actual revisions without claiming assertions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-insights-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const before = 'export function check(x) { if (x > 0) return oldCall(x); return false; }\n';
    const after = 'export function check(x) { if (x >= 0) return newCall(x); return false; }\n';
    await fs.writeFile(path.join(dir, 'check.js'), before);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    await fs.writeFile(path.join(dir, 'check.js'), after);
    const input = { path: 'check.js', rev: 'WORKTREE', content: after, base: 'HEAD' };
    const result = await semanticDiff(dir, input);
    assert.ok(result.changes.some((change) => change.kind === 'condition' && change.before.text === 'x > 0' && change.after.text === 'x >= 0'));
    assert.ok(result.changes.some((change) => change.kind === 'call' && change.after.text === 'newCall(x)'));
    const suggestions = await testSuggestions(dir, input);
    assert.ok(suggestions.suggestions.some((item) => item.includes('both outcomes')));
    assert.match(suggestions.scaffold, /test\.todo/);
    await assert.rejects(semanticDiff(dir, { ...input, content: 'stale' }), /changed/);
    const unchanged = await semanticDiff(dir, { ...input, rev: 'HEAD', content: before });
    assert.deepEqual(unchanged.changes, []);
    await fs.writeFile(path.join(dir, 'new.js'), after);
    const added = await semanticDiff(dir, { ...input, path: 'new.js' });
    assert.equal(added.baseMissing, true);
    assert.ok(added.changes.some((change) => !change.before && change.after));
    const renamed = await semanticDiff(dir, { ...input, path: 'new.js', basePath: 'check.js' });
    assert.equal(renamed.baseMissing, false);
    assert.ok(renamed.changes.some((change) => change.kind === 'condition' && change.before.text === 'x > 0'));
    await assert.rejects(semanticDiff(dir, { ...input, basePath: '../other.js' }), /repository-relative/);
    const complex = 'f();\n'.repeat(5001);
    await fs.writeFile(path.join(dir, 'complex.js'), complex);
    await assert.rejects(semanticDiff(dir, { ...input, path: 'complex.js', content: complex }), /complexity limit/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('dead-code candidates consider other files and optional LCOV as limited evidence', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-unused-'));
  try {
    await git(dir, ['init', '-q']);
    const source = 'function unused() { return 1; }\nfunction used() { return 2; }\nexport function exported() {}\n';
    await fs.writeFile(path.join(dir, 'source.js'), source);
    await fs.writeFile(path.join(dir, 'other.js'), 'used();\n');
    await fs.writeFile(path.join(dir, 'coverage.info'), 'SF:source.js\nDA:1,0\nend_of_record\n');
    const result = await deadCodeCandidates(dir, { path: 'source.js', rev: 'WORKTREE', content: source, report: 'coverage.info' });
    assert.deepEqual(result.candidates, [{ name: 'unused', line: 1, coverage: 0 }]);
    await assert.rejects(deadCodeCandidates(dir, { path: 'source.js', content: 'stale' }), /changed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Node visualizer steps into a real call and reports local values', { timeout: 30000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-debug-'));
  let id;
  try {
    await fs.writeFile(path.join(dir, 'sample.test.js'), 'function work(value) {\n  const answer = value + 1;\n  return answer;\n}\nconsole.log(work(41));\n');
    ({ id } = await startExecution(dir, { path: 'sample.test.js' }));
    async function waitFor(predicate) {
      for (let i = 0; i < 150; i++) {
        const status = await executionStatus(dir, { id });
        if (predicate(status)) return status;
        if (status.state === 'exited') throw new Error(`Debuggee exited early: ${status.reason || status.output}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Timed out waiting for debugger');
    }
    let status = await waitFor((value) => value.state === 'paused');
    for (let i = 0; i < 12 && !status.locals.some((item) => item.name === 'value' && item.value === '41'); i++) {
      await controlExecution(dir, { id, action: 'into' });
      status = await waitFor((value) => value.state === 'paused');
    }
    assert.ok(status.frames.some((frame) => frame.name === 'work'));
    assert.ok(status.locals.some((item) => item.name === 'value' && item.value === '41'));
    assert.ok(status.source.some((line) => line.current && line.text.includes('answer')));
    await controlExecution(dir, { id, action: 'continue' });
    status = await waitFor((value) => value.state === 'exited');
    assert.equal(status.code, 0);
    assert.match(status.output, /42/);
    await assert.rejects(startExecution(dir, { path: '../outside.js' }), /inside/);
  } finally {
    if (id) await controlExecution(dir, { id, action: 'stop' });
    await fs.rm(dir, { recursive: true, force: true });
  }
});
