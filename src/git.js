import { spawn } from 'node:child_process';

export class GitError extends Error {
  constructor(args, code, stderr, stdout) {
    const msg = (stderr || '').trim() || (stdout || '').trim() || `git exited with code ${code}`;
    super(msg);
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

// Ring buffer of recently executed commands, surfaced in the "Activity" view.
const activity = [];
let activityId = 0;
const MAX_ACTIVITY = 300;

export function getActivity() {
  return activity.slice().reverse();
}

export function clearActivity() {
  activity.length = 0;
}

function record(entry) {
  activity.push({ id: ++activityId, ...entry });
  if (activity.length > MAX_ACTIVITY) activity.shift();
}

// Commands that only read state should not be noisy in the activity log.
const QUIET = new Set([
  'status', 'for-each-ref', 'rev-parse', 'log', 'show', 'diff', 'ls-tree', 'blame',
  'reflog', 'grep', 'cat-file', 'rev-list', 'merge-base', 'symbolic-ref', 'ls-files',
  'diff-tree', 'shortlog', 'count-objects',
]);

function isQuiet(args) {
  const [cmd, sub] = args.filter((x) => !x.startsWith('-'));
  if (QUIET.has(cmd)) return true;
  if (cmd === 'config') return args.some((x) => /^--(get|get-all|get-regexp|list)$/.test(x));
  if (cmd === 'remote') return !sub || sub === 'get-url';
  if (cmd === 'worktree') return sub === 'list';
  if (cmd === 'stash') return sub === 'list' || sub === 'show';
  return false;
}

const BASE_ARGS = ['-c', 'core.quotepath=false', '-c', 'color.ui=never', '-c', 'core.pager=cat'];

/**
 * Run git and resolve with { code, stdout, stderr }.
 * Rejects with GitError on non-zero exit unless opts.allowFail is set.
 *
 * opts: { input, env, allowFail, timeout, buffer, quiet }
 */
export function git(cwd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0', // never hang waiting for credentials on a tty
      GIT_EDITOR: 'true', // never open an interactive editor
      GIT_PAGER: 'cat',
      // Read-only commands (status, diff) must not rewrite .git/index: that would wake the file
      // watcher and cause refresh loops, and it races with git commands run by the user.
      GIT_OPTIONAL_LOCKS: '0',
      ...(opts.env || {}),
    };
    let child;
    try {
      child = spawn('git', [...BASE_ARGS, ...args], { cwd, env, windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    const out = [];
    const errChunks = [];
    let outLen = 0;
    const maxOut = opts.maxBuffer || 64 * 1024 * 1024;
    let truncated = false;

    child.stdout.on('data', (d) => {
      if (outLen + d.length > maxOut) {
        truncated = true;
        child.kill();
        return;
      }
      outLen += d.length;
      out.push(d);
    });
    child.stderr.on('data', (d) => errChunks.push(d));

    const timer = setTimeout(() => {
      errChunks.push(Buffer.from(`\n[gitstuff] command timed out after ${opts.timeout || 120000}ms`));
      child.kill();
    }, opts.timeout || 120000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' ? new Error('git executable not found on PATH') : err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(out);
      const stdout = opts.buffer ? stdoutBuf : stdoutBuf.toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const quiet = opts.quiet ?? isQuiet(args);
      if (!quiet || code !== 0) {
        record({
          time: new Date().toISOString(),
          cwd,
          args,
          code,
          ms: Date.now() - start,
          stderr: stderr.slice(0, 4000),
          stdout: opts.buffer ? '' : String(stdout).slice(0, 4000),
        });
      }
      if (truncated) {
        reject(new GitError(args, code, 'Output too large', ''));
        return;
      }
      const result = { code, stdout, stderr };
      if (code !== 0 && !opts.allowFail) reject(new GitError(args, code, stderr, opts.buffer ? '' : stdout));
      else resolve(result);
    });

    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** Convenience: run git and return trimmed stdout. */
export async function gitOut(cwd, args, opts) {
  const r = await git(cwd, args, opts);
  return typeof r.stdout === 'string' ? r.stdout.replace(/\s+$/, '') : r.stdout;
}

/** Reject anything that could be parsed by git as an option. */
export function safeRef(value, what = 'ref') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${what}`);
  const v = value.trim();
  if (v.startsWith('-')) throw new Error(`Invalid ${what}: ${v}`);
  if (/[\0\n\r]/.test(v)) throw new Error(`Invalid ${what}`);
  return v;
}

/** Split a shell-ish command line into args (supports quotes and backslash escapes). */
export function tokenize(line) {
  const args = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && (line[i + 1] === '"' || line[i + 1] === '\\')) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) args.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('Unterminated quote');
  if (has || cur) args.push(cur);
  return args;
}
