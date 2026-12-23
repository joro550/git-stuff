import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { duplicateCode } from '../src/duplicate-code.js';
import { runCpuProfile, summarizeCpuProfile } from '../src/cpu-profile.js';

test('jscpd finds duplicate blocks at the requested revision and rejects stale content', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-duplicates-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const text = `function calculate(input) {
  const value = input + 10;
  const doubled = value * 2;
  const label = String(doubled);
  const updated = doubled + value;
  const message = label + String(updated);
  console.log(label, value, doubled);
  console.log(message, updated, label);
  return { value, doubled, label, updated, message };
}
`;
    await fs.writeFile(path.join(dir, 'a.js'), text);
    await fs.writeFile(path.join(dir, 'b.JS'), text);
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    await fs.writeFile(path.join(dir, 'b.JS'), 'export const different = true;\n');
    const current = await duplicateCode(dir, { rev: 'WORKTREE', path: 'a.js', content: text });
    assert.equal(current.matches.length, 0);
    await fs.writeFile(path.join(dir, 'b.JS'), text.replace('updated, message };', 'updated, other };'));
    const partial = await duplicateCode(dir, { rev: 'WORKTREE', path: 'a.js', content: text });
    assert.ok(partial.matches.some(({ first, second }) => first.end - first.start >= 4
      && second.end - second.start >= 4 && first.path !== second.path));
    const old = await duplicateCode(dir, { rev: 'HEAD', path: 'a.js', content: text });
    assert.ok(old.matches.some(({ first, second }) => new Set([first.path, second.path]).size === 2
      && [first.path, second.path].includes('a.js') && [first.path, second.path].includes('b.JS')));
    assert.ok(old.matches[0].first.start >= 1);
    await assert.rejects(duplicateCode(dir, { path: 'a.js', content: 'stale' }), /changed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CPU profile aggregates sampled self and inclusive time without double-counting recursion', () => {
  const frame = (functionName) => ({ functionName, url: 'node:test', lineNumber: 0, columnNumber: 0 });
  const profile = {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2] },
      { id: 2, callFrame: frame('recursive'), children: [3] },
      { id: 3, callFrame: frame('recursive'), children: [4, 5] },
      { id: 4, callFrame: frame('leaf') },
      { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: -1, columnNumber: -1 } },
    ],
    samples: [2, 3, 4, 5], timeDeltas: [2, 3, 5, 100],
  };
  const result = summarizeCpuProfile(profile, process.cwd());
  const recursive = result.functions.find((item) => item.name === 'recursive');
  assert.equal(result.sampledUs, 10);
  assert.equal(recursive.selfUs, 5);
  assert.equal(recursive.totalUs, 10);
  assert.equal(result.idleUs, 100);
  assert.equal(result.idleSamples, 1);
  assert.equal(result.samples, 3);
  assert.equal(result.functions.find((item) => item.name === 'leaf').totalUs, 5);
  assert.throws(() => summarizeCpuProfile({ ...profile, timeDeltas: [1] }, process.cwd()), /invalid CPU profile/);
});

test('Node profiler runs a script with arguments and reports real sampled functions', { timeout: 30000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-cpu-test-'));
  try {
    await fs.writeFile(path.join(dir, 'profile.js'), `function busy() {
  const end = Date.now() + 250;
  while (Date.now() < end) Math.sqrt(Math.random());
}
busy();
console.log(process.argv[2]);
process.exitCode = 3;
`);
    const result = await runCpuProfile(dir, { path: 'profile.js', args: '"hello world"' });
    assert.equal(result.code, 3);
    assert.equal(result.profileError, null);
    assert.match(result.stdout, /hello world/);
    assert.ok(result.profile.sampledUs > 0);
    assert.ok(result.profile.functions.some((item) => item.name === 'busy' && item.file === 'profile.js' && item.selfUs > 0));
    await assert.rejects(runCpuProfile(dir, { path: '../outside.js' }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
