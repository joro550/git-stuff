import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';

export async function symbolHistory(cwd, p) {
  if (typeof p.path !== 'string' || !p.path || path.isAbsolute(p.path) || p.path.includes('\0')) throw new Error('Invalid file path');
  const file = path.resolve(cwd, p.path);
  const rel = path.relative(cwd, file);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('File must be inside the repository');
  if (!Number.isInteger(p.start) || !Number.isInteger(p.end) || p.start < 1 || p.end < p.start) throw new Error('Invalid symbol range');
  const ref = p.rev && p.rev !== 'WORKTREE' ? safeRef(p.rev, 'revision') : 'HEAD';
  const revision = await gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const relative = rel.split(path.sep).join('/');
  const blob = await git(cwd, ['cat-file', 'blob', `${revision}:${relative}`], { buffer: true });
  if (blob.stdout.toString('utf8') !== p.content) throw new Error('The displayed file differs from the committed revision; open a committed revision to see symbol history');
  if (p.end > p.content.split('\n').length) throw new Error('Symbol range is outside the file');
  const result = await git(cwd, ['log', '--no-patch', '--max-count=51', '--format=%x1e%H%x00%an%x00%aI%x00%s%x00', '-L', `${p.start},${p.end}:${relative}`, revision], { maxBuffer: 8 * 1024 * 1024 });
  const commits = result.stdout.split('\x1e').slice(1).map((part) => {
    const [sha, author, date, subject] = part.split('\0');
    if (!/^[0-9a-f]{40,64}$/.test(sha) || !author || !date || subject == null) throw new Error('Could not parse symbol history');
    return { sha, author, date, subject };
  });
  return { revision, commits: commits.slice(0, 50), truncated: commits.length > 50 };
}
