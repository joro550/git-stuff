import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { parseFrame, resolveStackTrace } from '../src/stack-traces.js';

test('parses Node, browser, .NET and Python frames', () => {
  assert.deepEqual(parseFrame('    at run (C:\\repo\\foo.js:12:34)'), { format: 'javascript', location: 'C:\\repo\\foo.js', line: 12, column: 34 });
  assert.equal(parseFrame('run@http://localhost:3000/main.js:5:9').location, 'http://localhost:3000/main.js');
  assert.equal(parseFrame('   at Foo.Bar() in C:\\repo\\Foo.cs:line 42').line, 42);
  assert.equal(parseFrame('  File "src/main.py", line 7, in main').location, 'src/main.py');
});

test('resolves local source maps and reports ambiguous or remote maps', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-stack-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    for (const folder of ['dist', 'src', 'other']) await fs.mkdir(path.join(dir, folder));
    await fs.writeFile(path.join(dir, 'src', 'original.ts'), 'export const original = 1;\n');
    await fs.writeFile(path.join(dir, 'src', 'same.py'), 'pass\n');
    await fs.writeFile(path.join(dir, 'other', 'same.py'), 'pass\n');
    await fs.writeFile(path.join(dir, 'dist', 'bundle.js'), 'x;\n//# sourceMappingURL=bundle.js.map\n');
    await fs.writeFile(path.join(dir, 'dist', 'bundle.js.map'), JSON.stringify({ version: 3, sources: ['../src/original.ts'], names: [], mappings: 'AAAA' }));
    const inlineMap = Buffer.from(JSON.stringify({ version: 3, sources: ['../src/original.ts'], names: [], mappings: 'AAAA' })).toString('base64');
    await fs.writeFile(path.join(dir, 'dist', 'inline.js'), `x;\n//# sourceMappingURL=data:application/json;base64,${inlineMap}\n`);
    await fs.writeFile(path.join(dir, 'dist', 'remote.js'), 'x;\n//# sourceMappingURL=https://example.test/remote.map\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'sources']);
    const revision = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'dist', 'bundle.js.map'), 'broken');
    const trace = [
      'Error: broken',
      '    at run (http://localhost:4200/bundle.js:1:1)',
      '    at run (http://localhost:4200/remote.js:1:1)',
      '    at run (http://localhost:4200/inline.js:1:1)',
      '  File "same.py", line 1, in main',
    ].join('\n');
    const result = await resolveStackTrace(dir, { rev: revision, trace, buildDir: 'dist' });
    assert.equal(result.lines[1].target.path, 'src/original.ts');
    assert.equal(result.lines[1].target.line, 1);
    assert.equal(result.lines[1].mapped, true);
    assert.match(result.lines[2].note, /Remote or absolute/);
    assert.equal(result.lines[2].target.path, 'dist/remote.js');
    assert.equal(result.lines[3].target.path, 'src/original.ts');
    assert.equal(result.lines[3].mapped, true);
    assert.match(result.lines[4].note, /No unique/);
    const worktree = await resolveStackTrace(dir, { trace: '    at run (dist/bundle.js:1:1)' });
    assert.match(worktree.lines[0].note, /not valid JSON/);
    await assert.rejects(resolveStackTrace(dir, { trace, buildDir: '../outside' }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
