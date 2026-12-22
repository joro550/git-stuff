import { git, gitOut, safeRef } from './git.js';
import { parseBlame } from './parsers.js';

const MAX_FILES = 200;
const MAX_BYTES = 1024 * 1024;
const MAX_COMMITS = 10000;

export async function codeKnowledge(cwd, p) {
  const requested = p.path || '';
  if (typeof requested !== 'string' || requested.startsWith('/') || requested.includes('\\') || requested.split('/').some((part) => part === '..' || part === '.') || requested.includes('\0')) {
    throw new Error('Invalid repository path');
  }
  const ref = p.rev && p.rev !== 'WORKTREE' ? safeRef(p.rev) : 'HEAD';
  const sha = await gitOut(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  const env = { GIT_LITERAL_PATHSPECS: '1' };
  const tree = await gitOut(cwd, ['ls-tree', '-r', '-l', '-z', sha, ...(requested ? ['--', requested] : [])], { env });
  const entries = tree.split('\0').filter(Boolean).map((entry) => {
    const match = entry.match(/^(\d+) (\w+) [0-9a-f]+ +(\d+|-)\t([\s\S]*)$/);
    if (!match) throw new Error('Could not parse repository tree');
    return { mode: match[1], type: match[2], size: Number(match[3]), path: match[4] };
  });
  if (requested && !entries.length) throw new Error('The path does not exist at this revision');
  const files = entries.filter((entry) => entry.type === 'blob' && entry.mode !== '120000');
  const selected = p.all === true ? files : files.slice(0, MAX_FILES);
  const contributors = new Map();
  const skipped = [];
  function person(name, email) {
    const id = (email || '').trim().toLowerCase() || `name:${name || 'unknown'}`;
    if (!contributors.has(id)) contributors.set(id, { id, name: name || 'Unknown', email: email || '', lines: 0, commits: 0 });
    return contributors.get(id);
  }
  for (let i = 0; i < selected.length; i += 4) {
    await Promise.all(selected.slice(i, i + 4).map(async (file) => {
      if (file.size > MAX_BYTES) {
        skipped.push({ path: file.path, reason: 'File exceeds 1 MiB' });
        return;
      }
      const blob = await git(cwd, ['cat-file', 'blob', `${sha}:${file.path}`], { buffer: true });
      if (blob.stdout.includes(0)) {
        skipped.push({ path: file.path, reason: 'Binary file' });
        return;
      }
      const result = await git(cwd, ['blame', '--porcelain', '-M', sha, '--', file.path], { allowFail: true, env, timeout: 300000 });
      if (result.code !== 0) {
        skipped.push({ path: file.path, reason: result.stderr.trim() || 'Blame failed' });
        return;
      }
      const blame = parseBlame(result.stdout);
      for (const line of blame.lines) {
        const author = blame.commits[line.sha] || {};
        person(author.author, author.email).lines++;
      }
    }));
  }
  const isFile = entries.length === 1 && entries[0].path === requested;
  const log = await gitOut(cwd, ['log', '--no-merges', `--max-count=${MAX_COMMITS + 1}`, '--format=%an%x1f%ae%x00', ...(isFile ? ['--follow'] : []), sha, ...(requested ? ['--', requested] : [])], { env });
  const commits = log.split('\0').map((item) => item.replace(/^\n+/, '')).filter(Boolean);
  for (const item of commits.slice(0, MAX_COMMITS)) {
    const [name, email] = item.split('\x1f');
    person(name, email).commits++;
  }
  return {
    rev: sha, requested, contributors: [...contributors.values()].sort((a, b) => b.lines - a.lines || b.commits - a.commits),
    analyzed: selected.length - skipped.length, totalFiles: files.length, skipped,
    omitted: Math.max(0, files.length - selected.length), nonFiles: entries.length - files.length,
    historyTruncated: commits.length > MAX_COMMITS,
  };
}
