// Undo for gitstuff operations.
//
// Before an undoable RPC runs, we snapshot everything it can change that git can restore:
// branch and tag refs, HEAD, the stash list, gitstuff's stack config and (for operations that
// touch files) the working tree + index via `git stash create`. After it runs we snapshot again
// and keep the difference in a journal (.git/gitstuff-undo.json, shared by all worktrees).
// Undo puts the changed pieces back, but only if they are still where the operation left them.

import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut } from './git.js';
import { parseWorktrees } from './parsers.js';
import { readStackConfig } from './stack.js';

const JOURNAL = 'gitstuff-undo.json';
const MAX_ENTRIES = 40;
const short = (s) => (s ? String(s).slice(0, 7) : '');
const firstLine = (s, n = 50) => {
  const l = String(s || '').split('\n')[0];
  return l.length > n ? l.slice(0, n) + '…' : l;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const count = (p) => (Array.isArray(p) ? p.length : p ? 1 : 0);

/**
 * Undoable operations. label(params) describes it; wt: also snapshot the working tree + index;
 * soft: when moving the current branch back, keep the work tree and index as they are (commits).
 */
export const UNDOABLE = {
  commit: { label: (p) => (p.amend ? `Amend “${firstLine(p.message) || 'last commit'}”` : `Commit “${firstLine(p.message)}”`), soft: true },
  undoLastCommit: { label: () => 'Undo last commit', soft: true },
  reset: { label: (p) => `Reset (${p.mode || 'mixed'}) to ${short(p.ref)}`, wt: true },
  merge: { label: (p) => `Merge ${p.ref}` },
  rebase: { label: (p) => `Rebase onto ${p.onto || p.upstream}` },
  rebaseInteractive: { label: (p) => `Interactive rebase onto ${short(p.base)}` },
  cherryPick: { label: (p) => `Cherry-pick ${short([].concat(p.shas || p.sha)[0])}` },
  revert: { label: (p) => `Revert ${short([].concat(p.shas || p.sha)[0])}` },
  pull: { label: () => 'Pull' },
  fastForward: { label: (p) => `Fast-forward ${p.branch}` },
  checkout: { label: (p) => `Switch to ${p.ref}`, wt: true },
  checkoutRemote: { label: (p) => `Check out ${p.remoteBranch}` },
  createBranch: { label: (p) => `Create branch ${p.name}` },
  deleteBranch: { label: (p) => `Delete ${count(p.names || p.name) === 1 ? `branch ${[].concat(p.names || p.name)[0]}` : plural(count(p.names), 'branch')}` },
  renameBranch: { label: (p) => `Rename ${p.oldName} → ${p.newName}` },
  createTag: { label: (p) => `Create tag ${p.name}` },
  deleteTag: { label: (p) => `Delete tag ${p.name}` },
  stashSave: { label: () => 'Stash changes', wt: true },
  stashApply: { label: (p) => `${p.pop ? 'Pop' : 'Apply'} ${p.ref}`, wt: true },
  stashDrop: { label: (p) => `Drop ${p.ref}` },
  stashClear: { label: () => 'Clear all stashes' },
  stashBranch: { label: (p) => `Branch ${p.name} from ${p.ref}`, wt: true },
  discard: { label: (p) => `Discard changes to ${count(p.paths) === 1 ? [].concat(p.paths)[0] : plural(count(p.paths), 'file')}`, wt: true },
  discardAll: { label: () => 'Discard all changes', wt: true },
  stage: { label: (p) => `Stage ${count(p.paths) === 1 ? [].concat(p.paths)[0] : plural(count(p.paths), 'file')}`, wt: true },
  unstage: { label: (p) => `Unstage ${count(p.paths) === 1 ? [].concat(p.paths)[0] : plural(count(p.paths), 'file')}`, wt: true },
  stageAll: { label: () => 'Stage all', wt: true },
  unstageAll: { label: () => 'Unstage all', wt: true },
  applyPatch: { label: (p) => (p.cached ? (p.reverse ? 'Unstage lines' : 'Stage lines') : 'Discard lines'), wt: true },
  stackSync: { label: (p) => `Sync stack on ${p.branch}` },
  stackSyncResume: { label: () => 'Sync stack (resumed)' },
  stackRemove: { label: (p) => `Remove ${p.branch} from stack` },
  stackSetParent: { label: (p) => `Stack ${p.branch} on ${p.parent}` },
  stackLand: { label: (p) => `Land ${p.branch}` },
  absorbApply: { label: () => 'Fold changes into earlier commits', wt: true },
};

// ----- snapshots ------------------------------------------------------------------

async function gitDirOf(cwd) {
  return (await gitOut(cwd, ['rev-parse', '--absolute-git-dir'])).trim();
}

async function opInProgress(cwd) {
  const dir = await gitDirOf(cwd);
  for (const f of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    try {
      await fs.access(path.join(dir, f));
      return true;
    } catch { /* not present */ }
  }
  return false;
}

/** Working tree + index as a commit, or null when clean. Unreachable objects, so nothing changes. */
async function stashCreate(cwd) {
  const r = await git(cwd, ['stash', 'create'], { allowFail: true });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

async function wtFingerprint(cwd, sha) {
  if (!sha) return 'clean';
  const r = await git(cwd, ['rev-parse', `${sha}^{tree}`, `${sha}^2^{tree}`, `${sha}^1`]);
  return r.stdout.trim().replace(/\s+/g, ' ');
}

const UNTRACKED_LIMIT = 2000;

/** Store untracked files in the object database so a discard/clean of them can be undone. */
async function captureUntracked(cwd, files) {
  files = files.filter((f) => !f.endsWith('/')).slice(0, UNTRACKED_LIMIT);
  if (!files.length) return {};
  const r = await git(cwd, ['hash-object', '-w', '--stdin-paths'], { input: files.join('\n') + '\n', allowFail: true });
  if (r.code !== 0) return {};
  const shas = r.stdout.trim().split('\n');
  return Object.fromEntries(files.map((f, i) => [f, shas[i]]));
}

async function untrackedFor(cwd, method, params) {
  if (method === 'discard' && Array.isArray(params.untracked)) return captureUntracked(cwd, params.untracked);
  if (method === 'discardAll' && params.untracked) {
    return captureUntracked(cwd, (await gitOut(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean));
  }
  return undefined;
}

async function readUpstreams(cwd) {
  const r = await git(cwd, ['config', '--local', '--get-regexp', '^branch\\..*\\.(remote|merge)$'], { allowFail: true });
  const map = {};
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const sp = line.indexOf(' ');
    map[line.slice(0, sp)] = line.slice(sp + 1);
  }
  return map;
}

async function snapshot(cwd, { wt }) {
  const [refsOut, stashOut, sym, headSha, stack, upstreams] = await Promise.all([
    gitOut(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']),
    git(cwd, ['log', '-g', '--format=%H%x1f%gs', 'refs/stash', '--'], { allowFail: true }),
    git(cwd, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }),
    git(cwd, ['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true }),
    readStackConfig(cwd),
    readUpstreams(cwd),
  ]);
  const refs = {};
  for (const line of refsOut.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ');
    refs[ref] = sha;
  }
  const stashes = stashOut.code === 0
    ? stashOut.stdout.split('\n').filter(Boolean).map((l) => {
      const [sha, msg] = l.split('\x1f');
      return { sha, msg };
    })
    : [];
  return {
    refs,
    stashes,
    head: { ref: sym.code === 0 ? sym.stdout.trim() : null, sha: headSha.code === 0 ? headSha.stdout.trim() : null },
    stack,
    upstreams,
    wt: wt ? await stashCreate(cwd) : undefined,
  };
}

function diffSnapshots(before, after) {
  const refs = {};
  for (const ref of new Set([...Object.keys(before.refs), ...Object.keys(after.refs)])) {
    if (before.refs[ref] !== after.refs[ref]) refs[ref] = { before: before.refs[ref] || null, after: after.refs[ref] || null };
  }
  const stashBefore = before.stashes.map((s) => s.sha).join();
  const stashAfter = after.stashes.map((s) => s.sha).join();
  const stackChanged = JSON.stringify(before.stack) !== JSON.stringify(after.stack)
    || JSON.stringify(before.upstreams || {}) !== JSON.stringify(after.upstreams || {});
  const headChanged = before.head.ref !== after.head.ref || before.head.sha !== after.head.sha;
  return {
    refs,
    stashChanged: stashBefore !== stashAfter,
    stackChanged,
    headChanged,
    any: Object.keys(refs).length > 0 || stashBefore !== stashAfter || stackChanged || headChanged,
  };
}

// ----- journal ----------------------------------------------------------------------

async function journalPath(cwd) {
  const common = (await gitOut(cwd, ['rev-parse', '--git-common-dir'])).trim();
  return path.join(path.resolve(cwd, common), JOURNAL);
}

async function loadJournal(cwd) {
  try {
    return JSON.parse(await fs.readFile(await journalPath(cwd), 'utf8'));
  } catch {
    return { entries: [], pending: null };
  }
}

async function saveJournal(cwd, j) {
  j.entries = j.entries.slice(-MAX_ENTRIES);
  await fs.writeFile(await journalPath(cwd), JSON.stringify(j));
}

/** Run an RPC method and record an undo entry if it changed anything. Returns { data, undo }. */
export async function withUndo(cwd, method, params, run) {
  const spec = UNDOABLE[method];
  if (!spec) {
    const data = await run();
    if (method === 'stackSyncCancel') await clearPendingUndo(cwd);
    return { data };
  }
  const j = await loadJournal(cwd);
  // A stack sync that paused on conflicts keeps its starting point until it is resumed to the end.
  const resuming = method === 'stackSyncResume' && j.pending;
  const before = resuming ? j.pending.before : await snapshot(cwd, spec);
  if (!resuming) before.untracked = await untrackedFor(cwd, method, params || {});
  let data;
  let error;
  try {
    data = await run();
  } catch (err) {
    error = err;
  }
  let undo = null;
  try {
    if (await opInProgress(cwd)) {
      // Stopped on conflicts: undo would fight the in-progress operation, which has its own Abort.
      if (method === 'stackSync' || method === 'stackSyncResume' || method === 'stackLand') {
        j.pending = { before, label: resuming ? j.pending.label : spec.label(params || {}), method };
        await saveJournal(cwd, j);
      }
    } else {
      const after = await snapshot(cwd, spec);
      const d = diffSnapshots(before, after);
      const wtChanged = (spec.wt && (await wtFingerprint(cwd, before.wt)) !== (await wtFingerprint(cwd, after.wt)))
        || Object.keys(before.untracked || {}).length > 0;
      if (resuming || method === 'stackSyncCancel') j.pending = null;
      if (d.any || wtChanged) {
        const entry = {
          id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          label: resuming ? j.pending?.label || spec.label(params || {}) : spec.label(params || {}),
          method,
          time: new Date().toISOString(),
          cwd,
          soft: !!spec.soft,
          before,
          after,
        };
        j.entries.push(entry);
        undo = { id: entry.id, label: entry.label };
      }
      await saveJournal(cwd, j);
    }
  } catch (err) {
    console.error('undo: failed to record', err);
  }
  if (error) throw error;
  return { data, undo };
}

export async function clearPendingUndo(cwd) {
  const j = await loadJournal(cwd);
  if (j.pending) {
    j.pending = null;
    await saveJournal(cwd, j);
  }
}

// ----- undo ---------------------------------------------------------------------------

async function worktreeMap(cwd) {
  const map = {};
  for (const w of parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain']))) {
    if (w.branch && !w.prunable) map[`refs/heads/${w.branch}`] = path.resolve(w.path);
  }
  return map;
}

/** Why undoing `entry` now could lose work, or null if everything is still as the operation left it. */
async function staleReason(cwd, entry) {
  const now = await snapshot(cwd, { wt: !!entry.after.wt || entry.after.wt === null });
  const d = diffSnapshots(entry.before, entry.after);
  for (const [ref, { after }] of Object.entries(d.refs)) {
    if ((now.refs[ref] || null) !== after) return `${ref.replace(/^refs\/(heads|tags)\//, '')} has moved since`;
  }
  if (d.headChanged && (now.head.ref !== entry.after.head.ref || now.head.sha !== entry.after.head.sha)) return 'HEAD has moved since';
  if (entry.after.wt !== undefined && (await wtFingerprint(cwd, now.wt)) !== (await wtFingerprint(cwd, entry.after.wt))) {
    return 'files in the working tree have changed since';
  }
  if (d.stashChanged && now.stashes.map((s) => s.sha).join() !== entry.after.stashes.map((s) => s.sha).join()) return 'the stash list has changed since';
  return null;
}

async function restoreBranchConfig(cwd, before) {
  await restoreStack(cwd, before.stack);
  const cur = await readUpstreams(cwd);
  const want = before.upstreams || {};
  for (const k of Object.keys(cur)) if (!(k in want)) await git(cwd, ['config', '--local', '--unset-all', k], { allowFail: true });
  for (const [k, v] of Object.entries(want)) if (cur[k] !== v) await git(cwd, ['config', '--local', k, v]);
}

async function treeFiles(cwd, sha) {
  if (!sha) return new Set();
  const r = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', sha], { allowFail: true });
  return new Set(r.code === 0 ? r.stdout.split('\0').filter(Boolean) : []);
}

async function blobSha(cwd, rev, file) {
  const r = await git(cwd, ['rev-parse', '-q', '--verify', `${rev}:${file}`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function fileHash(cwd, file) {
  const r = await git(cwd, ['hash-object', '--', file], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function writeBlob(cwd, file, sha) {
  const blob = (await git(cwd, ['cat-file', 'blob', sha], { buffer: true })).stdout;
  const full = path.join(cwd, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, blob);
}

async function restoreStack(cwd, stack) {
  const cur = await readStackConfig(cwd);
  for (const [field, map] of [['gitstuff-parent', 'parents'], ['gitstuff-base', 'bases']]) {
    for (const b of Object.keys(cur[map])) {
      if (!(b in stack[map])) await git(cwd, ['config', '--local', '--unset-all', `branch.${b}.${field}`], { allowFail: true });
    }
    for (const [b, v] of Object.entries(stack[map])) {
      if (cur[map][b] !== v) await git(cwd, ['config', '--local', `branch.${b}.${field}`, v]);
    }
  }
}

async function restoreStashes(cwd, before, after) {
  const beforeShas = before.stashes.map((s) => s.sha);
  const afterShas = after.stashes.map((s) => s.sha);
  // Drop entries the operation created (stash save), newest first so indexes stay valid.
  const now = (await git(cwd, ['log', '-g', '--format=%H', 'refs/stash', '--'], { allowFail: true })).stdout.split('\n').filter(Boolean);
  for (let i = now.length - 1; i >= 0; i--) {
    if (!beforeShas.includes(now[i]) && afterShas.includes(now[i])) await git(cwd, ['stash', 'drop', '-q', `stash@{${i}}`]);
  }
  // Re-create entries it removed (drop/pop/clear), oldest first so the order matches.
  for (const s of [...before.stashes].reverse()) {
    if (!afterShas.includes(s.sha)) await git(cwd, ['stash', 'store', '-q', '-m', s.msg || 'restored by gitstuff undo', s.sha]);
  }
}

/** Remove untracked files that a popped/applied stash (created with -u) added to the work tree. */
async function removeUntrackedFromStash(cwd, stashSha) {
  const r = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', `${stashSha}^3`], { allowFail: true });
  if (r.code !== 0) return;
  const files = r.stdout.split('\0').filter(Boolean);
  if (!files.length) return;
  const untracked = new Set((await gitOut(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean));
  for (const f of files) if (untracked.has(f)) await fs.rm(path.join(cwd, f), { force: true });
}

async function moveRef(cwd, ref, sha) {
  // Staleness was checked up front (or the user chose to force), so no old-value guard here.
  if (sha) await git(cwd, ['update-ref', '-m', 'gitstuff: undo', ref, sha]);
  else await git(cwd, ['update-ref', '-d', ref]);
}

async function performUndo(cwd, entry) {
  const { before, after } = entry;
  const d = diffSnapshots(before, after);
  const notes = [];
  const wts = await worktreeMap(cwd);
  const here = path.resolve(cwd).toLowerCase();
  const checkedOutHere = (ref) => wts[ref] && wts[ref].toLowerCase() === here;
  const pending = new Map(Object.entries(d.refs));

  // stash save is undone by popping that stash back (restores files, index and untracked files).
  if (entry.method === 'stashSave') {
    const created = after.stashes.find((s) => !before.stashes.some((b) => b.sha === s.sha));
    const now = (await git(cwd, ['log', '-g', '--format=%H', 'refs/stash', '--'], { allowFail: true })).stdout.split('\n').filter(Boolean);
    const i = created ? now.indexOf(created.sha) : -1;
    if (i === -1) throw new Error('The stash created by this operation no longer exists');
    const r = await git(cwd, ['stash', 'pop', '--index', `stash@{${i}}`], { allowFail: true });
    if (r.code !== 0) await git(cwd, ['stash', 'pop', `stash@{${i}}`]);
    return notes;
  }

  // 1. Refs not checked out anywhere can be moved directly (this also recreates a deleted branch we must return to).
  for (const [ref, { before: b, after: a }] of pending) {
    if (!wts[ref]) {
      await moveRef(cwd, ref, b, a);
      pending.delete(ref);
    }
  }

  const wtOp = after.wt !== undefined;
  if (wtOp) {
    // Files added to the index in the "before" state get recreated by the snapshot. If an identical
    // untracked copy is in the way, remove it; if it differs, stop before touching anything.
    const beforeFiles = await treeFiles(cwd, before.wt || before.head.sha);
    const beforeHead = await treeFiles(cwd, before.head.sha);
    const untrackedNow = new Set((await gitOut(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean));
    const inTheWay = [];
    for (const f of beforeFiles) {
      if (beforeHead.has(f) || !untrackedNow.has(f)) continue;
      if ((await fileHash(cwd, f)) !== (await blobSha(cwd, before.wt, f))) throw new Error(`Undo would overwrite the untracked file ${f}, which has changed. Move it away and try again.`);
      inTheWay.push(f);
    }
    // Files that only the "after" state tracks (e.g. newly staged files) must survive `reset --hard`.
    const afterFiles = await treeFiles(cwd, after.wt || after.head.sha);
    const afterHead = await treeFiles(cwd, after.head.sha);
    const keep = [...afterFiles].filter((f) => !afterHead.has(f) && !beforeFiles.has(f));
    const keepShas = after.wt ? Object.fromEntries(await Promise.all(keep.map(async (f) => [f, await blobSha(cwd, after.wt, f)]))) : {};

    // Files are restored from the snapshot, so first return to a clean tree at the original commit.
    const headRef = after.head.ref;
    if (headRef && headRef === before.head.ref && pending.get(headRef)?.before) {
      await git(cwd, ['reset', '-q', '--hard', pending.get(headRef).before]);
      pending.delete(headRef);
    } else if (before.head.ref !== after.head.ref || before.head.sha !== after.head.sha) {
      await git(cwd, ['reset', '-q', '--hard']);
      await git(cwd, ['switch', '-q', ...(before.head.ref ? [before.head.ref.replace(/^refs\/heads\//, '')] : ['--detach', before.head.sha])]);
    } else {
      await git(cwd, ['reset', '-q', '--hard']);
    }
    if (entry.method === 'stashApply') {
      const popped = before.stashes.find((s) => !after.stashes.some((a) => a.sha === s.sha));
      const applied = popped || before.stashes[0];
      if (applied) await removeUntrackedFromStash(cwd, applied.sha);
    }
    for (const f of inTheWay) await fs.rm(path.join(cwd, f), { force: true });
    if (before.wt) {
      const r = await git(cwd, ['stash', 'apply', '-q', '--index', before.wt], { allowFail: true });
      if (r.code !== 0) await git(cwd, ['stash', 'apply', '-q', before.wt]);
    }
    for (const [f, sha] of Object.entries(keepShas)) {
      if (sha) await fs.access(path.join(cwd, f)).catch(() => writeBlob(cwd, f, sha));
    }
    for (const [f, sha] of Object.entries(before.untracked || {})) {
      await fs.access(path.join(cwd, f)).catch(() => writeBlob(cwd, f, sha));
    }
  } else if (before.head.ref !== after.head.ref || (!before.head.ref && before.head.sha !== after.head.sha)) {
    // 2. Switch back to where HEAD was.
    const target = before.head.ref ? before.head.ref.replace(/^refs\/heads\//, '') : null;
    const r = await git(cwd, ['switch', ...(target ? [target] : ['--detach', before.head.sha])], { allowFail: true });
    if (r.code !== 0) throw new Error(`Could not switch back to ${target || short(before.head.sha)}:\n${r.stderr.trim()}`);
  }

  // 3. Branches still checked out somewhere: move them with reset so the files follow.
  for (const [ref, { before: b, after: a }] of pending) {
    const nowWt = (await worktreeMap(cwd))[ref];
    if (!nowWt) {
      await moveRef(cwd, ref, b, a);
      continue;
    }
    if (!b) {
      notes.push(`${ref.replace('refs/heads/', '')} is checked out in ${nowWt}; not deleted`);
      continue;
    }
    const inHere = nowWt.toLowerCase() === here || checkedOutHere(ref);
    const mode = entry.soft ? '--soft' : '--keep';
    const r = await git(inHere ? cwd : nowWt, ['reset', '-q', mode, b], { allowFail: true });
    if (r.code !== 0) throw new Error(`Could not move ${ref.replace('refs/heads/', '')} back:\n${r.stderr.trim()}`);
  }

  if (d.stashChanged) await restoreStashes(cwd, before, after);
  if (d.stackChanged) await restoreBranchConfig(cwd, before);
  return notes;
}

export const undoMethods = {
  async undoList(cwd) {
    const j = await loadJournal(cwd);
    return {
      entries: j.entries.slice().reverse().map((e) => ({ id: e.id, label: e.label, method: e.method, time: e.time })),
      pending: j.pending ? { label: j.pending.label } : null,
    };
  },

  /** Undo the most recent entry (or `id`, which must be the most recent). */
  async undo(cwd, p) {
    if (await opInProgress(cwd)) throw new Error('A merge/rebase is in progress. Abort or finish it first.');
    const j = await loadJournal(cwd);
    const entry = j.entries[j.entries.length - 1];
    if (!entry) throw new Error('Nothing to undo');
    if (p.id && p.id !== entry.id) throw new Error('Only the most recent operation can be undone');
    if (!p.force) {
      const reason = await staleReason(cwd, entry);
      if (reason) {
        const err = new Error(`Can't safely undo “${entry.label}”: ${reason}.`);
        err.stale = true;
        throw err;
      }
    }
    const notes = await performUndo(cwd, entry);
    j.entries.pop();
    await saveJournal(cwd, j);
    return { label: entry.label, output: notes.join('\n') };
  },

  async undoClear(cwd) {
    await saveJournal(cwd, { entries: [], pending: null });
    return true;
  },
};

export async function undoPeek(cwd) {
  const j = await loadJournal(cwd);
  const e = j.entries[j.entries.length - 1];
  return { label: e?.label || null, count: j.entries.length };
}
