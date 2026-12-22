// Stacked branches: each branch can record a parent branch (e.g. main -> feature-1 -> feature-2).
// "Syncing" a stack replays every branch onto the current tip of its parent, top to bottom.
//
// Stored in local git config, so it is shared by all worktrees and follows `git branch -m` / `-d`:
//   branch.<name>.gitstuff-parent = <parent branch>
//   branch.<name>.gitstuff-base   = <parent commit the branch was last synced onto>
//
// The recorded base is what makes syncing safe after a parent is rewritten (amended, rebased,
// squash-merged): the branch's own commits are exactly base..branch, so we can run
// `git rebase --onto <parent> <base> <branch>` without replaying the parent's old commits.

import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';
import { parseWorktrees } from './parsers.js';

const PARENT = 'gitstuff-parent';
const BASE = 'gitstuff-base';
const STATE_FILE = 'gitstuff-stack-sync.json';
const NET_TIMEOUT = 10 * 60 * 1000;

const key = (branch, v) => `branch.${branch}.${v}`;

// ----- small git helpers ------------------------------------------------------

export async function revParse(cwd, ref) {
  const r = await git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function isAncestor(cwd, a, b) {
  return (await git(cwd, ['merge-base', '--is-ancestor', a, b], { allowFail: true })).code === 0;
}

export async function mergeBase(cwd, a, b) {
  const r = await git(cwd, ['merge-base', a, b], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function count(cwd, range) {
  return +(await gitOut(cwd, ['rev-list', '--count', range])) || 0;
}

async function configGet(cwd, k) {
  const r = await git(cwd, ['config', '--local', '--get', k], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function configSet(cwd, branch, v, value) {
  if (value == null) await git(cwd, ['config', '--local', '--unset-all', key(branch, v)], { allowFail: true });
  else await git(cwd, ['config', '--local', key(branch, v), value]);
}

async function localBranchExists(cwd, name) {
  return (await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`], { allowFail: true })).code === 0;
}

async function currentBranch(cwd) {
  const r = await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Is a merge/rebase/cherry-pick stopped in the worktree at `where`? */
async function opInProgress(where) {
  const gitDir = (await gitOut(where, ['rev-parse', '--absolute-git-dir'])).trim();
  for (const f of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    try {
      await fs.access(path.join(gitDir, f));
      return f.startsWith('rebase') ? 'rebase' : f === 'MERGE_HEAD' ? 'merge' : 'other';
    } catch { /* not present */ }
  }
  return null;
}

/** Map of branch name -> worktree path, for branches checked out in any worktree. */
export async function worktreeMap(cwd) {
  const map = {};
  for (const w of parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain']))) {
    if (w.branch && !w.prunable) map[w.branch] = path.resolve(w.path);
  }
  return map;
}

// ----- stack config -----------------------------------------------------------

export async function readStackConfig(cwd) {
  const r = await git(cwd, ['config', '--local', '--get-regexp', '^branch\\..*\\.gitstuff-(parent|base)$'], { allowFail: true });
  const parents = {};
  const bases = {};
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const sp = line.indexOf(' ');
    const k = sp === -1 ? line : line.slice(0, sp);
    const val = sp === -1 ? '' : line.slice(sp + 1).trim();
    // Subsection (the branch name) is everything between "branch." and the last dot; it keeps its case.
    const last = k.lastIndexOf('.');
    const branch = k.slice(7, last);
    const v = k.slice(last + 1);
    if (v === PARENT) parents[branch] = val;
    else if (v === BASE) bases[branch] = val;
  }
  return { parents, bases };
}

export function childrenOf(parents, name) {
  return Object.keys(parents).filter((b) => parents[b] === name).sort();
}

/** `name` and every branch stacked (directly or indirectly) on top of it, parents before children. */
export function descendants(parents, name) {
  const out = [];
  const seen = new Set([name]);
  const walk = (n) => {
    for (const c of childrenOf(parents, n)) {
      if (seen.has(c)) continue; // guard against accidental cycles
      seen.add(c);
      out.push(c);
      walk(c);
    }
  };
  walk(name);
  return out;
}

export function rootOf(parents, name) {
  const seen = new Set();
  let cur = name;
  while (parents[cur] && !seen.has(cur)) {
    seen.add(cur);
    cur = parents[cur];
  }
  return cur;
}

/**
 * The commit where `branch`'s own commits start (its own commits are base..branch).
 * Prefer the recorded base (survives parent rewrites); use the merge-base when the branch
 * has already picked up newer parent commits some other way.
 */
export async function effectiveBase(cwd, branch, parent, stored) {
  const mb = await mergeBase(cwd, parent, branch);
  if (stored && (await revParse(cwd, stored)) && (await isAncestor(cwd, stored, branch))) {
    if (mb && (await isAncestor(cwd, stored, mb))) return mb;
    return stored;
  }
  return mb;
}

/**
 * A branch is in sync when it contains its parent's tip AND its own commits start at or below that
 * tip. The second part matters after a parent is removed with "drop its commits": the branch still
 * contains the parent's tip, but also commits that must be dropped.
 */
export async function inSync(cwd, branchRef, parentTip, base) {
  if (!(await isAncestor(cwd, parentTip, branchRef))) return false;
  return !base || base === parentTip || (await isAncestor(cwd, base, parentTip));
}

export async function setParent(cwd, branch, parent, base) {
  if (parent === branch) throw new Error('A branch cannot be its own parent');
  const { parents } = await readStackConfig(cwd);
  if (descendants(parents, branch).includes(parent)) throw new Error(`${parent} is stacked on ${branch}; that would create a cycle`);
  await configSet(cwd, branch, PARENT, parent);
  await configSet(cwd, branch, BASE, base || (await mergeBase(cwd, parent, branch)));
}

/**
 * Re-point the children of `branch` to its own parent (used when it is removed from the stack or deleted).
 * dropCommits: true  -> its commits are already in the new parent (merged/squash-merged): children keep their
 *                       base, so the next sync drops those commits.
 *              false -> children keep carrying its commits (base moves down to the fork point).
 */
export async function reparentChildren(cwd, branch, { dropCommits } = {}) {
  const { parents } = await readStackConfig(cwd);
  const newParent = parents[branch] || null;
  if (dropCommits == null) {
    const tip = await revParse(cwd, branch);
    const upstreamGone = (await git(cwd, ['for-each-ref', '--format=%(upstream:track)', `refs/heads/${branch}`], { allowFail: true })).stdout.includes('gone');
    dropCommits = !!(newParent && tip && ((await isAncestor(cwd, tip, newParent)) || upstreamGone));
  }
  for (const child of childrenOf(parents, branch)) {
    if (!newParent) {
      await configSet(cwd, child, PARENT, null);
      await configSet(cwd, child, BASE, null);
      continue;
    }
    await configSet(cwd, child, PARENT, newParent);
    if (!dropCommits) await configSet(cwd, child, BASE, await mergeBase(cwd, newParent, child));
  }
}

/** Keep children pointing at a renamed branch (git already moved the branch's own config section). */
export async function renameParent(cwd, oldName, newName) {
  const { parents } = await readStackConfig(cwd);
  for (const child of childrenOf(parents, oldName)) await configSet(cwd, child, PARENT, newName);
}

// ----- sync state (persisted so a sync can pause on conflicts and resume) -----

async function statePath(cwd) {
  const common = (await gitOut(cwd, ['rev-parse', '--git-common-dir'])).trim();
  return path.join(path.resolve(cwd, common), STATE_FILE);
}

async function loadState(cwd) {
  try {
    return JSON.parse(await fs.readFile(await statePath(cwd), 'utf8'));
  } catch {
    return null;
  }
}

async function saveState(cwd, state) {
  await fs.writeFile(await statePath(cwd), JSON.stringify(state, null, 2));
}

async function clearState(cwd) {
  await fs.rm(await statePath(cwd), { force: true });
}

// Syncs currently executing in this process (keyed by state file), so the UI can tell
// "running right now" apart from "paused on conflicts".
const running = new Set();

async function whileRunning(cwd, fn) {
  const k = (await statePath(cwd)).toLowerCase();
  running.add(k);
  try {
    return await fn();
  } finally {
    running.delete(k);
  }
}

/** Summary used by the overview/banner. */
export async function stackOverview(cwd, head) {
  const state = await loadState(cwd);
  const isRunning = running.has((await statePath(cwd)).toLowerCase());
  let current = null;
  if (head) {
    const parent = await configGet(cwd, key(head, PARENT));
    if (parent && (await localBranchExists(cwd, parent))) {
      const parentTip = await revParse(cwd, `refs/heads/${parent}`);
      const base = await effectiveBase(cwd, `refs/heads/${head}`, `refs/heads/${parent}`, await configGet(cwd, key(head, BASE)));
      current = { parent, upToDate: await inSync(cwd, `refs/heads/${head}`, parentTip, base) };
    } else if (parent) current = { parent, missing: true };
  }
  return {
    current,
    sync: state && {
      running: isRunning,
      root: state.root,
      remaining: state.queue,
      done: state.done,
      branch: state.current?.branch || null,
      where: state.current?.where || null,
    },
  };
}

// ----- push ------------------------------------------------------------------

export async function pushBranch(cwd, branch) {
  let remote = await configGet(cwd, `branch.${branch}.remote`);
  const merge = await configGet(cwd, `branch.${branch}.merge`);
  const args = ['push', '--force-with-lease'];
  if (remote && remote !== '.' && merge) {
    args.push(remote, `${branch}:${merge.replace(/^refs\/heads\//, '')}`);
  } else {
    const remotes = (await gitOut(cwd, ['remote'])).split('\n').filter(Boolean);
    remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) return { branch, skipped: 'no remote' };
    args.push('--set-upstream', remote, `${branch}:${branch}`);
  }
  const r = await git(cwd, args, { allowFail: true, timeout: NET_TIMEOUT });
  return { branch, ok: r.code === 0, output: (r.stdout + r.stderr).trim() };
}

// ----- the sync engine ----------------------------------------------------------

async function syncOne(cwd, state, branch, parents, bases, worktrees) {
  const parent = parents[branch];
  if (!parent || !(await localBranchExists(cwd, parent)) || !(await localBranchExists(cwd, branch))) {
    return { skipped: !parent ? 'not stacked' : `parent ${parent} is missing` };
  }
  const parentTip = await revParse(cwd, `refs/heads/${parent}`);
  const base = await effectiveBase(cwd, `refs/heads/${branch}`, `refs/heads/${parent}`, bases[branch]);
  // Already built on the parent's tip: just remember where it is now based.
  if (await inSync(cwd, `refs/heads/${branch}`, parentTip, base)) {
    await configSet(cwd, branch, BASE, parentTip);
    return { upToDate: true };
  }
  const elsewhere = worktrees[branch] && worktrees[branch].toLowerCase() !== path.resolve(cwd).toLowerCase();
  const where = elsewhere ? worktrees[branch] : cwd;
  state.current = { branch, parent, parentTip, where };
  await saveState(cwd, state);

  let r;
  if (state.strategy === 'merge') {
    if (!elsewhere) {
      const sw = await git(where, ['switch', branch], { allowFail: true });
      if (sw.code !== 0) throw new Error(sw.stderr.trim());
    }
    r = await git(where, ['merge', '--no-edit', '-m', `Merge ${parent} into ${branch}`, parentTip], { allowFail: true });
  } else {
    // Other worktrees keep their own uncommitted changes via --autostash; the current one was stashed up front.
    r = await git(where, ['rebase', ...(elsewhere ? ['--autostash'] : []), '--onto', parentTip, base, branch], { allowFail: true });
  }
  const output = (r.stdout + r.stderr).trim();
  if (r.code !== 0) {
    if (await opInProgress(where)) return { stopped: true, output };
    throw new Error(`Syncing ${branch} onto ${parent} failed:\n${output}`);
  }
  await configSet(cwd, branch, BASE, parentTip);
  state.current = null;
  return { updated: true, output };
}

async function runQueue(cwd, state) {
  const log = [];
  while (state.queue.length) {
    const branch = state.queue[0];
    // When resuming, the branch that stopped was finished by the user (rebase --continue), so it counts as updated.
    const resumed = state.current?.branch === branch;
    const { parents, bases } = await readStackConfig(cwd);
    const worktrees = await worktreeMap(cwd);
    const res = await syncOne(cwd, state, branch, parents, bases, worktrees);
    if (res.stopped) {
      await saveState(cwd, state);
      return {
        stopped: true,
        branch,
        where: state.current.where,
        remaining: state.queue.slice(1),
        output: `Conflicts while syncing ${branch} onto ${state.current.parent}.\n\n${res.output}`,
      };
    }
    state.queue.shift();
    state.current = null;
    const updated = res.updated || (resumed && res.upToDate);
    if (updated) state.done.push(branch);
    log.push(`${branch}: ${updated ? 'updated' : res.upToDate ? 'already up to date' : `skipped (${res.skipped})`}`);
    await saveState(cwd, state);
  }
  return finish(cwd, state, log);
}

async function finish(cwd, state, log = []) {
  const notes = [...log];
  let pushed = [];
  if (state.push && state.done.length) {
    pushed = [];
    for (const b of state.done) pushed.push(await pushBranch(cwd, b));
    for (const p of pushed) notes.push(`push ${p.branch}: ${p.skipped ? `skipped (${p.skipped})` : p.ok ? 'ok' : 'FAILED\n' + p.output}`);
  }
  if (state.original && (await currentBranch(cwd)) !== state.original && (await localBranchExists(cwd, state.original))) {
    const r = await git(cwd, ['switch', state.original], { allowFail: true });
    if (r.code !== 0) notes.push(`Could not switch back to ${state.original}: ${r.stderr.trim()}`);
  }
  if (state.stashed) {
    const r = await git(cwd, ['stash', 'pop'], { allowFail: true });
    notes.push(r.code === 0 ? 'Restored your uncommitted changes.' : `Your uncommitted changes are still in the stash (pop failed):\n${(r.stdout + r.stderr).trim()}`);
  }
  await clearState(cwd);
  return { done: state.done, pushed, output: notes.join('\n') };
}

// ----- RPC methods -----------------------------------------------------------------

export const stackMethods = {
  /** All stacks as trees, plus branches that are not part of any stack. */
  async stacks(cwd) {
    const fmt = ['%(refname:short)', '%(objectname)', '%(objectname:short)', '%(upstream:short)', '%(upstream:track)', '%(worktreepath)', '%(committerdate:iso-strict)', '%(contents:subject)'].join('%1f');
    const [{ parents, bases }, refsOut, head] = await Promise.all([
      readStackConfig(cwd),
      gitOut(cwd, ['for-each-ref', `--format=${fmt}`, 'refs/heads']),
      currentBranch(cwd),
    ]);
    const info = {};
    for (const line of refsOut.split('\n').filter(Boolean)) {
      const [name, sha, short, upstream, track, worktree, date, subject] = line.split('\x1f');
      info[name] = {
        name, sha, short, upstream: upstream || null, worktree: worktree || null, date, subject,
        gone: track.includes('gone'),
        ahead: +(track.match(/ahead (\d+)/)?.[1] || 0),
        behind: +(track.match(/behind (\d+)/)?.[1] || 0),
        current: name === head,
      };
    }
    const tracked = Object.keys(parents).filter((b) => info[b]);
    const inStack = new Set([...tracked, ...tracked.map((b) => parents[b]).filter((p) => info[p])]);

    await Promise.all(tracked.map(async (b) => {
      const n = info[b];
      const p = parents[b];
      n.parent = p;
      if (!info[p]) {
        n.parentMissing = true;
        return;
      }
      const base = await effectiveBase(cwd, `refs/heads/${b}`, `refs/heads/${p}`, bases[b]);
      const [upToDate, own, behindParent, merged] = await Promise.all([
        inSync(cwd, n.sha, info[p].sha, base),
        base ? count(cwd, `${base}..${n.sha}`) : 0,
        count(cwd, `${n.sha}..${info[p].sha}`),
        isAncestor(cwd, n.sha, info[p].sha),
      ]);
      // behindParent counts the parent's new commits; 0 with upToDate=false means commits must be dropped.
      Object.assign(n, { upToDate, own, behindParent: upToDate ? 0 : behindParent, merged: merged && n.sha !== info[p].sha && own > 0 });
    }));

    const build = (name, seen = new Set()) => {
      seen.add(name);
      return { ...info[name], children: childrenOf(parents, name).filter((c) => info[c] && !seen.has(c)).map((c) => build(c, seen)) };
    };
    const roots = [...inStack].filter((b) => !parents[b] || !info[parents[b]]).sort((a, b) => {
      const trunk = (x) => (/^(main|master|develop|trunk)$/.test(x) ? 0 : 1);
      return trunk(a) - trunk(b) || a.localeCompare(b);
    });
    const state = await loadState(cwd);
    const isRunning = running.has((await statePath(cwd)).toLowerCase());
    return {
      stacks: roots.map((r) => build(r)),
      untracked: Object.keys(info).filter((b) => !inStack.has(b)).sort(),
      head,
      sync: state ? { running: isRunning, root: state.root, remaining: state.queue, done: state.done, branch: state.current?.branch || null } : null,
    };
  },

  /** Guess the parent of a branch: the local branch it shares the most history with. */
  async suggestParent(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const { parents } = await readStackConfig(cwd);
    const exclude = new Set([branch, ...descendants(parents, branch)]);
    const all = (await gitOut(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter((b) => b && !exclude.has(b)).slice(0, 60);
    let best = null;
    for (const c of all) {
      const own = await count(cwd, `refs/heads/${c}..refs/heads/${branch}`);
      if (own === 0) continue; // branch is fully contained in c
      const score = own * 2 + (/^(main|master|develop|trunk)$/.test(c) ? 1 : 0); // prefer real parents over trunk on ties
      if (!best || score < best.score) best = { name: c, score };
    }
    return { parent: best?.name || null };
  },

  async stackSetParent(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const parent = safeRef(p.parent, 'parent branch');
    if (!(await localBranchExists(cwd, parent))) throw new Error(`Branch ${parent} does not exist`);
    await setParent(cwd, branch, parent);
    return true;
  },

  async stackRemove(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    await reparentChildren(cwd, branch, { dropCommits: p.dropCommits == null ? undefined : !!p.dropCommits });
    await configSet(cwd, branch, PARENT, null);
    await configSet(cwd, branch, BASE, null);
    return true;
  },

  /** Branches a sync starting at `branch` would touch, in order. */
  async stackPlan(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const { parents } = await readStackConfig(cwd);
    const queue = [...(parents[branch] && p.includeSelf !== false ? [branch] : []), ...descendants(parents, branch)];
    const root = rootOf(parents, branch);
    const upstream = (await git(cwd, ['rev-parse', '--abbrev-ref', `${root}@{upstream}`], { allowFail: true })).stdout.trim() || null;
    return { steps: queue.map((b) => ({ branch: b, parent: parents[b] })), root, rootUpstream: upstream };
  },

  /**
   * Sync `branch` (if stacked) and everything stacked on top of it.
   * p: { branch, strategy: 'rebase'|'merge', updateRoot, push, includeSelf }
   */
  async stackSync(cwd, p) {
    if (await loadState(cwd)) throw new Error('A stack sync is already in progress. Resume or cancel it first.');
    if (await opInProgress(cwd)) throw new Error('Finish or abort the merge/rebase in progress first.');
    const branch = safeRef(p.branch, 'branch');
    const { parents } = await readStackConfig(cwd);
    const queue = [...(parents[branch] && p.includeSelf !== false ? [branch] : []), ...descendants(parents, branch)];
    const log = [];

    if (p.updateRoot) {
      const root = rootOf(parents, queue[0] || branch);
      const up = (await git(cwd, ['rev-parse', '--abbrev-ref', `${root}@{upstream}`], { allowFail: true })).stdout.trim();
      if (up) {
        const remote = await configGet(cwd, `branch.${root}.remote`);
        if (remote && remote !== '.') await git(cwd, ['fetch', '--prune', remote], { timeout: NET_TIMEOUT });
        const wt = (await worktreeMap(cwd))[root];
        const r = wt
          ? await git(wt, ['merge', '--ff-only', up], { allowFail: true })
          : await git(cwd, ['fetch', '.', `refs/remotes/${up}:refs/heads/${root}`], { allowFail: true });
        // A local trunk with its own unpushed commits can't be fast-forwarded; sync onto it as it is.
        if (r.code !== 0) log.push(`⚠ ${root} has diverged from ${up} and was not updated (pull it yourself to merge them); synced onto your local ${root}.`);
        else log.push(`${root}: updated from ${up}`);
      }
    }
    if (!queue.length) return { done: [], output: [...log, 'Nothing is stacked on this branch.'].join('\n') };

    const state = {
      root: branch,
      queue,
      done: [],
      strategy: p.strategy === 'merge' ? 'merge' : 'rebase',
      push: !!p.push,
      original: await currentBranch(cwd),
      stashed: false,
      current: null,
      started: new Date().toISOString(),
    };
    // Syncing checks branches out in this worktree, so park uncommitted work for the duration.
    const dirty = (await gitOut(cwd, ['status', '--porcelain'])).trim();
    if (dirty) {
      await git(cwd, ['stash', 'push', '--include-untracked', '-m', 'gitstuff: stack sync']);
      state.stashed = true;
    }
    await saveState(cwd, state);
    const res = await whileRunning(cwd, () => runQueue(cwd, state));
    if (!res.stopped) res.output = [...log, res.output].filter(Boolean).join('\n');
    return res;
  },

  /** Continue a sync that stopped on conflicts (after the rebase/merge was continued or aborted). */
  async stackSyncResume(cwd) {
    const state = await loadState(cwd);
    if (!state) throw new Error('No stack sync in progress');
    const where = state.current?.where || cwd;
    if (await opInProgress(where)) throw new Error(`Finish the ${await opInProgress(where)} in ${where} first (resolve conflicts, then Continue).`);
    return whileRunning(cwd, () => runQueue(cwd, state));
  },

  /** Abandon a paused sync: abort the stopped rebase/merge, go back to the original branch, restore stashed work. */
  async stackSyncCancel(cwd) {
    const state = await loadState(cwd);
    if (!state) return true;
    const where = state.current?.where || cwd;
    const op = await opInProgress(where);
    if (op === 'rebase') await git(where, ['rebase', '--abort'], { allowFail: true });
    else if (op === 'merge') await git(where, ['merge', '--abort'], { allowFail: true });
    state.push = false;
    state.done = [];
    return finish(cwd, state, ['Stack sync cancelled.']);
  },
};
