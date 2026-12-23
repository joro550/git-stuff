import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';
import { parseLsTree } from './parsers.js';

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function repositoryPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid repository path');
  const normalized = value.replace(/\\/g, '/');
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(normalized)) throw new Error('Path must be relative to the repository');
  const clean = path.posix.normalize(normalized);
  if (clean === '.' || clean === '..' || clean.startsWith('../') || clean.split('/').includes('.git')) throw new Error('Path must be inside the repository');
  return clean;
}

export async function revisionReader(cwd, rev) {
  const root = await fs.realpath(cwd);
  let revision = 'WORKTREE';
  let entries = null;
  let files;
  if (!rev || rev === 'WORKTREE') {
    const listed = await gitOut(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 16 * 1024 * 1024 });
    files = [...new Set(listed.split('\0').filter(Boolean))];
  } else {
    revision = await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${safeRef(rev)}^{commit}`]);
    const listed = await gitOut(root, ['ls-tree', '-r', '-z', '-l', revision], { maxBuffer: 16 * 1024 * 1024 });
    entries = new Map(parseLsTree(listed).filter((entry) => entry.type === 'blob' && /^100/.test(entry.mode)).map((entry) => [entry.name, entry]));
    files = [...entries.keys()];
  }

  async function read(name, maxBytes) {
    const clean = repositoryPath(name);
    if (entries) {
      const entry = entries.get(clean);
      if (!entry) return null;
      if (entry.size > maxBytes) throw new Error(`${clean} exceeds the ${maxBytes}-byte limit`);
      return (await git(root, ['cat-file', 'blob', entry.sha], { buffer: true, maxBuffer: maxBytes + 1 })).stdout;
    }
    const absolute = path.resolve(root, clean);
    if (!inside(root, absolute)) throw new Error('Path must be inside the repository');
    let stat;
    try { stat = await fs.lstat(absolute); }
    catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; }
    if (!stat.isFile() || !inside(root, await fs.realpath(absolute))) throw new Error(`${clean} is not a regular file inside the repository`);
    if (stat.size > maxBytes) throw new Error(`${clean} exceeds the ${maxBytes}-byte limit`);
    const content = await fs.readFile(absolute);
    if (content.length > maxBytes) throw new Error(`${clean} exceeds the ${maxBytes}-byte limit`);
    return content;
  }
  return { root, revision, files, read };
}
