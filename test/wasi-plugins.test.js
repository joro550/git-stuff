import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import wabtFactory from 'wabt';
import { git } from '../src/git.js';
import { installWasiPlugin, listWasiPlugins, removeWasiPlugin, runWasiPlugin } from '../src/wasi-plugins.js';

const runtime = process.env.GITSTUFF_WASMTIME || 'wasmtime';
const available = spawnSync(runtime, ['--version'], { encoding: 'utf8' });
const supported = !available.error && /^wasmtime (?:5[2-9]|[6-9]\d|\d{3,})\./.test(available.stdout);

test('WASI plugins use only approved source and enforce output and resource limits', { skip: !supported && 'Wasmtime 52+ not installed' }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-wasi-test-'));
  const previous = process.env.GITSTUFF_HOME;
  process.env.GITSTUFF_HOME = dir;
  const repo = path.join(dir, 'repo');
  const content = 'const html = sanitizer.bypassSecurityTrustHtml(value);\n// @ts-ignore\n';
  const wabt = await wabtFactory();
  async function plugin(name, wat) {
    const module = wabt.parseWat(`${name}.wat`, wat);
    const file = path.join(dir, `${name}.wasm`);
    await fs.writeFile(file, Buffer.from(module.toBinary({}).buffer));
    module.destroy();
    return installWasiPlugin({ name, path: file });
  }
  const request = (id) => ({ id, path: 'example.ts', rev: 'WORKTREE', content });
  try {
    await fs.mkdir(repo);
    await git(repo, ['init', '-q']);
    await fs.writeFile(path.join(repo, 'example.ts'), content);
    await t.test('built-in examples report matching lines and reject changed source', async () => {
      const angular = await runWasiPlugin(repo, request('angular-trust-html'));
      assert.deepEqual(angular.findings.map((item) => item.line), [1]);
      const typescript = await runWasiPlugin(repo, request('typescript-ts-ignore'));
      assert.deepEqual(typescript.findings.map((item) => item.line), [2]);
      await assert.rejects(runWasiPlugin(repo, { ...request('angular-trust-html'), content: 'stale' }), /changed/);
    });
    await t.test('rejects invalid findings and tampered plugins', async () => {
      const item = await plugin('invalid', `(module
        (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1) (data (i32.const 16) "bad\\0a")
        (func (export "_start") i32.const 0 i32.const 16 i32.store i32.const 4 i32.const 4 i32.store
          i32.const 1 i32.const 0 i32.const 1 i32.const 8 call $write drop))`);
      await assert.rejects(runWasiPlugin(repo, request(item.id)), /invalid findings/);
      await fs.appendFile(item.path, 'changed');
      await assert.rejects(runWasiPlugin(repo, request(item.id)), /changed after installation/);
      await removeWasiPlugin({ id: item.id });
      assert.ok(!(await listWasiPlugins()).plugins.some((p) => p.id === item.id));
    });
    await t.test('denies preopened filesystem and socket imports', async () => {
      const fsProbe = await plugin('filesystem', `(module
        (import "wasi_snapshot_preview1" "fd_prestat_get" (func $prestat (param i32 i32) (result i32)))
        (memory (export "memory") 1)
        (func (export "_start") i32.const 3 i32.const 0 call $prestat i32.eqz if unreachable end))`);
      assert.deepEqual((await runWasiPlugin(repo, request(fsProbe.id))).findings, []);
      const netProbe = await plugin('network', `(module
        (import "wasi_snapshot_preview1" "sock_open" (func $socket (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1) (func (export "_start")))`);
      await assert.rejects(runWasiPlugin(repo, request(netProbe.id)), /Plugin failed/);
    });
    await t.test('traps endless execution and excessive linear memory', async () => {
      const loop = await plugin('loop', '(module (func (export "_start") (loop $again br $again)))');
      await assert.rejects(runWasiPlugin(repo, request(loop.id)), /Plugin failed|timed out/);
      const memory = await plugin('memory', '(module (memory (export "memory") 257) (func (export "_start")))');
      await assert.rejects(runWasiPlugin(repo, request(memory.id)), /Plugin failed/);
    });
    await t.test('stops plugins that emit excessive output', async () => {
      const noisy = await plugin('noisy', `(module
        (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 2)
        (func (export "_start")
          i32.const 0 i32.const 16 i32.store i32.const 4 i32.const 60000 i32.store
          (loop $again i32.const 1 i32.const 0 i32.const 1 i32.const 8 call $write drop br $again)))`);
      await assert.rejects(runWasiPlugin(repo, request(noisy.id)), /output exceeded/);
    });
    await t.test('times out a plugin waiting on a WASI clock', async () => {
      const sleeping = await plugin('sleeping', `(module
        (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (func (export "_start")
          i32.const 16 i32.const 1 i32.store
          i32.const 24 i64.const 10000000000 i64.store
          i32.const 0 i32.const 64 i32.const 1 i32.const 96 call $poll drop))`);
      await assert.rejects(runWasiPlugin(repo, request(sleeping.id)), /timed out/);
    });
  } finally {
    if (previous === undefined) delete process.env.GITSTUFF_HOME; else process.env.GITSTUFF_HOME = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
