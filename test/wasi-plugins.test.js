import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import wabtFactory from 'wabt';
import { git } from '../src/git.js';
import { installWasiPlugin, listWasiPlugins, removeWasiPlugin, runWasiPlugin, scanWasiRepository } from '../src/wasi-plugins.js';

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
    await t.test('new checks identify code while ignoring comments and quoted text', async () => {
      const sample = [
        '// console.log(fake); any x.subscribe(); debugger;',
        "const text = 'debugger; console.log(x); source.subscribe()';",
        'source.subscribe(value => value);',
        'const value: any = input as unknown as Foo;',
        'const result = value!; if (!flag) {}',
        'console.log(value); debugger;',
        "test.only('example', () => {});",
        'object.only();',
        'switch (value) {',
        '  case 1: break;',
        '}',
        'switch (value) { default: break; }',
        'switch (value) { case 1: assertNever(value); }',
        'switch (value) { case 1: { switch (value) { default: break; } } }',
      ].join('\n');
      await fs.writeFile(path.join(repo, 'checks.ts'), sample);
      const check = (id) => runWasiPlugin(repo, { id, path: 'checks.ts', rev: 'WORKTREE', content: sample });
      assert.deepEqual((await check('angular-subscriptions')).findings.map((item) => item.line), [3]);
      assert.deepEqual((await check('typescript-unsafe')).findings.map((item) => item.line), [4, 4, 5]);
      assert.deepEqual((await check('typescript-debug')).findings.map((item) => item.line), [6, 6, 7]);
      assert.deepEqual((await check('typescript-switch')).findings.map((item) => item.line), [9, 14]);
      const large = 'const value = 1;\n'.repeat(3500);
      await fs.writeFile(path.join(repo, 'valid-large.ts'), large);
      for (const id of ['angular-subscriptions', 'typescript-unsafe', 'typescript-debug', 'typescript-switch']) {
        assert.deepEqual((await runWasiPlugin(repo, { id, path: 'valid-large.ts', rev: 'WORKTREE', content: large })).findings, []);
      }
      await fs.rm(path.join(repo, 'valid-large.ts'));
      const many = 'console.log(value);\n'.repeat(205);
      await fs.writeFile(path.join(repo, 'many.ts'), many);
      const limited = await runWasiPlugin(repo, { id: 'typescript-debug', path: 'many.ts', rev: 'WORKTREE', content: many });
      assert.equal(limited.findings.length, 200);
      assert.match(limited.warning, /first 200/);
      await fs.rm(path.join(repo, 'many.ts'));
    });
    await t.test('repository scans honor revision, selected checks and file limits', async () => {
      await git(repo, ['config', 'user.name', 'Test']);
      await git(repo, ['config', 'user.email', 'test@example.test']);
      await fs.writeFile(path.join(repo, 'large.ts'), 'x'.repeat(65537));
      await fs.writeFile(path.join(repo, 'ignored.txt'), 'console.log("not scanned")');
      await git(repo, ['add', '.']);
      await git(repo, ['commit', '-qm', 'sample']);
      await fs.writeFile(path.join(repo, 'checks.ts'), 'const clean = true;\n');
      const working = await scanWasiRepository(repo, { ids: ['typescript-debug'], rev: 'WORKTREE' });
      assert.equal(working.findings.length, 0);
      assert.ok(working.notices.some((notice) => notice.includes('large.ts')));
      const historical = await scanWasiRepository(repo, { ids: ['typescript-debug', 'typescript-switch'], rev: 'HEAD' });
      assert.ok(historical.findings.some((finding) => finding.path === 'checks.ts' && finding.line === 6));
      assert.ok(historical.findings.some((finding) => finding.path === 'checks.ts' && finding.line === 9));
      assert.ok(historical.findings.every((finding) => !finding.plugin.includes('unsafe')));
      assert.notEqual(historical.revision, 'HEAD');
      await fs.writeFile(path.join(repo, 'test.js'), 'console.log("js"); const obj = { any: 1 };\n');
      const js = await scanWasiRepository(repo, { ids: ['typescript-debug', 'typescript-unsafe'], rev: 'WORKTREE' });
      assert.ok(js.findings.some((finding) => finding.path === 'test.js' && finding.plugin.includes('debug')));
      assert.ok(!js.findings.some((finding) => finding.path === 'test.js' && finding.plugin.includes('unsafe')));
      const limitDir = path.join(repo, '000-limits');
      await fs.mkdir(limitDir);
      try {
        for (let i = 0; i < 201; i++) await fs.link(path.join(repo, 'large.ts'), path.join(limitDir, `${String(i).padStart(3, '0')}.ts`));
        const capped = await scanWasiRepository(repo, { ids: ['typescript-debug'], rev: 'WORKTREE' });
        assert.equal(capped.scanned, 0);
        assert.ok(capped.hasMore);
        assert.ok(capped.notices.some((notice) => /Only 200 of \d+ remaining matching files/.test(notice)));
        assert.ok(capped.notices.some((notice) => notice.startsWith('200 file(s)')));
        const next = await scanWasiRepository(repo, { ids: ['typescript-debug'], rev: capped.revision, after: capped.nextAfter });
        assert.equal(next.hasMore, false);
        assert.ok(next.findings.some((finding) => finding.path === 'test.js'));
      } finally { await fs.rm(limitDir, { recursive: true, force: true }); }
      await assert.rejects(scanWasiRepository(repo, { ids: ['typescript-debug', 'typescript-debug'] }), /Select one or more/);
      await assert.rejects(scanWasiRepository(repo, { ids: ['typescript-ts-ignore'] }), /Select one or more/);
      await assert.rejects(scanWasiRepository(repo, { ids: ['typescript-debug'], after: 'missing.ts' }), /position is no longer available/);
    });
    await t.test('continues at a file boundary when a batch reaches its finding limit', async () => {
      const burstRepo = path.join(dir, 'burst-repo');
      await fs.mkdir(burstRepo);
      await git(burstRepo, ['init', '-q']);
      const burst = 'source.subscribe(); const x: any = source!; console.log(x); switch (x) { case 1: break; }\n'.repeat(205);
      await fs.writeFile(path.join(burstRepo, 'a.ts'), burst);
      await fs.writeFile(path.join(burstRepo, 'b.ts'), burst);
      const ids = ['angular-subscriptions', 'typescript-unsafe', 'typescript-debug', 'typescript-switch'];
      const first = await scanWasiRepository(burstRepo, { ids, rev: 'WORKTREE' });
      assert.equal(first.findings.length, 800);
      assert.equal(first.nextAfter, 'a.ts');
      assert.ok(first.hasMore);
      assert.ok(first.notices.some((notice) => notice.includes('1,000-finding')));
      const second = await scanWasiRepository(burstRepo, { ids, rev: first.revision, after: first.nextAfter });
      assert.equal(second.findings.length, 800);
      assert.equal(second.hasMore, false);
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
