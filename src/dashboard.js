// Home dashboard: a status summary for each recent repository and its worktrees.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOut } from './git.js';
import { parseStatus, parseWorktrees } from './parsers.js';
import { readStackConfig } from './stack.js';
import { loadStore } from './store.js';

async function exists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

async function operation(gitDir) {
  const checks = [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_START', 'bisect']];
  for (const [f, op] of checks) if (await exists(path.join(gitDir, f))) return op;
  return null;
}

async function worktreeStatus(dir) {
  const r = await git(dir, ['status', '--porcelain=v2', '--branch', '-z'], { allowFail: true });
  if (r.code !== 0) return { error: r.stderr.trim().split('\n')[0] };
  const s = parseStatus(r.stdout);
  const gitDir = (await gitOut(dir, ['rev-parse', '--absolute-git-dir'])).trim();
  return {
    branch: s.branch.head,
    detached: s.branch.detached,
    upstream: s.branch.upstream,
    ahead: s.branch.ahead,
    behind: s.branch.behind,
    changes: s.staged.length + s.unstaged.length + s.untracked.length,
    conflicts: s.conflicted.length,
    op: await operation(gitDir),
  };
}

/** Local branches that are probably safe to delete: upstream gone, or merged into the default branch. */
async function cleanupCandidates(top, current) {
  const out = await gitOut(top, ['for-each-ref', '--format=%(refname:short)%1f%(upstream:track)', 'refs/heads']);
  const branches = out.split('\n').filter(Boolean).map((l) => {
    const [name, track] = l.split('\x1f');
    return { name, gone: track.includes('gone') };
  });
  const names = branches.map((b) => b.name);
  const trunk = ['main', 'master', 'develop', 'trunk'].find((t) => names.includes(t));
  let merged = new Set();
  if (trunk) {
    const r = await git(top, ['for-each-ref', `--merged=refs/heads/${trunk}`, '--format=%(refname:short)', 'refs/heads'], { allowFail: true });
    merged = new Set(r.stdout.split('\n').filter(Boolean));
  }
  return branches.filter((b) => b.name !== current && b.name !== trunk && !/^(main|master|develop|trunk)$/.test(b.name) && (b.gone || merged.has(b.name))).map((b) => b.name);
}

async function staleStacks(top) {
  const { parents } = await readStackConfig(top);
  let stale = 0;
  await Promise.all(Object.entries(parents).map(async ([b, p]) => {
    const r = await git(top, ['merge-base', '--is-ancestor', `refs/heads/${p}`, `refs/heads/${b}`], { allowFail: true });
    if (r.code === 1) stale++;
  }));
  return { stacked: Object.keys(parents).length, stale };
}

export async function repoSummary(dir) {
  const base = { path: dir, name: path.basename(dir) };
  if (!(await exists(dir))) return { ...base, missing: true };
  const r = await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (r.code !== 0) return { ...base, error: 'Not a git repository' };
  const top = path.resolve(r.stdout.trim());
  const [main, wtOut, last] = await Promise.all([
    worktreeStatus(top),
    gitOut(top, ['worktree', 'list', '--porcelain']),
    git(top, ['log', '-1', '--format=%cI%x1f%s'], { allowFail: true }),
  ]);
  const others = parseWorktrees(wtOut).filter((w) => path.resolve(w.path).toLowerCase() !== top.toLowerCase() && !w.bare);
  const worktrees = await Promise.all(others.map(async (w) => (w.prunable ? { path: w.path, prunable: true } : { path: w.path, ...(await worktreeStatus(w.path)) })));
  const [cleanup, stacks] = await Promise.all([cleanupCandidates(top, main.branch), staleStacks(top)]);
  const [lastDate, lastSubject] = last.code === 0 ? last.stdout.trim().split('\x1f') : [null, null];
  return { ...base, path: top, name: path.basename(top), ...main, worktrees, cleanup, stacks, lastDate, lastSubject };
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]).catch((err) => ({ path: items[idx], name: path.basename(items[idx]), error: err.message }));
    }
  }));
  return out;
}

export const dashboardAppMethods = {
  async dashboard(p) {
    const paths = Array.isArray(p.paths) && p.paths.length ? p.paths : ((await loadStore()).recent || []).map((r) => r.path);
    return { repos: await mapLimit(paths.slice(0, 20), 4, repoSummary) };
  },
};
