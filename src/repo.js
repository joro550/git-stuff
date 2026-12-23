import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, gitOut, safeRef, tokenize, getActivity, clearActivity } from './git.js';
import { codeKnowledge, codeKnowledgeHistory, reviewKnowledge } from './knowledge.js';
import { stackMethods, stackOverview, readStackConfig, setParent, reparentChildren, renameParent } from './stack.js';
import { predictMethods } from './predict.js';
import { moduleMethods, lfsPointer } from './modules.js';
import { bisectMethods } from './bisect.js';
import { undoMethods, undoPeek } from './undo.js';
import { handoffMethods } from './handoffs.js';
import { reviewTemplateMethods } from './review-templates.js';
import { symbolReferences, applySymbolRename } from './code-intelligence.js';
import { symbolHistory } from './symbol-history.js';
import { apiChanges } from './api-changes.js';
import { semanticDiff, testSuggestions, deadCodeCandidates } from './code-insights.js';
import { duplicateCode } from './duplicate-code.js';
import { runCpuProfile } from './cpu-profile.js';
import { structuralSearch } from './structural-search.js';
import { buildSearchIndex, searchIndexStatus, clearSearchIndex } from './search-index.js';
import { runWasiPlugin, scanWasiRepository } from './wasi-plugins.js';
import { startExecution, executionStatus, controlExecution } from './execution-visualizer.js';
import { fileCoverage } from './coverage.js';
import { angularAccessibility, runProjectTests } from './project-tools.js';
import { angularExplorer, dependencyGraph } from './project-explorer.js';
import { angularRoutes } from './angular-routes.js';
import { prImpactMap } from './pr-impact-map.js';
import { packageVersions } from './package-versions.js';
import { resolveStackTrace } from './stack-traces.js';
import { dockerMethods } from './docker-runner.js';
import { taskWorkspaceMethods } from './task-workspaces.js';
import { dockerComposeMethods } from './docker-compose.js';
import {
  FS, LOG_FORMAT, parseLog, parseStatus, parseBranches, BRANCH_FIELDS,
  parseWorktrees, parseBlame, parseNameStatusZ, parseNumstatZ, parseLsTree, parseRemotes,
  parseFileHistory, parseDecorations,
} from './parsers.js';

const NET_TIMEOUT = 10 * 60 * 1000;
const MAX_TEXT = 3 * 1024 * 1024;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { startTaskInternal: _startTaskInternal, ...publicDockerMethods } = dockerMethods;

const bool = (v) => v === true || v === 'true' || v === 1;
const int = (v, d) => (Number.isFinite(+v) && v !== '' && v != null ? Math.max(0, Math.floor(+v)) : d);
const paths = (p) => {
  const list = Array.isArray(p) ? p : [p];
  const clean = list.filter((x) => typeof x === 'string' && x.length);
  if (!clean.length) throw new Error('No paths given');
  return clean;
};

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p) {
  try {
    return (await fsp.readFile(p, 'utf8')).trim();
  } catch {
    return null;
  }
}

async function hasHead(cwd) {
  const r = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
  return r.code === 0;
}

