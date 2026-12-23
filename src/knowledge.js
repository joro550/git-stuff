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
  const fileKnowledge = [];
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
      const owners = new Map();
      for (const line of blame.lines) {
        const author = blame.commits[line.sha] || {};
        const owner = person(author.author, author.email);
        owner.lines++;
        owners.set(owner.id, (owners.get(owner.id) || 0) + 1);
      }
      fileKnowledge.push({ path: file.path, lines: blame.lines.length, owners: [...owners].map(([id, lines]) => ({ id, lines })) });
    }));
  }
  const isFile = entries.length === 1 && entries[0].path === requested;
  const log = p.linesOnly ? '' : await gitOut(cwd, ['log', '--no-merges', `--max-count=${MAX_COMMITS + 1}`, '--format=%an%x1f%ae%x00', ...(isFile ? ['--follow'] : []), sha, ...(requested ? ['--', requested] : [])], { env });
  const commits = log.split('\0').map((item) => item.replace(/^\n+/, '')).filter(Boolean);
  for (const item of commits.slice(0, MAX_COMMITS)) {
    const [name, email] = item.split('\x1f');
    person(name, email).commits++;
  }
  if (!p.linesOnly) {
    const time = Number(await gitOut(cwd, ['show', '-s', '--format=%ct', sha]));
    const since = new Date((time - 90 * 86400) * 1000).toISOString();
    const paths = await gitOut(cwd, ['log', '--no-merges', `--max-count=${MAX_COMMITS}`, `--since=${since}`, '--name-only', '--format=', '-z', sha, ...(requested ? ['--', requested] : [])], { env });
    const touches = new Map();
    for (const name of paths.split('\0').filter(Boolean)) touches.set(name, (touches.get(name) || 0) + 1);
    for (const file of fileKnowledge) file.touches = touches.get(file.path) || 0;
  }
  return {
    rev: sha, requested, contributors: [...contributors.values()].sort((a, b) => b.lines - a.lines || b.commits - a.commits),
    files: fileKnowledge.sort((a, b) => a.path.localeCompare(b.path)),
    analyzed: selected.length - skipped.length, totalFiles: files.length, skipped,
    omitted: Math.max(0, files.length - selected.length), nonFiles: entries.length - files.length,
    historyTruncated: commits.length > MAX_COMMITS,
  };
}

export async function codeKnowledgeHistory(cwd, p) {
  const ref = p.rev && p.rev !== 'WORKTREE' ? safeRef(p.rev) : 'HEAD';
  const sha = await gitOut(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  const date = new Date(Number(await gitOut(cwd, ['show', '-s', '--format=%ct', sha])) * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid revision date');
  const points = [];
  for (let offset = 5; offset >= 0; offset--) {
    const boundary = offset === 0 ? date : new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - offset + 1, 1) - 1);
    const revision = offset === 0 ? sha : (await gitOut(cwd, ['rev-list', '-1', `--before=${boundary.toISOString()}`, sha]));
    if (!revision) {
      points.push({ date: boundary.toISOString(), missing: true });
      continue;
    }
    try {
      const result = await codeKnowledge(cwd, { path: p.path, rev: revision, all: p.all, linesOnly: true });
      points.push({ date: boundary.toISOString(), rev: revision, contributors: result.contributors, analyzed: result.analyzed, totalFiles: result.totalFiles, omitted: result.omitted, skipped: result.skipped.length, nonFiles: result.nonFiles });
    } catch (err) {
      if (err.message !== 'The path does not exist at this revision') throw err;
      points.push({ date: boundary.toISOString(), rev: revision, missing: true });
    }
  }
  return { points };
}

export async function reviewKnowledge(cwd, p) {
  const rev = safeRef(p.rev, 'base revision');
  if (!Array.isArray(p.paths) || !p.paths.every((value) => typeof value === 'string' && value)) throw new Error('Invalid changed file list');
  const paths = [...new Set(p.paths)];
  const selected = paths.slice(0, 100);
  const contributors = new Map();
  const skipped = [];
  for (let i = 0; i < selected.length; i += 4) {
    await Promise.all(selected.slice(i, i + 4).map(async (path) => {
      try {
        const result = await codeKnowledge(cwd, { path, rev, linesOnly: true });
        if (result.skipped.length || result.nonFiles || !result.files.some((file) => file.path === path)) {
          skipped.push({ path, reason: result.skipped[0]?.reason || 'Not a regular file' });
          return;
        }
        for (const person of result.contributors) {
          const current = contributors.get(person.id) || { ...person, lines: 0, files: 0 };
          current.lines += person.lines;
          current.files++;
          contributors.set(person.id, current);
        }
      } catch (err) {
        if (err.message !== 'The path does not exist at this revision') throw err;
        skipped.push({ path, reason: 'Not present in the target revision' });
      }
    }));
  }
  return { contributors: [...contributors.values()], skipped, omitted: paths.length - selected.length, total: paths.length };
}
