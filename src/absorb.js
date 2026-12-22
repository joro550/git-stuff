// Absorb: fold uncommitted changes into the earlier commits they belong to.
//
// Each changed hunk is matched to the commit that last touched those lines (git blame, limited to
// this branch's own commits). For every target commit we build a "fixup!" commit containing exactly
// its hunks, then `git rebase -i --autosquash --update-refs` folds them in. --update-refs moves the
// stacked branches lower down too, and anything stacked above is synced afterwards.
//
// File contents are built directly from the -U0 hunks (no `git apply`), and the result is checked
// against git's own view of the change before anything is written.

import crypto from 'node:crypto';
import path from 'node:path';
import { git, gitOut } from './git.js';
import { parseBlame } from './parsers.js';
import { readStackConfig, rootOf, mergeBase, worktreeMap, stackMethods } from './stack.js';

const MAX_FILES = 200;
const MAX_CANDIDATES = 300;
const TRUNKS = ['main', 'master', 'develop', 'trunk'];

async function currentBranch(cwd) {
  const r = await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function branchExists(cwd, name) {
  return (await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`], { allowFail: true })).code === 0;
}

async function supportsUpdateRefs(cwd) {
  const m = (await gitOut(cwd, ['version'])).match(/(\d+)\.(\d+)/);
  return !!m && (+m[1] > 2 || (+m[1] === 2 && +m[2] >= 38));
}

/** Branches below `head` in its stack, nearest first (excluding the trunk at the bottom). */
function lineage(parents, head) {
  const out = [];
  const seen = new Set([head]);
  let cur = parents[head];
  while (cur && parents[cur] && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = parents[cur];
  }
  return out;
}

/** Where this branch's own commits start: the stack's trunk, a main-like branch, the upstream, or the last 100 commits. */
async function findBase(cwd, head, parents) {
  let trunk = parents[head] ? rootOf(parents, head) : null;
  if (!trunk) {
    for (const t of TRUNKS) if (t !== head && (await branchExists(cwd, t))) { trunk = t; break; }
  }
  let base = trunk ? await mergeBase(cwd, `refs/heads/${trunk}`, 'HEAD') : null;
  if (!base) {
    const up = await git(cwd, ['rev-parse', '-q', '--verify', '@{upstream}'], { allowFail: true });
    if (up.code === 0) base = await mergeBase(cwd, up.stdout.trim(), 'HEAD');
  }
  if (!base) {
    const list = (await gitOut(cwd, ['rev-list', '--max-count=101', 'HEAD'])).split('\n').filter(Boolean);
    base = list.length > 100 ? list[100] : null; // null: the whole history is fair game
  }
  return base;
}

/** Parse a -U0 diff of a single file into hunks. */
function parseHunks(diff) {
  const hunks = [];
  let cur = null;
  let binary = false;
  let nonl = false;
  for (const line of diff.split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      cur = { oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newCount: m[4] === undefined ? 1 : +m[4], header: line, old: [], new: [] };
      hunks.push(cur);
    } else if (!cur) {
      if (/^Binary files|^GIT binary patch/.test(line)) binary = true;
    } else if (line.startsWith('-')) cur.old.push(line.slice(1));
    else if (line.startsWith('+')) cur.new.push(line.slice(1));
    else if (line.startsWith('\\')) nonl = true;
  }
  return { hunks, binary, nonl };
}

function splitLines(text) {
  const lines = text.split('\n');
  const eol = text.endsWith('\n');
  if (eol) lines.pop();
  return { lines, eol };
}

/** Apply a subset of -U0 hunks (all relative to the same original) to the original text. */
export function applyHunks(original, hunks) {
  const { lines, eol } = splitLines(original);
  for (const h of [...hunks].sort((a, b) => b.oldStart - a.oldStart)) {
    const at = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    lines.splice(at, h.oldCount, ...h.new);
  }
  return lines.length ? lines.join('\n') + (eol ? '\n' : '') : '';
}

const utf8Clean = (buf) => Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);

async function hashText(cwd, text, write = false) {
  return (await gitOut(cwd, ['hash-object', '--no-filters', '--stdin', ...(write ? ['-w'] : [])], { input: text })).trim();
}

/** Changed files with modes and blob ids (`--raw -z`). */
async function rawChanges(cwd, cached) {
  const out = await gitOut(cwd, ['diff', ...(cached ? ['--cached'] : []), '--raw', '--no-abbrev', '-z', '--no-renames', '--no-ext-diff']);
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = parts[i].match(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/);
    if (m) files.push({ oldMode: m[1], newMode: m[2], dst: m[4], status: m[5], path: parts[i + 1] });
  }
  return files;
}

/** Commits that a set of blamed lines belongs to (only this branch's own commits count). */
async function blameTargets(cwd, base, file, from, to, candidates) {
  const r = await git(cwd, ['blame', '--porcelain', '-L', `${from},${to}`, base ? `${base}..HEAD` : 'HEAD', '--', file], { allowFail: true });
  if (r.code !== 0) return null;
  const { lines } = parseBlame(r.stdout);
  return new Set(lines.map((l) => (candidates.has(l.sha) ? l.sha : 'outside')));
}

/** Build the absorb plan for the staged changes (or, when nothing is staged, the unstaged ones). */
export async function buildPlan(cwd, { paths } = {}) {
  const head = await currentBranch(cwd);
  if (!head) throw new Error('Check out a branch first (HEAD is detached).');
  const headSha = (await gitOut(cwd, ['rev-parse', 'HEAD'])).trim();
  const { parents } = await readStackConfig(cwd);
  const base = await findBase(cwd, head, parents);
  if (base === headSha) throw new Error(`${head} has no commits of its own to fold changes into.`);
  const range = base ? `${base}..HEAD` : 'HEAD';
  if ((await gitOut(cwd, ['rev-list', '--merges', '--max-count=1', range])).trim()) {
    throw new Error('This branch contains merge commits; absorbing would have to rebase across them. Use an interactive rebase instead.');
  }
  const log = (await gitOut(cwd, ['log', `--max-count=${MAX_CANDIDATES}`, '--format=%H%x1f%h%x1f%s', range])).split('\n').filter(Boolean);
  const commits = log.map((l) => {
    const [sha, short, subject] = l.split('\x1f');
    return { sha, short, subject, branch: head };
  });
  const candidates = new Set(commits.map((c) => c.sha));
  // Label each commit with the lowest stack branch that contains it.
  for (const b of lineage(parents, head)) {
    const own = new Set((await gitOut(cwd, ['rev-list', base ? `${base}..refs/heads/${b}` : `refs/heads/${b}`])).split('\n').filter(Boolean));
    for (const c of commits) if (own.has(c.sha)) c.branch = b;
  }

  let cached = (await gitOut(cwd, ['diff', '--cached', '--name-only'])).trim() !== '';
  const source = cached ? 'staged' : 'worktree';
  let changes = await rawChanges(cwd, cached);
  if (paths?.length) changes = changes.filter((f) => paths.includes(f.path));
  if (!changes.length) throw new Error('No changes to absorb. Edit some files (or stage the hunks you want to fold in) first.');

  const files = [];
  const digest = crypto.createHash('sha1').update(`${headSha}\0${source}\0`);
  for (const ch of changes.slice(0, MAX_FILES)) {
    const f = { path: ch.path, hunks: [], reason: null, mode: ch.oldMode };
    files.push(f);
    if (ch.status === 'A') f.reason = 'new file';
    else if (ch.status === 'D') f.reason = 'deleted file';
    else if (ch.oldMode === '160000' || ch.newMode === '160000') f.reason = 'submodule';
    else if (ch.oldMode !== ch.newMode) f.reason = 'file mode changed';
    if (f.reason) continue;

    const diff = await gitOut(cwd, ['diff', ...(cached ? ['--cached'] : []), '-U0', '--no-renames', '--no-ext-diff', '--no-color', '--', ch.path]);
    digest.update(`${ch.path}\0${diff}\0`);
    const { hunks, binary, nonl } = parseHunks(diff);
    const original = (await git(cwd, ['cat-file', 'blob', `HEAD:${ch.path}`], { buffer: true })).stdout;
    if (binary || isBinary(original)) { f.reason = 'binary file'; continue; }
    if (nonl) { f.reason = 'changes the missing newline at the end of the file'; continue; }
    if (!utf8Clean(original)) { f.reason = 'not UTF-8 text'; continue; }

    // Sanity check: applying every hunk must reproduce exactly what git sees as the new content.
    const expected = cached
      ? ch.dst
      : (await gitOut(cwd, ['hash-object', `--path=${ch.path}`, '--', ch.path])).trim();
    if ((await hashText(cwd, applyHunks(original.toString('utf8'), hunks))) !== expected) {
      f.reason = 'could not reproduce the change exactly (line endings or encoding)';
      continue;
    }

    const lineCount = splitLines(original.toString('utf8')).lines.length;
    for (const [hi, h] of hunks.entries()) {
      let from;
      let to;
      if (h.oldCount > 0) {
        from = h.oldStart;
        to = h.oldStart + h.oldCount - 1;
      } else {
        // Pure insertion: use the lines around it.
        from = Math.max(1, h.oldStart);
        to = Math.min(lineCount, h.oldStart + 1);
      }
      let target = null;
      let reason = null;
      if (lineCount === 0 || from > to) reason = 'nothing to compare with';
      else {
        const shas = await blameTargets(cwd, base, ch.path, from, to, candidates);
        if (!shas) reason = 'could not blame these lines';
        else if (shas.has('outside')) reason = shas.size > 1 ? 'mixes lines from this branch and older code' : 'changes lines older than this branch';
        else if (shas.size > 1) reason = 'touches lines from several commits';
        else target = [...shas][0];
      }
      f.hunks.push({
        id: `${files.length - 1}:${hi}`,
        header: h.header,
        old: h.old.slice(0, 40),
        new: h.new.slice(0, 40),
        more: Math.max(0, h.old.length - 40) + Math.max(0, h.new.length - 40),
        target,
        reason,
      });
    }
  }
  return {
    branch: head,
    source,
    base,
    fingerprint: digest.digest('hex'),
    commits,
    files,
    truncated: changes.length > MAX_FILES,
  };
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Re-read the hunk data for the files named in the plan (same filters as buildPlan). */
async function loadHunks(cwd, cached, file) {
  const diff = await gitOut(cwd, ['diff', ...(cached ? ['--cached'] : []), '-U0', '--no-renames', '--no-ext-diff', '--no-color', '--', file]);
  return parseHunks(diff).hunks;
}

/**
 * Fold hunks into commits. assignments: { [hunkId]: commitSha }. Unassigned hunks stay uncommitted.
 * After the rebase, branches stacked above the rewritten ones are synced.
 */
export async function applyPlan(cwd, { fingerprint, assignments }) {
  const plan = await buildPlan(cwd);
  if (plan.fingerprint !== fingerprint) throw new Error('Your changes or commits changed since the plan was made. Open Absorb again.');
  const byCommit = new Map();
  for (const f of plan.files) {
    for (const h of f.hunks) {
      const sha = assignments?.[h.id];
      if (!sha) continue;
      if (!plan.commits.some((c) => c.sha === sha)) throw new Error(`Commit ${sha.slice(0, 7)} is not one of this branch's commits`);
      if (!byCommit.has(sha)) byCommit.set(sha, []);
      byCommit.get(sha).push(h.id);
    }
  }
  if (!byCommit.size) throw new Error('Pick a commit for at least one change.');

  // Branches whose commits get rewritten must be movable from here (--update-refs skips other worktrees).
  const { parents } = await readStackConfig(cwd);
  const below = lineage(parents, plan.branch);
  const wts = await worktreeMap(cwd);
  const here = path.resolve(cwd).toLowerCase();
  const targeted = new Set([...byCommit.keys()].map((sha) => plan.commits.find((c) => c.sha === sha).branch));
  for (const b of below) {
    if (targeted.has(b) && wts[b] && wts[b].toLowerCase() !== here) {
      throw new Error(`${b} is checked out in another worktree (${wts[b]}), so it can't be rewritten from here.`);
    }
  }
  const updateRefs = await supportsUpdateRefs(cwd);
  if (!updateRefs && [...targeted].some((b) => b !== plan.branch)) {
    throw new Error('Folding changes into lower stacked branches needs git 2.38 or newer.');
  }

  const cached = plan.source === 'staged';
  const order = plan.commits.map((c) => c.sha).filter((sha) => byCommit.has(sha)).reverse(); // oldest first
  const savedIndex = (await gitOut(cwd, ['write-tree'])).trim();
  const beforeRefs = await gitOut(cwd, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']);

  // Per file: original content, its hunks, and which ones have been committed so far.
  const fileData = new Map();
  for (const [fi, f] of plan.files.entries()) {
    if (f.reason || !f.hunks.some((h) => assignments?.[h.id])) continue;
    const original = (await git(cwd, ['cat-file', 'blob', `HEAD:${f.path}`], { buffer: true })).stdout.toString('utf8');
    fileData.set(fi, { path: f.path, mode: f.mode, original, hunks: await loadHunks(cwd, cached, f.path), applied: new Set() });
  }

  await git(cwd, ['reset', '-q']); // index = HEAD; the work tree keeps every change
  try {
    for (const sha of order) {
      const touched = new Set();
      for (const id of byCommit.get(sha)) {
        const [fi, hi] = id.split(':').map(Number);
        fileData.get(fi).applied.add(hi);
        touched.add(fi);
      }
      for (const fi of touched) {
        const d = fileData.get(fi);
        const content = applyHunks(d.original, [...d.applied].map((i) => d.hunks[i]));
        const blob = await hashText(cwd, content, true);
        await git(cwd, ['update-index', '--cacheinfo', `${d.mode},${blob},${d.path}`]);
      }
      await git(cwd, ['commit', '-q', '--no-verify', '-m', `fixup! ${sha}`]);
    }
  } catch (err) {
    await git(cwd, ['read-tree', savedIndex], { allowFail: true });
    throw err;
  }
  // Put back whatever was staged and not absorbed (for unstaged sources the index matches HEAD).
  if (cached) await git(cwd, ['read-tree', savedIndex]);
  else await git(cwd, ['reset', '-q']);

  // Park the remaining changes while the rebase runs.
  const dirty = (await gitOut(cwd, ['status', '--porcelain', '--untracked-files=no'])).trim() !== '';
  if (dirty) await git(cwd, ['stash', 'push', '-q', '-m', 'gitstuff: absorb (remaining changes)']);

  const oldest = order[0];
  const hasParent = (await git(cwd, ['rev-parse', '-q', '--verify', `${oldest}^`], { allowFail: true })).code === 0;
  const r = await git(cwd, ['rebase', '-i', '--autosquash', ...(updateRefs ? ['--update-refs'] : []), hasParent ? `${oldest}^` : '--root'], {
    allowFail: true,
    env: { GIT_SEQUENCE_EDITOR: 'true' },
  });
  const output = [(r.stdout + r.stderr).trim()];
  if (r.code !== 0) {
    return {
      stopped: true,
      conflicts: true,
      output: `${output[0]}\n\nThe fold-in stopped on conflicts. Resolve them and continue the rebase.${dirty ? '\nYour other uncommitted changes are in the stash "gitstuff: absorb (remaining changes)"; pop it afterwards.' : ''}`,
    };
  }
  if (dirty) {
    const pop = await git(cwd, ['stash', 'pop', '-q', '--index'], { allowFail: true });
    if (pop.code !== 0) {
      const plain = await git(cwd, ['stash', 'pop', '-q'], { allowFail: true });
      if (plain.code !== 0) output.push('Your remaining changes could not be restored automatically; they are in the stash list.');
    }
  }

  // Sync whatever is stacked above the lowest rewritten branch.
  const before = Object.fromEntries(beforeRefs.split('\n').filter(Boolean).map((l) => l.split(' ')));
  const after = Object.fromEntries((await gitOut(cwd, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'])).split('\n').filter(Boolean).map((l) => l.split(' ')));
  const rewritten = [plan.branch, ...below].filter((b) => before[b] && after[b] && before[b] !== after[b]);
  const lowest = rewritten[rewritten.length - 1];
  let sync = null;
  const latestParents = (await readStackConfig(cwd)).parents;
  if (lowest && Object.values(latestParents).includes(lowest)) {
    sync = await stackMethods.stackSync(cwd, { branch: lowest, includeSelf: false });
    if (sync.output) output.push(sync.output);
  }
  const folded = [...byCommit.values()].reduce((n, ids) => n + ids.length, 0);
  return {
    folded,
    commits: order.length,
    rewritten,
    stopped: sync?.stopped,
    output: [`Folded ${folded} change(s) into ${order.length} commit(s).`, ...output.filter(Boolean)].join('\n'),
  };
}

export const absorbMethods = {
  absorbPlan: (cwd, p) => buildPlan(cwd, p),
  absorbApply: (cwd, p) => applyPlan(cwd, p),
};

export { parseHunks };
