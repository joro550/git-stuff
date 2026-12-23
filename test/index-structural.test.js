import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { buildSearchIndex, searchIndexes, searchIndexStatus, clearSearchIndex } from '../src/search-index.js';
import { structuralSearch } from '../src/structural-search.js';

test('selected repository indexes code and history locally and can be rebuilt and removed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-fts-test-'));
  const old = process.env.GITSTUFF_HOME;
  process.env.GITSTUFF_HOME = dir;
  try {
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo);
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.name', 'Test']);
    await git(repo, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(repo, 'app.js'), 'const thing = "searchable zebra";\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', 'unusual history phrase']);
    await buildSearchIndex(repo);
    assert.equal((await searchIndexStatus(repo)).indexed, true);
    const code = await searchIndexes({ repositories: [repo], query: 'searchable zebra' });
    assert.ok(code.groups[0].results.some((r) => r.kind === 'code' && r.path === 'app.js' && r.line === 1));
    const commit = await searchIndexes({ repositories: [repo], query: 'unusual history' });
    assert.ok(commit.groups[0].results.some((r) => r.kind === 'commit'));
    await fs.writeFile(path.join(repo, 'app.js'), 'const next = "newlyindexed";\n');
    await buildSearchIndex(repo);
    assert.equal((await searchIndexes({ repositories: [repo], query: 'searchable zebra' })).groups[0].results.length, 0);
    assert.ok((await searchIndexes({ repositories: [repo], query: 'newlyindexed' })).groups[0].results.length);
    await clearSearchIndex(repo);
    assert.equal((await searchIndexStatus(repo)).indexed, false);
    await git(repo, ['checkout', '--detach', '-q']);
    await git(repo, ['add', 'app.js']);
    await git(repo, ['commit', '-qm', 'detached searchable history']);
    await buildSearchIndex(repo);
    assert.ok((await searchIndexes({ repositories: [repo], query: 'detached searchable' })).groups[0].results.some((r) => r.kind === 'commit'));
    const empty = path.join(dir, 'empty');
    await fs.mkdir(empty);
    await git(empty, ['init', '-q']);
    await fs.writeFile(path.join(empty, 'new.js'), 'const note = "uncommitted";\n');
    await buildSearchIndex(empty);
    assert.equal((await searchIndexStatus(empty)).commits, '0');
    assert.equal((await searchIndexes({ repositories: [empty], query: 'uncommitted' })).groups[0].results.length, 1);
    await fs.writeFile(path.join(repo, 'shared.txt'), 'crossrepo search phrase\n');
    await fs.writeFile(path.join(empty, 'shared.txt'), 'crossrepo search phrase\n');
    await buildSearchIndex(repo);
    await buildSearchIndex(empty);
    const across = await searchIndexes({ repositories: [repo, empty], query: 'crossrepo search' });
    assert.deepEqual(across.groups.map((group) => group.results.length), [1, 1]);
  } finally {
    if (old === undefined) delete process.env.GITSTUFF_HOME; else process.env.GITSTUFF_HOME = old;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('structural patterns match syntax at historical and working-tree revisions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-struct-test-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await fs.writeFile(path.join(dir, 'app.ts'), 'console.log("one");\n');
    await fs.writeFile(path.join(dir, 'app.py'), 'print("one")\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'initial']);
    await fs.writeFile(path.join(dir, 'app.ts'), 'console.warn("one");\n');
    const input = { language: 'typescript', pattern: 'console.log($VALUE)' };
    assert.equal((await structuralSearch(dir, { ...input, rev: 'WORKTREE' })).results.length, 0);
    assert.equal((await structuralSearch(dir, { ...input, rev: 'HEAD' })).results[0].line, 1);
    assert.equal((await structuralSearch(dir, { language: 'python', pattern: 'print($VALUE)', rev: 'HEAD' })).results[0].path, 'app.py');
    await assert.rejects(structuralSearch(dir, { language: 'unknown', pattern: 'a' }), /supported language/);
    await assert.rejects(structuralSearch(dir, { language: 'typescript', pattern: '' }), /structural pattern/);
    const first = structuralSearch(dir, input);
    const second = structuralSearch(dir, input);
    await assert.rejects(structuralSearch(dir, input), /already running/);
    await Promise.all([first, second]);
    const examples = [
      ['javascript', 'a.js', 'console.log("hi");', 'console.log($VALUE)'],
      ['tsx', 'a.tsx', 'const x = <Button title={name} />;', '<Button title={$VALUE} />'],
      ['go', 'a.go', 'package main\nfunc main() { println("hi") }\n', 'println($VALUE)'],
      ['rust', 'a.rs', 'fn main() { foo("hi"); }\n', 'foo($VALUE)'],
      ['html', 'a.html', '<div>hello</div>', '<div>$VALUE</div>'],
      ['css', 'a.css', 'div { color: red; }', 'color: $VALUE;'],
    ];
    for (const [language, file, text, pattern] of examples) {
      await fs.writeFile(path.join(dir, file), text);
      const found = await structuralSearch(dir, { language, pattern });
      assert.ok(found.results.some((item) => item.path === file), `${language} pattern should match`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