async function currentBranch(cwd) {
  const r = await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function defaultRemote(cwd, branch) {
  if (branch) {
    const r = await git(cwd, ['config', '--get', `branch.${branch}.remote`], { allowFail: true });
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  const remotes = (await gitOut(cwd, ['remote'])).split('\n').filter(Boolean);
  if (remotes.includes('origin')) return 'origin';
  return remotes[0] || null;
}

/** Detect in-progress operations (merge, rebase, cherry-pick...). */
async function repoState(gitDir) {
  const p = (...x) => path.join(gitDir, ...x);
  const state = { op: null, detail: null };
  if (await exists(p('rebase-merge'))) {
    state.op = 'rebase';
    state.detail = {
      step: +(await readText(p('rebase-merge', 'msgnum'))) || null,
      total: +(await readText(p('rebase-merge', 'end'))) || null,
      headName: (await readText(p('rebase-merge', 'head-name')))?.replace(/^refs\/heads\//, '') || null,
      onto: (await readText(p('rebase-merge', 'onto'))) || null,
      interactive: await exists(p('rebase-merge', 'interactive')),
      stopped: (await readText(p('rebase-merge', 'stopped-sha'))) || null,
    };
  } else if (await exists(p('rebase-apply'))) {
    state.op = (await exists(p('rebase-apply', 'applying'))) ? 'am' : 'rebase';
    state.detail = {
      step: +(await readText(p('rebase-apply', 'next'))) || null,
      total: +(await readText(p('rebase-apply', 'last'))) || null,
    };
  } else if (await exists(p('MERGE_HEAD'))) {
    state.op = 'merge';
    state.detail = { head: await readText(p('MERGE_HEAD')), message: await readText(p('MERGE_MSG')) };
  } else if (await exists(p('CHERRY_PICK_HEAD'))) {
    state.op = 'cherry-pick';
    state.detail = { head: await readText(p('CHERRY_PICK_HEAD')) };
  } else if (await exists(p('REVERT_HEAD'))) {
    state.op = 'revert';
    state.detail = { head: await readText(p('REVERT_HEAD')) };
  }
  if (await exists(p('BISECT_LOG'))) state.bisecting = true;
  return state;
}

function logArgs(p) {
  const args = ['log', '--decorate=full', `--format=${LOG_FORMAT}`];
  args.push(p.order === 'topo' ? '--topo-order' : '--date-order');
  if (p.search) {
    args.push('-i', '--extended-regexp');
    args.push(`--grep=${p.search}`);
  }
  if (p.author) args.push(`--author=${p.author}`, '-i');
  if (p.pickaxe) args.push(`-S${p.pickaxe}`);
  if (p.since) args.push(`--since=${p.since}`);
  if (p.until) args.push(`--until=${p.until}`);
  if (bool(p.firstParent)) args.push('--first-parent');
  if (bool(p.noMerges)) args.push('--no-merges');
  args.push(`--skip=${int(p.skip, 0)}`, `--max-count=${Math.min(int(p.limit, 300), 5000)}`);
  if (bool(p.all)) args.push('--exclude=refs/stash', '--all');
  else if (Array.isArray(p.refs) && p.refs.length) p.refs.forEach((r) => args.push(safeRef(r)));
  else if (p.ref) args.push(safeRef(p.ref));
  else args.push('HEAD');
  args.push('--');
  if (p.path) args.push(p.path);
  return args;
}

async function showBlob(cwd, rev, file) {
  const r = await git(cwd, ['cat-file', '-p', `${rev}:${file}`], { buffer: true, allowFail: true });
  if (r.code !== 0) return null;
  return r.stdout;
}

function blobResult(buf) {
  if (buf == null) return { missing: true };
  const lfs = lfsPointer(buf);
  if (lfs) return { lfs, size: lfs.size };
  if (isBinary(buf)) return { binary: true, size: buf.length };
  if (buf.length > MAX_TEXT) return { tooLarge: true, size: buf.length };
  return { content: buf.toString('utf8'), size: buf.length };
}

/** Build a synthetic "new file" diff for an untracked file. */
async function untrackedDiff(cwd, file) {
  const full = path.join(cwd, file);
  const st = await fsp.stat(full);
  if (st.isDirectory()) return { diff: '', note: 'Directory (possibly a nested repository)' };
  if (st.size > MAX_TEXT) return { diff: '', note: `File too large to display (${st.size} bytes)` };
  const buf = await fsp.readFile(full);
  if (isBinary(buf)) return { diff: '', binary: true, note: `Binary file (${buf.length} bytes)` };
  const text = buf.toString('utf8');
  if (!text.length) return { diff: '', note: 'Empty file' };
  const noNl = !text.endsWith('\n');
  const lines = (noNl ? text : text.slice(0, -1)).split('\n');
  let diff = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n`;
  diff += lines.map((l) => '+' + l).join('\n') + '\n';
  if (noNl) diff += '\\ No newline at end of file\n';
  return { diff, untracked: true };
}

function wsArgs(p) {
  const a = [];
  if (bool(p.ignoreWs)) a.push('-w');
  a.push(`-U${int(p.context, 3)}`);
  return a;
}

async function tmpFile(name, content) {
  const dir = path.join(os.tmpdir(), 'gitstuff');
  await fsp.mkdir(dir, { recursive: true });
  const f = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`);
  await fsp.writeFile(f, content);
  return f;
}

const shPath = (p) => `"${p.replace(/\\/g, '/').replace(/"/g, '\\"')}"`;

/** Resolve and verify that a path given by the client is inside the repo or one of its worktrees. */
async function ensureInsideRepo(cwd, target) {
  const abs = path.resolve(cwd, target);
  const wts = parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain']));
  const roots = [cwd, ...wts.map((w) => path.resolve(w.path))].map((r) => r.toLowerCase());
  const lower = abs.toLowerCase();
  if (!roots.some((r) => lower === r || lower.startsWith(r + path.sep))) throw new Error('Path is outside of the repository');
  return abs;
}

export function openWithOS(target) {
  return new Promise((resolve, reject) => {
    let cmd = 'xdg-open';
    let args = [target];
    if (process.platform === 'win32') {
      cmd = 'explorer.exe';
      args = [target.replace(/\//g, '\\')];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

// ---------------------------------------------------------------------------
// RPC methods. Each receives (cwd, params) where cwd is the repository root.
// ---------------------------------------------------------------------------

export const repoMethods = {
  async overview(cwd) {
    const [revs, statusOut, stashOut, remotesOut, userName, userEmail] = await Promise.all([
      gitOut(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']),
      gitOut(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']),
      git(cwd, ['stash', 'list', '--format=%gd'], { allowFail: true }),
      gitOut(cwd, ['remote']),
      git(cwd, ['config', '--get', 'user.name'], { allowFail: true }),
      git(cwd, ['config', '--get', 'user.email'], { allowFail: true }),
    ]);
    const [top, gitDir, commonDirRaw] = revs.split('\n');
    const commonDir = path.resolve(top, commonDirRaw);
    const status = parseStatus(statusOut);
    const [state, stack, undo] = await Promise.all([repoState(gitDir), stackOverview(cwd, status.branch.head), undoPeek(cwd)]);
    let headSubject = null;
    if (status.branch.oid) {
      headSubject = await gitOut(cwd, ['log', '-1', '--format=%s', 'HEAD']).catch(() => null);
    }
    return {
      top,
      gitDir,
      commonDir,
      isWorktree: path.resolve(gitDir).toLowerCase() !== commonDir.toLowerCase(),
      name: path.basename(top),
      status,
      state,
      stack,
      undo,
      headSubject,
      stashCount: stashOut.stdout.split('\n').filter(Boolean).length,
      remotes: remotesOut.split('\n').filter(Boolean),
      user: { name: userName.stdout.trim(), email: userEmail.stdout.trim() },
    };
  },

  async status(cwd) {
    return parseStatus(await gitOut(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']));
  },

  async repoHealth(cwd) {
    const [version, name, email, status, lfs] = await Promise.all([
      git(cwd, ['--version'], { allowFail: true }),
      git(cwd, ['config', '--get', 'user.name'], { allowFail: true }),
      git(cwd, ['config', '--get', 'user.email'], { allowFail: true }),
      git(cwd, ['status', '--porcelain'], { allowFail: true }),
      git(cwd, ['lfs', 'version'], { allowFail: true }),
    ]);
    return { checks: [
      { name: 'Git', ok: version.code === 0, detail: (version.stdout || version.stderr).trim() },
      { name: 'Repository', ok: status.code === 0, detail: status.code === 0 ? 'Git can read this working tree' : status.stderr.trim() },
      { name: 'Commit name', ok: name.code === 0 && !!name.stdout.trim(), detail: name.stdout.trim() || name.stderr.trim() || 'Not configured' },
      { name: 'Commit email', ok: email.code === 0 && !!email.stdout.trim(), detail: email.stdout.trim() || email.stderr.trim() || 'Not configured' },
      { name: 'Git LFS (optional)', ok: lfs.code === 0, detail: (lfs.stdout || lfs.stderr).trim() },
    ] };
  },

  // ----- working tree ------------------------------------------------------

  async diffFile(cwd, p) {
    const file = p.path;
    if (!file) throw new Error('Missing path');
    if (p.kind === 'untracked') return untrackedDiff(cwd, file);
    if (p.kind === 'conflicted') {
      const buf = await fsp.readFile(path.join(cwd, file)).catch(() => null);
      return { conflicted: true, ...blobResult(buf) };
    }
    if (bool(p.submodule)) {
      const sum = await gitOut(cwd, ['diff', ...(p.kind === 'staged' ? ['--cached'] : []), '--submodule=log', '--', file]);
      const st = await git(path.join(cwd, file), ['status', '--porcelain'], { allowFail: true });
      return { submodule: { path: file, abs: path.join(cwd, file), summary: sum, dirty: st.code === 0 ? st.stdout.split('\n').filter(Boolean).length : null } };
    }
    const args = ['diff', '--no-ext-diff', ...wsArgs(p), '-M'];
    if (p.kind === 'staged') args.push('--cached');
    args.push('--');
    if (p.orig) args.push(p.orig);
    args.push(file);
    const diff = await gitOut(cwd, args);
    return { diff: diff ? diff + '\n' : '' };
  },

  async stage(cwd, p) {
    await git(cwd, ['add', '-A', '--', ...paths(p.paths)]);
    return true;
  },

  async stageAll(cwd) {
    await git(cwd, ['add', '-A']);
    return true;
  },

  async unstage(cwd, p) {
    if (await hasHead(cwd)) await git(cwd, ['reset', '-q', 'HEAD', '--', ...paths(p.paths)]);
    else await git(cwd, ['rm', '--cached', '-r', '-q', '--', ...paths(p.paths)]);
    return true;
  },

  async unstageAll(cwd) {
    if (await hasHead(cwd)) await git(cwd, ['reset', '-q', 'HEAD']);
    else await git(cwd, ['rm', '--cached', '-r', '-q', '.']);
    return true;
  },

  async discard(cwd, p) {
    const list = paths(p.paths);
    const untracked = Array.isArray(p.untracked) ? p.untracked : [];
    const tracked = list.filter((x) => !untracked.includes(x));
    if (tracked.length) await git(cwd, ['checkout', '--', ...tracked]);
    if (untracked.length) await git(cwd, ['clean', '-f', '-d', '--', ...untracked]);
    return true;
  },

  async discardAll(cwd, p) {
    await git(cwd, ['reset', '--hard', '-q']);
    if (bool(p.untracked)) await git(cwd, ['clean', '-f', '-d']);
    return true;
  },

  /** Apply a (partial) patch to the index or working tree. Used for hunk/line staging. */
  async applyPatch(cwd, p) {
    if (!p.patch) throw new Error('Missing patch');
    const args = ['apply', '--whitespace=nowarn', '--recount'];
    if (bool(p.cached)) args.push('--cached');
    if (bool(p.reverse)) args.push('--reverse');
    if (bool(p.check)) args.push('--check');
    args.push('-');
    await git(cwd, args, { input: p.patch });
    return true;
  },

  async commit(cwd, p) {
    const args = ['commit'];
    if (bool(p.amend)) args.push('--amend');
    if (bool(p.all)) args.push('-a');
    if (bool(p.signoff)) args.push('--signoff');
    if (bool(p.noVerify)) args.push('--no-verify');
    if (bool(p.allowEmpty)) args.push('--allow-empty');
    if (p.author) args.push(`--author=${p.author}`);
    if (p.message && p.message.trim()) args.push('-F', '-');
    else if (bool(p.amend)) args.push('--no-edit');
    else throw new Error('Commit message is required');
    const r = await git(cwd, args, { input: p.message || undefined });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async appendGitignore(cwd, p) {
    const pattern = String(p.pattern || '').trim();
    if (!pattern || /[\r\n]/.test(pattern)) throw new Error('Invalid pattern');
    const file = path.join(cwd, '.gitignore');
    const cur = await fsp.readFile(file, 'utf8').catch(() => '');
    await fsp.writeFile(file, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + pattern + '\n');
    return true;
  },

  async lastCommitMessage(cwd) {
    if (!(await hasHead(cwd))) return '';
    return gitOut(cwd, ['log', '-1', '--format=%B']);
  },

  async undoLastCommit(cwd) {
    await git(cwd, ['reset', '--soft', 'HEAD~1']);
    return true;
  },

  async clean(cwd, p) {
    const args = ['clean', bool(p.dryRun) ? '-n' : '-f'];
    if (bool(p.dirs)) args.push('-d');
    if (bool(p.ignored)) args.push('-x');
    const r = await git(cwd, args);
    return {
      files: r.stdout.split('\n').filter(Boolean).map((l) => l.replace(/^Would remove |^Removing /, '')),
    };
  },

  // ----- remote operations -------------------------------------------------

  async fetch(cwd, p) {
    const args = ['fetch'];
    if (bool(p.all) || !p.remote) args.push('--all');
    if (p.prune !== false) args.push('--prune');
    if (bool(p.tags)) args.push('--tags');
    if (p.remote && !bool(p.all)) args.push(safeRef(p.remote, 'remote'));
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async pull(cwd, p) {
    const args = ['pull'];
    if (p.rebase === true || p.rebase === 'true') args.push('--rebase');
    else if (p.rebase === false || p.rebase === 'false') args.push('--no-rebase');
    if (bool(p.ffOnly)) args.push('--ff-only');
    if (bool(p.autostash)) args.push('--autostash');
    if (p.remote) {
      args.push(safeRef(p.remote, 'remote'));
      if (p.branch) args.push(safeRef(p.branch, 'branch'));
    }
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async push(cwd, p) {
    const branch = p.branch || (await currentBranch(cwd));
    const args = ['push'];
    if (p.force === 'lease') args.push('--force-with-lease');
    else if (p.force === 'force' || p.force === true) args.push('--force');
    if (bool(p.tags)) args.push('--follow-tags');
    if (bool(p.noVerify)) args.push('--no-verify');
    let upstream = null;
    if (branch) {
      const r = await git(cwd, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], { allowFail: true });
      if (r.code === 0) upstream = r.stdout.trim();
    }
    if (upstream && !p.remote && !bool(p.setUpstream) && branch !== (await currentBranch(cwd))) {
      const remote = (await git(cwd, ['config', '--get', `branch.${branch}.remote`], { allowFail: true })).stdout.trim();
      const merge = (await git(cwd, ['config', '--get', `branch.${branch}.merge`], { allowFail: true })).stdout.trim();
      args.push(safeRef(remote, 'remote'), `${safeRef(branch, 'branch')}:${safeRef(merge.replace(/^refs\/heads\//, '') || branch, 'remote branch')}`);
    } else if (p.remote || !upstream || bool(p.setUpstream)) {
      if (!branch) throw new Error('Cannot push a detached HEAD without a target branch');
      const remote = p.remote || (await defaultRemote(cwd, branch));
      if (!remote) throw new Error('No remote configured. Add a remote first.');
      if (!upstream || bool(p.setUpstream)) args.push('--set-upstream');
      args.push(safeRef(remote, 'remote'), `${safeRef(branch, 'branch')}:${p.remoteBranch ? safeRef(p.remoteBranch) : branch}`);
    }
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  // ----- branches ----------------------------------------------------------

  async branches(cwd) {
    const fmt = BRANCH_FIELDS.join('%1f');
    const [out, mergedOut, head] = await Promise.all([
      gitOut(cwd, ['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes']),
      git(cwd, ['for-each-ref', '--merged=HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { allowFail: true }),
      currentBranch(cwd),
    ]);
    const res = parseBranches(out);
    const merged = new Set(mergedOut.stdout.split('\n').filter(Boolean));
    for (const b of res.local) b.merged = merged.has(b.ref);
    for (const b of res.remote) b.merged = merged.has(`refs/remotes/${b.name}`);
    res.head = head;
    return res;
  },

  async createBranch(cwd, p) {
    const name = safeRef(p.name, 'branch name');
    const start = p.start ? safeRef(p.start, 'start point') : null;
    const parent = start || (await currentBranch(cwd));
    if (bool(p.checkout)) await git(cwd, ['switch', '-c', name, ...(start ? [start] : []), ...(bool(p.noTrack) ? ['--no-track'] : [])]);
    else await git(cwd, ['branch', name, ...(start ? [start] : [])]);
    if (p.stack !== false && parent && parent !== name && (await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${parent}`], { allowFail: true })).code === 0) {
      await setParent(cwd, name, parent);
    }
    return true;
  },

  async checkout(cwd, p) {
    const ref = safeRef(p.ref);
    const args = ['switch'];
    if (bool(p.detach)) args.push('--detach');
    if (bool(p.discardChanges)) args.push('--discard-changes');
    args.push(ref);
    const r = await git(cwd, args, { allowFail: true });
    if (r.code !== 0) {
      // Fall back to checkout for tags / commits / older git.
      const r2 = await git(cwd, ['checkout', ...(bool(p.discardChanges) ? ['-f'] : []), ref, '--'], { allowFail: true });
      if (r2.code !== 0) throw new Error(r.stderr.trim() || r2.stderr.trim());
    }
    return true;
  },

  async checkoutRemote(cwd, p) {
    const remoteBranch = safeRef(p.remoteBranch, 'remote branch');
    const local = safeRef(p.localName || remoteBranch.slice(remoteBranch.indexOf('/') + 1), 'branch name');
    const exists = await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${local}`], { allowFail: true });
    if (exists.code === 0) {
      await git(cwd, ['switch', local]);
      if (bool(p.reset)) await git(cwd, ['reset', '--hard', remoteBranch]);
    } else {
      await git(cwd, ['switch', '-c', local, '--track', remoteBranch]);
    }
    return { branch: local };
  },

  async deleteBranch(cwd, p) {
    const names = paths(p.names || p.name).map((n) => safeRef(n, 'branch'));
    for (const n of names) {
      const before = await readStackConfig(cwd);
      await reparentChildren(cwd, n);
      const r = await git(cwd, ['branch', bool(p.force) ? '-D' : '-d', n], { allowFail: true });
      if (r.code !== 0) {
        for (const [child, parent] of Object.entries(before.parents)) {
          if (parent !== n) continue;
          await git(cwd, ['config', '--local', `branch.${child}.gitstuff-parent`, parent]);
          if (before.bases[child]) await git(cwd, ['config', '--local', `branch.${child}.gitstuff-base`, before.bases[child]]);
          else await git(cwd, ['config', '--local', '--unset-all', `branch.${child}.gitstuff-base`], { allowFail: true });
        }
        throw new Error(r.stderr.trim());
      }
    }
    return true;
  },

  async deleteRemoteBranch(cwd, p) {
    const remote = safeRef(p.remote, 'remote');
    const branch = safeRef(p.branch, 'branch');
    const r = await git(cwd, ['push', remote, '--delete', branch], { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async renameBranch(cwd, p) {
    const oldName = safeRef(p.oldName, 'branch');
    const newName = safeRef(p.newName, 'new name');
    await git(cwd, ['branch', '-m', oldName, newName]);
    await renameParent(cwd, oldName, newName);
    return true;
  },

  async setUpstream(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    if (p.upstream) await git(cwd, ['branch', `--set-upstream-to=${safeRef(p.upstream, 'upstream')}`, branch]);
    else await git(cwd, ['branch', '--unset-upstream', branch]);
    return true;
  },

  /** Fast-forward a local branch to its upstream without checking it out. */
  async fastForward(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const upstream = await gitOut(cwd, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]);
    const cur = await currentBranch(cwd);
    if (cur === branch) await git(cwd, ['merge', '--ff-only', upstream]);
    else {
      const slash = upstream.indexOf('/');
      const remote = upstream.slice(0, slash);
      const rb = upstream.slice(slash + 1);
      // Fetch into the local branch directly; refuses non fast-forward updates.
      await git(cwd, ['fetch', remote, `${rb}:${branch}`], { timeout: NET_TIMEOUT });
    }
    return true;
  },

  async merge(cwd, p) {
    const args = ['merge'];
    if (bool(p.noFf)) args.push('--no-ff');
    if (bool(p.ffOnly)) args.push('--ff-only');
    if (bool(p.squash)) args.push('--squash');
    if (p.message) args.push('-m', p.message);
    else args.push('--no-edit');
    args.push(safeRef(p.ref));
    const r = await git(cwd, args, { allowFail: true });
    return { output: (r.stdout + r.stderr).trim(), code: r.code, conflicts: r.code !== 0 };
  },

  async rebase(cwd, p) {
    const args = ['rebase'];
    if (bool(p.autostash)) args.push('--autostash');
    if (p.onto && p.upstream) args.push('--onto', safeRef(p.onto), safeRef(p.upstream));
    else args.push(safeRef(p.onto || p.upstream));
    if (p.branch) args.push(safeRef(p.branch));
    const r = await git(cwd, args, { allowFail: true });
    return { output: (r.stdout + r.stderr).trim(), code: r.code, conflicts: r.code !== 0 };
  },

  /** Commits that would be part of an interactive rebase onto `base`. */
  async rebaseTodo(cwd, p) {
    const base = safeRef(p.base, 'base');
    const out = await gitOut(cwd, ['log', '--reverse', '--decorate=full', `--format=${LOG_FORMAT}`, '--no-merges', `${base}..HEAD`]);
    return parseLog(out);
  },

  /**
   * Run an interactive rebase with a todo list prepared in the UI.
   * todo: [{ action: pick|reword|edit|squash|fixup|drop, sha, message? }]
   */
  async rebaseInteractive(cwd, p) {
    const base = safeRef(p.base, 'base');
    const todo = Array.isArray(p.todo) ? p.todo : [];
    if (!todo.length) throw new Error('Empty todo list');
    const lines = [];
    for (const item of todo) {
      const sha = safeRef(item.sha, 'sha');
      if (!/^[0-9a-f]{4,64}$/i.test(sha)) throw new Error(`Invalid sha ${sha}`);
      switch (item.action) {
        case 'pick':
        case 'edit':
        case 'squash':
        case 'fixup':
        case 'drop':
          lines.push(`${item.action} ${sha}`);
          break;
        case 'reword': {
          if (!item.message || !item.message.trim()) {
            lines.push(`pick ${sha}`);
            break;
          }
          const msgFile = await tmpFile('msg.txt', item.message);
          lines.push(`pick ${sha}`);
          lines.push(`exec git commit --amend --no-verify -F ${shPath(msgFile)}`);
          break;
        }
        default:
          throw new Error(`Unknown action ${item.action}`);
      }
    }
    const todoFile = await tmpFile('todo.txt', lines.join('\n') + '\n');
    const editor = `${shPath(process.execPath)} ${shPath(path.join(HERE, 'seq-editor.js'))} ${shPath(todoFile)}`;
    const args = ['rebase', '-i'];
    if (bool(p.autostash)) args.push('--autostash');
    if (bool(p.autosquash)) args.push('--autosquash');
    args.push(base);
    const r = await git(cwd, args, { allowFail: true, env: { GIT_SEQUENCE_EDITOR: editor } });
    return { output: (r.stdout + r.stderr).trim(), code: r.code, stopped: r.code !== 0 };
  },

  /** continue / abort / skip / quit for merge, rebase, cherry-pick, revert, am. */
  async opControl(cwd, p) {
    const ops = ['merge', 'rebase', 'cherry-pick', 'revert', 'am'];
    const actions = ['continue', 'abort', 'skip', 'quit'];
    if (!ops.includes(p.op)) throw new Error(`Unknown operation ${p.op}`);
    if (!actions.includes(p.action)) throw new Error(`Unknown action ${p.action}`);
    const r = await git(cwd, [p.op, `--${p.action}`], { allowFail: true });
    if (r.code !== 0 && !/conflict/i.test(r.stdout + r.stderr)) throw new Error((r.stderr || r.stdout).trim());
    return { output: (r.stdout + r.stderr).trim(), code: r.code };
  },

  async resolveConflict(cwd, p) {
    const file = p.path;
    if (!file) throw new Error('Missing path');
    if (p.side === 'ours' || p.side === 'theirs') {
      const r = await git(cwd, ['checkout', `--${p.side}`, '--', file], { allowFail: true });
      if (r.code !== 0) {
        if (/does not have (our|their) version/.test(r.stderr)) {
          await git(cwd, ['rm', '-q', '--', file]);
          return true;
        }
        throw new Error(r.stderr.trim());
      }
    }
    await git(cwd, ['add', '--', file]);
    return true;
  },

  async conflictVersions(cwd, p) {
    const file = p.path;
    if (!file) throw new Error('Missing path');
    const [base, ours, theirs] = await Promise.all([1, 2, 3].map((n) => showBlob(cwd, `:${n}`, file)));
    return { base: blobResult(base), ours: blobResult(ours), theirs: blobResult(theirs) };
  },

  async conflictSides(cwd) {
    const gitDir = (await gitOut(cwd, ['rev-parse', '--absolute-git-dir'])).trim();
    const state = await repoState(gitDir);
    const branch = await currentBranch(cwd);
    const ref = state.op === 'merge' ? 'MERGE_HEAD' : state.op === 'rebase' ? 'REBASE_HEAD'
      : state.op === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : state.op === 'revert' ? 'REVERT_HEAD' : null;
    const named = ref ? await git(cwd, ['name-rev', '--name-only', '--no-undefined', ref], { allowFail: true }) : null;
    return {
      op: state.op,
      ours: { title: 'Ours', sub: branch || 'HEAD' },
      theirs: { title: 'Theirs', sub: named?.code === 0 ? named.stdout.trim() : ref || '' },
    };
  },

  async saveFile(cwd, p) {
    if (!p.path || typeof p.content !== 'string') throw new Error('A path and file content are required');
    const root = await fsp.realpath(cwd);
    const full = path.resolve(cwd, p.path);
    const relative = path.relative(root, full);
    if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('Path is outside the repository');
    const st = await fsp.lstat(full);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('Only regular conflicted files can be saved');
    const real = await fsp.realpath(full);
    const realRelative = path.relative(root, real);
    if (realRelative.startsWith('..' + path.sep) || realRelative === '..' || path.isAbsolute(realRelative)) throw new Error('Path is outside the repository');
    const unmerged = await git(cwd, ['ls-files', '-u', '-z', '--', `:(literal)${p.path}`]);
    if (!unmerged.stdout) throw new Error('File is no longer conflicted; reload before saving');
    const current = await fsp.readFile(full, 'utf8');
    if (p.expected != null && current !== p.expected) throw new Error('File changed since it was opened; reload before saving');
    await fsp.writeFile(full, p.content, 'utf8');
    if (bool(p.markResolved)) await git(cwd, ['add', '--', `:(literal)${p.path}`]);
    return true;
  },

  async reset(cwd, p) {
    const mode = ['soft', 'mixed', 'hard', 'keep', 'merge'].includes(p.mode) ? p.mode : 'mixed';
    await git(cwd, ['reset', `--${mode}`, safeRef(p.ref)]);
    return true;
  },

  async revert(cwd, p) {
    const args = ['revert', '--no-edit'];
    if (bool(p.noCommit)) args.push('--no-commit');
    if (p.mainline) args.push('-m', String(int(p.mainline, 1)));
    args.push(...paths(p.shas || p.sha).map((s) => safeRef(s)));
    const r = await git(cwd, args, { allowFail: true });
    return { output: (r.stdout + r.stderr).trim(), code: r.code, conflicts: r.code !== 0 };
  },

  async cherryPick(cwd, p) {
    const args = ['cherry-pick'];
    if (bool(p.noCommit)) args.push('--no-commit');
    if (bool(p.recordOrigin)) args.push('-x');
    if (p.mainline) args.push('-m', String(int(p.mainline, 1)));
    args.push(...paths(p.shas || p.sha).map((s) => safeRef(s)));
    const r = await git(cwd, args, { allowFail: true });
    return { output: (r.stdout + r.stderr).trim(), code: r.code, conflicts: r.code !== 0 };
  },

  // ----- history -----------------------------------------------------------

  async log(cwd, p) {
    if (!(await hasHead(cwd)) && !bool(p.all)) return { commits: [] };
    const r = await git(cwd, logArgs(p), { allowFail: true });
    if (r.code !== 0) {
      if (/unknown revision|bad revision|does not have any commits/.test(r.stderr)) return { commits: [], error: r.stderr.trim() };
      throw new Error(r.stderr.trim());
    }
    let commits = parseLog(r.stdout);
    // Allow jumping directly to a commit by (partial) sha.
    if (p.search && /^[0-9a-f]{4,64}$/i.test(p.search) && int(p.skip, 0) === 0) {
      const s = await git(cwd, ['log', '-1', '--decorate=full', `--format=${LOG_FORMAT}`, p.search, '--'], { allowFail: true });
      if (s.code === 0) {
        const c = parseLog(s.stdout)[0];
        if (c && !commits.some((x) => x.sha === c.sha)) commits = [c, ...commits];
      }
    }
    return { commits };
  },

  async commitDetails(cwd, p) {
    const sha = safeRef(p.sha, 'commit');
    const fmt = ['%H', '%P', '%an', '%ae', '%aI', '%cn', '%ce', '%cI', '%D', '%G?', '%GS', '%B'].join('%x1f');
    const out = await gitOut(cwd, ['show', '-s', '--decorate=full', `--format=${fmt}`, sha]);
    const [full, parents, author, email, date, committer, committerEmail, committerDate, decor, sig, signer, ...body] = out.split(FS);
    const parentList = parents ? parents.split(' ') : [];
    let nsArgs;
    let numArgs;
    if (parentList.length === 0) {
      nsArgs = ['diff-tree', '-r', '-z', '--no-commit-id', '--name-status', '-M', '--root', full];
      numArgs = ['diff-tree', '-r', '-z', '--no-commit-id', '--numstat', '-M', '--root', full];
    } else {
      nsArgs = ['diff', '-z', '--name-status', '-M', parentList[0], full];
      numArgs = ['diff', '-z', '--numstat', '-M', parentList[0], full];
    }
    const [ns, num] = await Promise.all([gitOut(cwd, nsArgs), gitOut(cwd, numArgs)]);
    const stats = parseNumstatZ(num);
    const files = parseNameStatusZ(ns).map((f) => ({ ...f, ...(stats[f.path] || {}) }));
    const message = body.join(FS).replace(/\s+$/, '');
    return {
      sha: full,
      parents: parentList,
      author,
      email,
      date,
      committer,
      committerEmail,
      committerDate,
      refs: parseDecorations(decor),
      signature: sig && sig !== 'N' ? { status: sig, signer } : null,
      subject: message.split('\n')[0],
      message,
      files,
    };
  },

  async commitFileDiff(cwd, p) {
    const sha = safeRef(p.sha, 'commit');
    const parent = p.parent ? safeRef(p.parent) : null;
    const filePaths = [p.oldPath, p.path].filter(Boolean);
    let args;
    if (!parent) {
      args = ['diff-tree', '-p', '-M', '--root', '--no-commit-id', ...wsArgs(p), sha, '--', ...filePaths];
    } else {
      args = ['diff', '--no-ext-diff', '-M', ...wsArgs(p), parent, sha, '--', ...filePaths];
    }
    const diff = await gitOut(cwd, args);
    return { diff: diff ? diff + '\n' : '' };
  },

  async commitBranches(cwd, p) {
    const sha = safeRef(p.sha, 'commit');
    const [branches, tags] = await Promise.all([
      gitOut(cwd, ['for-each-ref', `--contains=${sha}`, '--format=%(refname)', 'refs/heads', 'refs/remotes']),
      gitOut(cwd, ['for-each-ref', `--contains=${sha}`, '--format=%(refname:short)', 'refs/tags']),
    ]);
    return {
      local: branches.split('\n').filter((r) => r.startsWith('refs/heads/')).map((r) => r.slice(11)),
      remote: branches.split('\n').filter((r) => r.startsWith('refs/remotes/') && !r.endsWith('/HEAD')).map((r) => r.slice(13)),
      tags: tags.split('\n').filter(Boolean),
    };
  },

  /** Compare two refs: commits on each side and the changed files (three-dot). */
  async compare(cwd, p) {
    const base = safeRef(p.base, 'base');
    const head = safeRef(p.head, 'head');
    const [aheadOut, behindOut, mbRes] = await Promise.all([
      gitOut(cwd, ['log', '--decorate=full', `--format=${LOG_FORMAT}`, '--max-count=1000', `${base}..${head}`, '--']),
      gitOut(cwd, ['log', '--decorate=full', `--format=${LOG_FORMAT}`, '--max-count=1000', `${head}..${base}`, '--']),
      git(cwd, ['merge-base', base, head], { allowFail: true }),
    ]);
    const mergeBase = mbRes.code === 0 ? mbRes.stdout.trim() : null;
    let files = [];
    if (mergeBase || bool(p.direct)) {
      const diffBase = bool(p.direct) ? base : mergeBase;
      const [ns, num] = await Promise.all([
        gitOut(cwd, ['diff', '-z', '--name-status', '-M', diffBase, head]),
        gitOut(cwd, ['diff', '-z', '--numstat', '-M', diffBase, head]),
      ]);
      const stats = parseNumstatZ(num);
      files = parseNameStatusZ(ns).map((f) => ({ ...f, ...(stats[f.path] || {}) }));
    }
    return { ahead: parseLog(aheadOut), behind: parseLog(behindOut), mergeBase, files };
  },

  async reflog(cwd, p) {
    const ref = p.ref ? safeRef(p.ref) : 'HEAD';
    const skip = int(p.skip, 0);
    const r = await git(cwd, ['log', '-g', '--date=iso-strict', `--format=%H${'%x1f'}%h${'%x1f'}%gd${'%x1f'}%gs${'%x1f'}%s${'%x1f'}%an`, `--skip=${skip}`, `--max-count=${int(p.limit, 300)}`, ref, '--'], { allowFail: true });
    if (r.code !== 0) return { entries: [] };
    const entries = r.stdout.split('\n').filter(Boolean).map((l, i) => {
      const [sha, short, gd, action, subject, author] = l.split(FS);
      const m = gd.match(/@\{(.+)\}$/);
      return { sha, short, selector: `${ref}@{${skip + i}}`, date: m ? m[1] : null, action, subject, author };
    });
    return { entries };
  },

  // ----- files -------------------------------------------------------------

  ...stackMethods,
  ...predictMethods,
  ...moduleMethods,
  ...bisectMethods,
  ...undoMethods,
  ...handoffMethods,
  ...reviewTemplateMethods,
  symbolReferences,
  symbolHistory,
  applySymbolRename,
  apiChanges,
  semanticDiff,
  testSuggestions,
  deadCodeCandidates,
  duplicateCode,
  runCpuProfile,
  structuralSearch,
  buildSearchIndex,
  searchIndexStatus,
  clearSearchIndex,
  runWasiPlugin,
  scanWasiRepository,
  startExecution,
  executionStatus,
  controlExecution,
  fileCoverage,
  runProjectTests,
  angularAccessibility,
  angularExplorer,
  angularRoutes,
  prImpactMap,
  packageVersions,
  resolveStackTrace,
  ...publicDockerMethods,
  ...taskWorkspaceMethods,
  ...dockerComposeMethods,
  dependencyGraph,
  codeKnowledge,
  codeKnowledgeHistory,
  reviewKnowledge,

  async fileHistory(cwd, p) {
    if (!p.path) throw new Error('Missing path');
    const ref = p.ref ? safeRef(p.ref) : 'HEAD';
    const args = ['log', '--decorate=full', `--format=${LOG_FORMAT}`, '--name-status', '-M', `--max-count=${Math.min(int(p.limit, 2000), 10000)}`];
    if (p.follow !== false) args.push('--follow');
    args.push(ref, '--', p.path);
    const r = await git(cwd, args, { allowFail: true });
    if (r.code !== 0) throw new Error(r.stderr.trim());
    return { commits: parseFileHistory(r.stdout) };
  },

  /**
   * Content + diff of a file at a revision compared to its previous revision.
   * Used by the history player. Large context so the whole file is visible.
   */
  async fileRevision(cwd, p) {
    const sha = safeRef(p.sha, 'commit');
    const file = p.path;
    if (!file) throw new Error('Missing path');
    if (p.status === 'D') {
      if (!p.prevSha) return { mode: 'deleted', missing: true };
      const prev = blobResult(await showBlob(cwd, safeRef(p.prevSha), p.prevPath || file));
      return { mode: 'deleted', ...prev };
    }
    const cur = await showBlob(cwd, sha, file);
    if (!p.prevSha) return { mode: 'added', ...blobResult(cur) };
    const res = blobResult(cur);
    if (!res.content && res.content !== '') return { mode: 'content', ...res };
    const r = await git(cwd, ['diff', '--no-ext-diff', '-U100000', ...(bool(p.ignoreWs) ? ['-w'] : []), `${safeRef(p.prevSha)}:${p.prevPath || file}`, `${sha}:${file}`], { allowFail: true });
    if (r.code > 1) return { mode: 'content', ...res };
    if (!r.stdout.trim()) return { mode: 'same', ...res };
    return { mode: 'diff', diff: r.stdout, size: res.size };
  },

  async fileAt(cwd, p) {
    if (!p.path) throw new Error('Missing path');
    if (!p.rev || p.rev === 'WORKTREE') {
      const buf = await fsp.readFile(path.join(cwd, p.path)).catch(() => null);
      return blobResult(buf);
    }
    return blobResult(await showBlob(cwd, safeRef(p.rev), p.path));
  },

  async blame(cwd, p) {
    if (!p.path) throw new Error('Missing path');
    const args = ['blame', '--porcelain', '-M'];
    if (bool(p.ignoreWs)) args.push('-w');
    if (bool(p.detectCopies)) args.push('-C', '-C');
    if (bool(p.ignoreRevs)) args.push('--ignore-revs-file=.git-blame-ignore-revs');
    if (p.rev && p.rev !== 'WORKTREE') args.push(safeRef(p.rev));
    args.push('--', p.path);
    return parseBlame(await gitOut(cwd, args, { timeout: 5 * 60 * 1000 }));
  },

  async tree(cwd, p) {
    const rev = p.rev ? safeRef(p.rev) : 'HEAD';
    const dir = (p.path || '').replace(/^\/+|\/+$/g, '');
    const out = await gitOut(cwd, ['ls-tree', '-z', '-l', `${rev}:${dir}`]);
    return { entries: parseLsTree(out), path: dir, rev };
  },

  async listFiles(cwd, p) {
    if (p.rev === 'WORKTREE') {
      const out = await gitOut(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
      return { files: [...new Set(out.split('\0').filter(Boolean))] };
    }
    const rev = p.rev ? safeRef(p.rev) : 'HEAD';
    if (!(await hasHead(cwd)) && rev === 'HEAD') return { files: [] };
    const revision = await gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${rev}^{object}`]);
    const out = await gitOut(cwd, ['ls-tree', '-r', '-z', '--name-only', revision]);
    return { files: out.split('\0').filter(Boolean), revision };
  },

  async grep(cwd, p) {
    if (!p.pattern) throw new Error('Missing search pattern');
    const args = ['grep', '-n', '-I', '--null', '--full-name', '--column'];
    if (bool(p.ignoreCase)) args.push('-i');
    if (bool(p.regex)) args.push('-E');
    else args.push('-F');
    if (bool(p.word)) args.push('-w');
    args.push('-e', p.pattern);
    if (p.rev && p.rev !== 'WORKTREE') args.push(safeRef(p.rev));
    args.push('--');
    if (p.glob) args.push(p.glob);
    const r = await git(cwd, args, { allowFail: true, maxBuffer: 32 * 1024 * 1024 });
    if (r.code > 1) throw new Error(r.stderr.trim());
    const results = [];
    const prefix = p.rev && p.rev !== 'WORKTREE' ? `${p.rev}:` : '';
    for (const line of r.stdout.split('\n')) {
      if (!line) continue;
      const parts = line.split('\0');
      if (parts.length < 4) continue;
      let file = parts[0];
      if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
      results.push({ path: file, line: +parts[1], column: +parts[2], text: parts.slice(3).join('\0').slice(0, 500) });
      if (results.length >= 3000) break;
    }
    return { results, truncated: results.length >= 3000 };
  },

  // ----- stashes -----------------------------------------------------------

  async stashes(cwd) {
    const r = await git(cwd, ['stash', 'list', `--format=%gd${'%x1f'}%H${'%x1f'}%gs${'%x1f'}%aI${'%x1f'}%P`], { allowFail: true });
    return {
      stashes: r.stdout.split('\n').filter(Boolean).map((l) => {
        const [ref, sha, message, date, parents] = l.split(FS);
        return { ref, sha, message, date, hasUntracked: (parents || '').split(' ').length > 2 };
      }),
    };
  },

  async stashFiles(cwd, p) {
    const ref = safeRef(p.ref, 'stash');
    const [ns, num, untrackedRes] = await Promise.all([
      gitOut(cwd, ['diff', '-z', '--name-status', '-M', `${ref}^1`, ref]),
      gitOut(cwd, ['diff', '-z', '--numstat', '-M', `${ref}^1`, ref]),
      git(cwd, ['ls-tree', '-r', '-z', '--name-only', `${ref}^3`], { allowFail: true }),
    ]);
    const stats = parseNumstatZ(num);
    const files = parseNameStatusZ(ns).map((f) => ({ ...f, ...(stats[f.path] || {}) }));
    if (untrackedRes.code === 0) {
      for (const f of untrackedRes.stdout.split('\0').filter(Boolean)) files.push({ status: '?', path: f, untracked: true });
    }
    return { files };
  },

  async stashFileDiff(cwd, p) {
    const ref = safeRef(p.ref, 'stash');
    if (bool(p.untracked)) {
      const diff = await gitOut(cwd, ['diff-tree', '-p', '--root', '--no-commit-id', ...wsArgs(p), `${ref}^3`, '--', p.path]);
      return { diff: diff ? diff + '\n' : '' };
    }
    const diff = await gitOut(cwd, ['diff', '-M', ...wsArgs(p), `${ref}^1`, ref, '--', ...[p.oldPath, p.path].filter(Boolean)]);
    return { diff: diff ? diff + '\n' : '' };
  },

  async stashSave(cwd, p) {
    const args = ['stash', 'push'];
    if (bool(p.untracked)) args.push('--include-untracked');
    if (bool(p.keepIndex)) args.push('--keep-index');
    if (bool(p.staged)) args.push('--staged');
    if (p.message) args.push('-m', p.message);
    if (Array.isArray(p.paths) && p.paths.length) args.push('--', ...p.paths);
    const r = await git(cwd, args);
    return { output: (r.stdout + r.stderr).trim() };
  },

  async stashApply(cwd, p) {
    const args = ['stash', bool(p.pop) ? 'pop' : 'apply'];
    if (bool(p.index)) args.push('--index');
    args.push(safeRef(p.ref, 'stash'));
    const r = await git(cwd, args, { allowFail: true });
    if (r.code !== 0 && !/conflict/i.test(r.stdout + r.stderr)) throw new Error((r.stderr || r.stdout).trim());
    return { output: (r.stdout + r.stderr).trim(), conflicts: r.code !== 0 };
  },

  async stashDrop(cwd, p) {
    await git(cwd, ['stash', 'drop', safeRef(p.ref, 'stash')]);
    return true;
  },

  async stashClear(cwd) {
    await git(cwd, ['stash', 'clear']);
    return true;
  },

  async stashBranch(cwd, p) {
    await git(cwd, ['stash', 'branch', safeRef(p.name, 'branch name'), safeRef(p.ref, 'stash')]);
    return true;
  },

  // ----- tags --------------------------------------------------------------

  async tags(cwd) {
    const fmt = ['%(refname:short)', '%(objecttype)', '%(objectname)', '%(*objectname)', '%(creatordate:iso-strict)', '%(taggername)', '%(contents:subject)'].join('%1f');
    const out = await gitOut(cwd, ['for-each-ref', '--sort=-creatordate', `--format=${fmt}`, 'refs/tags']);
    return {
      tags: out.split('\n').filter(Boolean).map((l) => {
        const [name, type, sha, peeled, date, tagger, subject] = l.split(FS);
        return { name, annotated: type === 'tag', sha: peeled || sha, tagSha: sha, date, tagger, subject };
      }),
    };
  },

  async createTag(cwd, p) {
    const name = safeRef(p.name, 'tag name');
    const args = ['tag'];
    if (p.message) args.push('-a', name, '-m', p.message);
    else args.push(name);
    if (bool(p.force)) args.push('-f');
    if (p.ref) args.push(safeRef(p.ref));
    await git(cwd, args);
    if (bool(p.push)) {
      const remote = p.remote || (await defaultRemote(cwd));
      if (remote) await git(cwd, ['push', remote, `refs/tags/${name}`], { timeout: NET_TIMEOUT });
    }
    return true;
  },

  async deleteTag(cwd, p) {
    const name = safeRef(p.name, 'tag');
    if (p.local !== false) await git(cwd, ['tag', '-d', name]);
    if (p.remote) await git(cwd, ['push', safeRef(p.remote, 'remote'), '--delete', `refs/tags/${name}`], { timeout: NET_TIMEOUT });
    return true;
  },

  async pushTags(cwd, p) {
    const remote = p.remote ? safeRef(p.remote, 'remote') : await defaultRemote(cwd);
    if (!remote) throw new Error('No remote configured');
    const args = ['push', remote];
    if (p.name) args.push(`refs/tags/${safeRef(p.name, 'tag')}`);
    else args.push('--tags');
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  // ----- remotes -----------------------------------------------------------

  async remotes(cwd) {
    return { remotes: parseRemotes(await gitOut(cwd, ['remote', '-v'])) };
  },

  async addRemote(cwd, p) {
    await git(cwd, ['remote', 'add', safeRef(p.name, 'remote name'), safeRef(p.url, 'url')]);
    if (bool(p.fetch)) await git(cwd, ['fetch', p.name], { timeout: NET_TIMEOUT });
    return true;
  },

  async removeRemote(cwd, p) {
    await git(cwd, ['remote', 'remove', safeRef(p.name, 'remote')]);
    return true;
  },

  async renameRemote(cwd, p) {
    await git(cwd, ['remote', 'rename', safeRef(p.oldName, 'remote'), safeRef(p.newName, 'new name')]);
    return true;
  },

  async setRemoteUrl(cwd, p) {
    const args = ['remote', 'set-url'];
    if (bool(p.push)) args.push('--push');
    args.push(safeRef(p.name, 'remote'), safeRef(p.url, 'url'));
    await git(cwd, args);
    return true;
  },

  async pruneRemote(cwd, p) {
    const r = await git(cwd, ['remote', 'prune', safeRef(p.name, 'remote')], { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  // ----- worktrees ---------------------------------------------------------

  async worktrees(cwd) {
    const list = parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain']));
    await Promise.all(
      list.map(async (w) => {
        w.current = path.resolve(w.path).toLowerCase() === path.resolve(cwd).toLowerCase();
        if (w.bare || w.prunable) return;
        const r = await git(w.path, ['status', '--porcelain', '-z', '--untracked-files=normal'], { allowFail: true });
        w.changes = r.code === 0 ? r.stdout.split('\0').filter(Boolean).length : null;
        if (w.head) {
          const s = await git(cwd, ['log', '-1', '--format=%s%x1f%cI', w.head], { allowFail: true });
          if (s.code === 0) [w.subject, w.date] = s.stdout.trim().split(FS);
        }
      }),
    );
    return { worktrees: list };
  },

  async addWorktree(cwd, p) {
    if (!p.path) throw new Error('Missing worktree path');
    const target = path.resolve(cwd, p.path);
    const args = ['worktree', 'add'];
    if (bool(p.force)) args.push('--force');
    if (p.newBranch) args.push('-b', safeRef(p.newBranch, 'branch name'));
    if (bool(p.detach)) args.push('--detach');
    args.push(target);
    if (p.ref) args.push(safeRef(p.ref));
    const r = await git(cwd, args);
    if (p.newBranch && p.ref && p.stack !== false && (await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${p.ref}`], { allowFail: true })).code === 0) {
      await setParent(cwd, p.newBranch, p.ref);
    }
    return { path: target, output: (r.stdout + r.stderr).trim() };
  },

  async removeWorktree(cwd, p) {
    const args = ['worktree', 'remove'];
    if (bool(p.force)) args.push('--force');
    args.push(p.path);
    await git(cwd, args);
    return true;
  },

  async pruneWorktrees(cwd, p = {}) {
    const r = await git(cwd, ['worktree', 'prune', '-v', ...(bool(p.dryRun) ? ['--dry-run'] : [])]);
    return { output: (r.stdout + r.stderr).trim() };
  },

  async lockWorktree(cwd, p) {
    const args = ['worktree', bool(p.unlock) ? 'unlock' : 'lock'];
    if (!bool(p.unlock) && p.reason) args.push('--reason', p.reason);
    args.push(p.path);
    await git(cwd, args);
    return true;
  },

  async moveWorktree(cwd, p) {
    await git(cwd, ['worktree', 'move', p.path, path.resolve(cwd, p.newPath)]);
    return true;
  },

  // ----- config ------------------------------------------------------------

  async config(cwd) {
    const r = await git(cwd, ['config', '--list', '--show-scope', '--show-origin', '-z'], { allowFail: true });
    const t = r.stdout.split('\0');
    const entries = [];
    // Format with -z: "<scope>\0<origin>\0<key>\n<value>\0"
    for (let i = 0; i + 2 < t.length; i += 3) {
      const scope = t[i];
      const origin = t[i + 1];
      const kv = t[i + 2];
      const nl = kv.indexOf('\n');
      entries.push({ scope, origin, key: nl === -1 ? kv : kv.slice(0, nl), value: nl === -1 ? '' : kv.slice(nl + 1) });
    }
    return { entries };
  },

  async setConfig(cwd, p) {
    const scope = p.scope === 'global' ? '--global' : '--local';
    const key = safeRef(p.key, 'key');
    if (p.unset) await git(cwd, ['config', scope, '--unset-all', key], { allowFail: true });
    else await git(cwd, ['config', scope, key, String(p.value ?? '')]);
    return true;
  },

  // ----- insights ----------------------------------------------------------

  async insights(cwd, p) {
    if (!(await hasHead(cwd))) return { empty: true };
    const ref = p.ref ? safeRef(p.ref) : 'HEAD';
    const [count, shortlog, dates, churn, objects, first] = await Promise.all([
      gitOut(cwd, ['rev-list', '--count', ref]),
      gitOut(cwd, ['shortlog', '-sne', '--no-merges', ref, '--']),
      gitOut(cwd, ['log', '--format=%aI', '--max-count=20000', ref, '--']),
      gitOut(cwd, ['log', '--format=', '--name-only', '--no-merges', '--max-count=3000', ref, '--']),
      gitOut(cwd, ['count-objects', '-vH']),
      gitOut(cwd, ['log', '--reverse', '--format=%aI', '--max-parents=0', ref, '--']),
    ]);
    const contributors = shortlog.split('\n').filter(Boolean).map((l) => {
      const m = l.trim().match(/^(\d+)\s+(.*?)\s*(?:<(.*)>)?$/);
      return m ? { commits: +m[1], name: m[2], email: m[3] || '' } : null;
    }).filter(Boolean);
    const byMonth = {};
    const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const d of dates.split('\n').filter(Boolean)) {
      byMonth[d.slice(0, 7)] = (byMonth[d.slice(0, 7)] || 0) + 1;
      // Use the author's local time encoded in the ISO string.
      const m = d.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})/);
      if (m) {
        const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
        heat[day][+m[4]]++;
      }
    }
    const churnMap = {};
    for (const f of churn.split('\n').filter(Boolean)) churnMap[f] = (churnMap[f] || 0) + 1;
    const hotspots = Object.entries(churnMap).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([file, changes]) => ({ path: file, changes }));
    const obj = {};
    for (const l of objects.split('\n')) {
      const i = l.indexOf(':');
      if (i > 0) obj[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    return {
      commitCount: +count,
      firstCommit: first.split('\n')[0] || null,
      contributors,
      byMonth,
      heat,
      hotspots,
      objects: obj,
    };
  },

  async gc(cwd, p) {
    const r = await git(cwd, ['gc', ...(bool(p.aggressive) ? ['--aggressive'] : []), '--prune=now'], { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  // ----- misc --------------------------------------------------------------

  async run(cwd, p) {
    let args = tokenize(String(p.command || '').trim());
    if (args[0] === 'git') args = args.slice(1);
    if (!args.length) throw new Error('Empty command');
    const r = await git(cwd, args, { allowFail: true, timeout: NET_TIMEOUT, quiet: false });
    return { code: r.code, stdout: r.stdout, stderr: r.stderr };
  },

  async activity() {
    return { entries: getActivity() };
  },

  async clearActivity() {
    clearActivity();
    return true;
  },

  async reveal(cwd, p) {
    const target = await ensureInsideRepo(cwd, p.path || '.');
    if (p.parent) await openWithOS(path.dirname(target));
    else await openWithOS(target);
    return true;
  },

  async refs(cwd) {
    const out = await gitOut(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    const refs = [];
    for (const r of out.split('\n').filter(Boolean)) {
      if (r.endsWith('/HEAD')) continue;
      if (r.startsWith('refs/heads/')) refs.push({ type: 'branch', name: r.slice(11) });
      else if (r.startsWith('refs/remotes/')) refs.push({ type: 'remote', name: r.slice(13) });
      else if (r.startsWith('refs/tags/')) refs.push({ type: 'tag', name: r.slice(10) });
    }
    return { refs };
  },
};

