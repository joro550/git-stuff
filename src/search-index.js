import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { git } from './git.js';
import { revisionReader } from './revision-reader.js';

const engine = initSqlJs();
const running = new Set();
const MAX_INDEX = 32 * 1024 * 1024;
const indexDirectory = () => path.join(process.env.GITSTUFF_HOME || os.homedir(), '.gitstuff-search');
const indexFile = (repo) => path.join(indexDirectory(), `${crypto.createHash('sha256').update(path.resolve(repo)).digest('hex')}.sqlite`);

async function openIndex(repo) {
  const file = indexFile(repo);
  let bytes;
  try { bytes = await fs.readFile(file); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (bytes.length > MAX_INDEX) throw new Error('Search index exceeds 32 MiB; rebuild it');
  const SQL = await engine;
  const db = new SQL.Database(bytes);
  const meta = db.exec('SELECT key, value FROM metadata');
  const values = Object.fromEntries(meta[0]?.values || []);
  if (values.repo !== path.resolve(repo)) { db.close(); throw new Error('Search index repository does not match'); }
  return { db, meta: values };
}

export async function buildSearchIndex(cwd) {
  const reader = await revisionReader(cwd, 'WORKTREE');
  const repo = path.resolve(reader.root);
  if (running.has(repo)) throw new Error('This repository is already being indexed');
  running.add(repo);
  let db;
  try {
    const SQL = await engine;
    db = new SQL.Database();
    db.run('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.run('CREATE VIRTUAL TABLE documents USING fts3(kind, path, line, content, tokenize=unicode61)');
    const insert = db.prepare('INSERT INTO documents (kind,path,line,content) VALUES (?,?,?,?)');
    let indexedFiles = 0;
    let skippedFiles = 0;
    let lines = 0;
    let bytes = 0;
    const notices = [];
    try {
      for (const file of reader.files.slice().sort().slice(0, 2000)) {
        let content;
        try { content = await reader.read(file, 128 * 1024); }
        catch (err) {
          skippedFiles++;
          if (notices.length < 5) notices.push(`${file}: ${err.message}`);
          continue;
        }
        if (!content || content.includes(0) || bytes + content.length > 4 * 1024 * 1024 || lines >= 30000) { skippedFiles++; continue; }
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
        catch { skippedFiles++; continue; }
        bytes += content.length;
        indexedFiles++;
        const source = text.split(/\r?\n/);
        for (let i = 0; i < source.length; i++) {
          if (lines >= 30000) { if (notices.length < 25) notices.push(`Only the first ${i} lines of ${file} were indexed.`); break; }
          if (source[i].length > 4000) { if (notices.length < 25) notices.push(`${file}:${i + 1} exceeded the 4,000-character line limit.`); continue; }
          insert.run(['code', file, String(i + 1), source[i]]);
          lines++;
        }
      }
      if (reader.files.length > 2000) notices.push(`Only 2,000 of ${reader.files.length} files were considered.`);
      if (skippedFiles) notices.push(`${skippedFiles} files were skipped because they were unavailable, unsafe, binary or exceeded a limit.`);
      const head = await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true });
      if (head.code !== 0 && head.code !== 1) throw new Error(`Could not resolve HEAD: ${head.stderr.trim()}`);
      const revisions = head.code === 0 ? ['--all', 'HEAD'] : ['--all'];
      const refs = await git(repo, ['rev-list', '--max-count=1', ...revisions], { maxBuffer: 1024 });
      const log = refs.stdout.trim()
        ? await git(repo, ['log', '--max-count=2001', '-z', '--format=%H%x00%s%x00%b', ...revisions], { maxBuffer: 16 * 1024 * 1024 })
        : { stdout: '' };
      const parts = log.stdout.split('\0');
      let commits = 0;
      for (let i = 0; i + 2 < parts.length && parts[i]; i += 3) {
        if (commits >= 2000) { notices.push('Only the latest 2,000 commits were indexed.'); break; }
        insert.run(['commit', parts[i], '0', `${parts[i + 1]}\n${parts[i + 2]}`.slice(0, 8000)]);
        commits++;
      }
      const metadata = { repo, indexedAt: new Date().toISOString(), files: String(indexedFiles), lines: String(lines), commits: String(commits), notices: JSON.stringify(notices.slice(0, 30)) };
      for (const [key, value] of Object.entries(metadata)) db.run('INSERT INTO metadata VALUES (?,?)', [key, value]);
    } finally { insert.free(); }
    const binary = db.export();
    if (binary.length > MAX_INDEX) throw new Error('Search index exceeds the 32 MiB limit');
    await fs.mkdir(indexDirectory(), { recursive: true, mode: 0o700 });
    const target = indexFile(repo);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, binary, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
    return { indexedFiles, lines, notices: notices.slice(0, 30) };
  } finally {
    db?.close();
    running.delete(repo);
  }
}

export async function searchIndexStatus(cwd) {
  const index = await openIndex(await fs.realpath(cwd));
  if (!index) return { indexed: false };
  try { return { indexed: true, ...index.meta, notices: JSON.parse(index.meta.notices) }; }
  finally { index.db.close(); }
}

export async function clearSearchIndex(cwd) {
  const repo = await fs.realpath(cwd);
  if (running.has(repo)) throw new Error('Wait for indexing to finish before removing the index');
  await fs.rm(indexFile(repo), { force: true });
  return { removed: true };
}

export async function searchIndexes(p) {
  if (!Array.isArray(p.repositories) || !p.repositories.length || p.repositories.length > 20
    || p.repositories.some((repo) => typeof repo !== 'string' || !path.isAbsolute(repo))) throw new Error('Select up to 20 indexed repositories');
  if (typeof p.query !== 'string' || p.query.length > 500 || !/[\p{L}\p{N}]/u.test(p.query)) throw new Error('Enter a search phrase containing letters or numbers');
  const phrase = `"${p.query.replace(/"/g, '""')}"`;
  const groups = [];
  for (const repo of [...new Set(p.repositories.map((item) => path.resolve(item)))]) {
    const index = await openIndex(await fs.realpath(repo));
    if (!index) { groups.push({ repo, error: 'This repository has not been indexed.' }); continue; }
    try {
      const statement = index.db.prepare('SELECT kind,path,line,content FROM documents WHERE documents MATCH ? LIMIT 101');
      const results = [];
      try {
        statement.bind([phrase]);
        while (statement.step()) {
          const [kind, file, line, text] = statement.get();
          results.push({ kind, path: file, line: Number(line), text: text.slice(0, 2000) });
        }
      } finally { statement.free(); }
      groups.push({ repo, indexedAt: index.meta.indexedAt, notices: JSON.parse(index.meta.notices), results: results.slice(0, 100), truncated: results.length > 100 });
    } finally { index.db.close(); }
  }
  return { groups };
}
