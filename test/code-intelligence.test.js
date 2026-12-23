import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { symbolReferences } from '../src/code-intelligence.js';

test('finds semantic TypeScript references across files and rejects stale contents', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-ts-references-'));
  try {
    const text = 'export function greet(name: string) { return name; }\n';
    await fs.writeFile(path.join(dir, 'a.ts'), text);
    await fs.writeFile(path.join(dir, 'b.ts'), "import { greet } from './a';\ngreet('one');\n");
    await fs.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
    const result = await symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: text });
    assert.ok(result.references.some((r) => r.path === 'b.ts' && r.line === 2), JSON.stringify(result));
    await assert.rejects(symbolReferences(dir, { path: 'a.ts', line: 1, column: 17, content: 'old' }), /changed/);
    await assert.rejects(symbolReferences(dir, { path: path.join('..', 'outside.ts'), line: 1, column: 1, content: text }), /inside/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('finds semantic Python references across files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-py-references-'));
  try {
    const text = 'def greet(name):\n    return name\n';
    await fs.writeFile(path.join(dir, 'a.py'), text);
    await fs.writeFile(path.join(dir, 'b.py'), 'from a import greet\ngreet("one")\n');
    const result = await symbolReferences(dir, { path: 'a.py', line: 1, column: 5, content: text });
    assert.ok(result.references.some((r) => r.path === 'b.py' && r.line === 2), JSON.stringify(result));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reports when the C# language server is not installed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-cs-references-'));
  const oldPath = process.env.PATH;
  try {
    const text = 'class C { void Run() {} }\n';
    await fs.writeFile(path.join(dir, 'a.cs'), text);
    process.env.PATH = '';
    await assert.rejects(symbolReferences(dir, { path: 'a.cs', line: 1, column: 16, content: text }), /csharp-ls on PATH/);
  } finally {
    process.env.PATH = oldPath;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
