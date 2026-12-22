// Conflict preview: work out whether a merge, rebase or stack sync would conflict, without touching
// the work tree, the index or any branch. Uses `git merge-tree --write-tree --merge-base` (git 2.40+).
//
// A rebase is approximated as one three-way merge of the branch's own changes (base..branch) onto
// the new parent. That catches the same conflicts in nearly all cases; it can't tell which of
// several commits would stop, and in rare cases a per-commit replay conflicts where the combined
// change does not.

import { git, gitOut, safeRef } from './git.js';
import { readStackConfig, descendants, effectiveBase, inSync, revParse, rootOf } from './stack.js';

let supported = null;

async function mergeTree(cwd, ours, theirs, base) {
  const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages'];
  if (base) args.push(`--merge-base=${base}`);
  args.push(ours, theirs);
  const r = await git(cwd, args, { allowFail: true });
  if (r.code > 1) {
    if (/unknown option|usage: git merge-tree/.test(r.stderr)) {
      supported = false;
      return { unsupported: true };
    }
    throw new Error(r.stderr.trim() || 'git merge-tree failed');
  }
  supported = true;
  const lines = r.stdout.split('\n').filter(Boolean);
  return { tree: lines[0], conflicts: [...new Set(lines.slice(1))] };
}

/** A throwaway commit for a predicted result, so the next prediction can build on it (never referenced). */
async function virtualCommit(cwd, tree, parents) {
  return (await gitOut(cwd, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'gitstuff: predicted sync'])).trim();
}

/** Would merging `ref` into HEAD conflict? */
export async function predictMerge(cwd, ref) {
  const r = await mergeTree(cwd, 'HEAD', safeRef(ref));
  return r.unsupported ? r : { conflicts: r.conflicts };
}

/** Would rebasing `branch` (default HEAD) onto `onto` conflict? */
export async function predictRebase(cwd, onto, branch = 'HEAD') {
  const base = (await git(cwd, ['merge-base', safeRef(onto), safeRef(branch)], { allowFail: true })).stdout.trim();
  if (!base) return { conflicts: [], note: 'no common history' };
  const r = await mergeTree(cwd, onto, branch, base);
  return r.unsupported ? r : { conflicts: r.conflicts };
}

/**
 * Predict a stack sync from `branch`: for each branch it would update, the files that would conflict.
 * Returns { steps: [{ branch, parent, upToDate?, conflicts?, unknown? }] }.
 */
export async function predictStack(cwd, { branch, includeSelf = true, strategy = 'rebase' }) {
  const { parents, bases } = await readStackConfig(cwd);
  const queue = [...(parents[branch] && includeSelf ? [branch] : []), ...descendants(parents, branch)];
  const predicted = {}; // branch -> virtual commit, or null when it would stop on conflicts
  const steps = [];
  for (const b of queue) {
    const parent = parents[b];
    const step = { branch: b, parent };
    steps.push(step);
    const ref = await revParse(cwd, `refs/heads/${b}`);
    const actualParent = await revParse(cwd, `refs/heads/${parent}`);
    if (!ref || !actualParent) {
      step.unknown = 'branch missing';
      continue;
    }
    if (predicted[parent] === null) {
      step.unknown = `after the conflicts in ${parent}`;
      predicted[b] = null;
      continue;
    }
    const parentTip = predicted[parent] || actualParent;
    const base = await effectiveBase(cwd, `refs/heads/${b}`, `refs/heads/${parent}`, bases[b]);
    if (await inSync(cwd, ref, parentTip, base)) {
      step.upToDate = true;
      continue;
    }
    const r = strategy === 'merge' ? await mergeTree(cwd, ref, parentTip) : await mergeTree(cwd, parentTip, ref, base);
    if (r.unsupported) return { unsupported: true, steps: [] };
    step.conflicts = r.conflicts;
    predicted[b] = r.conflicts.length ? null : await virtualCommit(cwd, r.tree, strategy === 'merge' ? [ref, parentTip] : [parentTip]);
  }
  return { steps };
}

export const predictMethods = {
  predictMerge: (cwd, p) => predictMerge(cwd, p.ref),
  predictRebase: (cwd, p) => predictRebase(cwd, p.onto, p.branch || 'HEAD'),
  predictStack: (cwd, p) => predictStack(cwd, { branch: safeRef(p.branch, 'branch'), includeSelf: p.includeSelf !== false, strategy: p.strategy }),

  /** Conflict predictions for every stack, keyed by branch (used by the Stacks screen). */
  async stackPredictAll(cwd, p) {
    const { parents } = await readStackConfig(cwd);
    const roots = [...new Set(Object.keys(parents).map((b) => rootOf(parents, b)))];
    const out = {};
    for (const root of roots) {
      const r = await predictStack(cwd, { branch: root, includeSelf: false, strategy: p?.strategy });
      if (r.unsupported) return { unsupported: true, branches: {} };
      for (const s of r.steps) if (!s.upToDate) out[s.branch] = { conflicts: s.conflicts || [], unknown: s.unknown || null };
    }
    return { branches: out, supported };
  },
};
