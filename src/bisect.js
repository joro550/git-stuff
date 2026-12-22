// Guided `git bisect`: find the commit that introduced a bug by marking commits good or bad,
// or automatically by running a test command at each step.
import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut, safeRef, tokenize } from './git.js';

const RUN_TIMEOUT = 60 * 60 * 1000;
const FIRST_BAD_LOG = /^# first '?bad'? commit: \[([0-9a-f]+)\]/m;

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function bisectRefs(cwd) {
  const out = await gitOut(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/bisect']);
  const res = { bad: null, good: [], skip: [] };
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ');
    if (ref === 'refs/bisect/bad') res.bad = sha;
    else if (ref.startsWith('refs/bisect/good-')) res.good.push(sha);
    else if (ref.startsWith('refs/bisect/skip-')) res.skip.push(sha);
  }
  return res;
}

async function commitInfo(cwd, sha) {
  if (!sha) return null;
  const r = await git(cwd, ['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI', sha, '--'], { allowFail: true });
  if (r.code !== 0) return null;
  const [full, short, subject, author, date] = r.stdout.trim().split('\x1f');
  return { sha: full, short, subject, author, date };
}

export const bisectMethods = {
  async bisectStatus(cwd) {
    const gitDir = (await gitOut(cwd, ['rev-parse', '--absolute-git-dir'])).trim();
    const active = await exists(path.join(gitDir, 'BISECT_START'));
    if (!active) return { active: false };
    const refs = await bisectRefs(cwd);
    const log = (await git(cwd, ['bisect', 'log'], { allowFail: true })).stdout;
    // git < 2.51 writes "# first bad commit: [sha]"; newer versions quote the term: "# first 'bad' commit".
    const firstBadSha = log.match(FIRST_BAD_LOG)?.[1] || null;
    const headSha = (await git(cwd, ['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true })).stdout.trim() || null;
    let remaining = null;
    let steps = null;
    let candidates = null;
    if (refs.bad && refs.good.length && !firstBadSha) {
      const vars = (await git(cwd, ['rev-list', '--bisect-vars', refs.bad, '--not', ...refs.good], { allowFail: true })).stdout;
      const get = (k) => (vars.match(new RegExp(`${k}=(\\d+)`)) ? +vars.match(new RegExp(`${k}=(\\d+)`))[1] : null);
      remaining = get('bisect_nr');
      steps = get('bisect_steps');
      candidates = get('bisect_all');
    }
    const startedOn = (await fs.readFile(path.join(gitDir, 'BISECT_START'), 'utf8').catch(() => '')).trim();
    return {
      active: true,
      startedOn,
      bad: await commitInfo(cwd, refs.bad),
      good: await Promise.all(refs.good.map((s) => commitInfo(cwd, s))),
      skipped: refs.skip.length,
      current: await commitInfo(cwd, headSha),
      remaining,
      steps,
      candidates,
      firstBad: await commitInfo(cwd, firstBadSha),
      log,
    };
  },

  /** p: { bad, good: string | string[] } */
  async bisectStart(cwd, p) {
    const bad = safeRef(p.bad || 'HEAD', 'bad commit');
    const good = [].concat(p.good || []).filter(Boolean).map((g) => safeRef(g, 'good commit'));
    if (!good.length) throw new Error('Pick at least one good commit (where the bug did not happen yet)');
    const dirty = (await gitOut(cwd, ['status', '--porcelain', '--untracked-files=no'])).trim();
    if (dirty) throw new Error('Commit or stash your changes first: bisect checks out older commits.');
    for (const g of good) {
      if ((await git(cwd, ['merge-base', '--is-ancestor', g, bad], { allowFail: true })).code !== 0) {
        throw new Error(`${g} is not an ancestor of ${bad}; the good commit must come before the bad one.`);
      }
    }
    const r = await git(cwd, ['bisect', 'start', bad, ...good, '--']);
    return { output: (r.stdout + r.stderr).trim() };
  },

  /** p: { verdict: 'good' | 'bad' | 'skip', rev? } */
  async bisectMark(cwd, p) {
    if (!['good', 'bad', 'skip'].includes(p.verdict)) throw new Error('verdict must be good, bad or skip');
    const r = await git(cwd, ['bisect', p.verdict, ...(p.rev ? [safeRef(p.rev)] : [])]);
    return { output: (r.stdout + r.stderr).trim() };
  },

  /** Run a command at each step: exit 0 = good, 125 = skip, anything else = bad. */
  async bisectRun(cwd, p) {
    const args = tokenize(String(p.command || '').trim());
    if (!args.length) throw new Error('Enter a command to run, e.g. npm test');
    const r = await git(cwd, ['bisect', 'run', ...args], { allowFail: true, timeout: RUN_TIMEOUT, quiet: false });
    return { output: (r.stdout + r.stderr).trim(), code: r.code };
  },

  async bisectReset(cwd) {
    const r = await git(cwd, ['bisect', 'reset']);
    return { output: (r.stdout + r.stderr).trim() };
  },
};
