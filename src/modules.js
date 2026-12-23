// Submodules and Git LFS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';

const NET_TIMEOUT = 15 * 60 * 1000;

// ----- LFS pointers -------------------------------------------------------------------------

const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;

/** If `buf` is a Git LFS pointer file, return { oid, size }. */
export function lfsPointer(buf) {
  if (!buf || buf.length > 1024) return null;
  const text = buf.toString('utf8');
  if (!POINTER.test(text)) return null;
  const oid = text.match(/^oid sha256:([0-9a-f]{64})$/m)?.[1];
  const size = text.match(/^size (\d+)$/m)?.[1];
  return oid ? { oid, size: size ? +size : null } : null;
}

let lfsAvailable = null;
export async function hasLfs(cwd) {
  if (lfsAvailable === null) lfsAvailable = (await git(cwd, ['lfs', 'version'], { allowFail: true })).code === 0;
  return lfsAvailable;
}

/** Turn a pointer into the real file content (downloads the object if needed). Null on failure. */
export async function lfsSmudge(cwd, file, pointer) {
  if (!(await hasLfs(cwd))) return null;
  const r = await git(cwd, ['lfs', 'smudge', '--', file], { input: pointer, buffer: true, allowFail: true, timeout: NET_TIMEOUT });
  return r.code === 0 ? r.stdout : null;
}

// ----- submodules ---------------------------------------------------------------------------------

async function gitmodules(cwd) {
  const r = await git(cwd, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\.'], { allowFail: true });
  const byName = {};
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const m = line.match(/^submodule\.(.+)\.(path|url|branch) (.*)$/);
    if (m) (byName[m[1]] ||= { name: m[1] })[m[2]] = m[3];
  }
  return Object.values(byName);
}

const STATE = { ' ': 'ok', '-': 'uninitialized', '+': 'moved', U: 'conflict' };

export const moduleMethods = {
  async submodules(cwd) {
    const [defs, statusRes] = await Promise.all([
      gitmodules(cwd),
      git(cwd, ['submodule', 'status', '--recursive'], { allowFail: true }),
    ]);
    const byPath = Object.fromEntries(defs.map((d) => [d.path, d]));
    const list = [];
    for (const line of statusRes.stdout.split('\n').filter(Boolean)) {
      const m = line.match(/^([ +\-U])([0-9a-f]+) (.+?)(?: \((.*)\))?$/);
      if (!m) continue;
      const [, flag, sha, p, describe] = m;
      const def = byPath[p] || {};
      const s = { path: p, name: def.name || p, url: def.url || null, branch: def.branch || null, state: STATE[flag], checkedOut: sha, describe: describe || null, nested: !byPath[p] };
      const abs = path.join(cwd, p);
      // The commit the parent repository records for this submodule.
      const ls = await git(cwd, ['ls-files', '-s', '--', p], { allowFail: true });
      s.recorded = ls.stdout.match(/^160000 ([0-9a-f]+)/)?.[1] || null;
      if (s.state !== 'uninitialized') {
        const [st, head, ahead] = await Promise.all([
          git(abs, ['status', '--porcelain'], { allowFail: true }),
          git(abs, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }),
          s.recorded && s.recorded !== sha ? git(abs, ['rev-list', '--left-right', '--count', `${s.recorded}...HEAD`], { allowFail: true }) : null,
        ]);
        s.dirty = st.code === 0 ? st.stdout.split('\n').filter(Boolean).length : null;
        s.localBranch = head.code === 0 ? head.stdout.trim() : null;
        if (ahead?.code === 0) [s.behindRecorded, s.aheadOfRecorded] = ahead.stdout.trim().split(/\s+/).map(Number);
      }
      s.abs = abs;
      list.push(s);
    }
    // Declared in .gitmodules but not (yet) in the index.
    for (const d of defs) if (!list.some((s) => s.path === d.path)) list.push({ ...d, state: 'not added', abs: path.join(cwd, d.path) });
    return { submodules: list };
  },

  async submoduleUpdate(cwd, p) {
    const args = ['submodule', 'update'];
    if (p.init !== false) args.push('--init');
    if (p.recursive !== false) args.push('--recursive');
    if (p.remote) args.push('--remote');
    args.push('--', ...[].concat(p.paths || []));
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async submoduleSync(cwd, p) {
    const r = await git(cwd, ['submodule', 'sync', '--recursive', '--', ...[].concat(p.paths || [])]);
    return { output: (r.stdout + r.stderr).trim() };
  },

  async submoduleAdd(cwd, p) {
    const url = safeRef(p.url, 'url');
    const args = ['submodule', 'add'];
    if (p.branch) args.push('-b', safeRef(p.branch, 'branch'));
    args.push('--', url);
    if (p.path) args.push(p.path);
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async submoduleRemove(cwd, p) {
    if (!p.path) throw new Error('Missing path');
    const { submodules } = await moduleMethods.submodules(cwd);
    const s = submodules.find((x) => x.path === p.path);
    if (!s || s.nested || !s.name) throw new Error('Select a top-level submodule to remove');
    const common = path.resolve(cwd, (await gitOut(cwd, ['rev-parse', '--git-common-dir'])).trim());
    const modulesDir = path.resolve(common, 'modules');
    const stored = path.resolve(modulesDir, s.name);
    const relative = path.relative(modulesDir, stored);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Invalid submodule storage location');
    }
    await git(cwd, ['submodule', 'deinit', '-f', '--', p.path], { allowFail: true });
    await git(cwd, ['rm', '-q', '-f', '--', p.path]);
    // Remove its stored repository too, so the same path/name can be added again later.
    await fs.rm(stored, { recursive: true, force: true });
    return true;
  },

  /** Check out another commit in a submodule and (optionally) record it in the parent repository. */
  async submoduleCheckout(cwd, p) {
    if (!p.path) throw new Error('Missing path');
    const abs = path.join(cwd, p.path);
    if (p.fetch) await git(abs, ['fetch', '--quiet'], { timeout: NET_TIMEOUT });
    await git(abs, ['checkout', '-q', safeRef(p.ref, 'commit')]);
    if (p.stage !== false) await git(cwd, ['add', '--', p.path]);
    return true;
  },

  // ----- LFS ---------------------------------------------------------------------------------

  async lfsInfo(cwd) {
    if (!(await hasLfs(cwd))) return { installed: false };
    const [track, files, filter] = await Promise.all([
      git(cwd, ['lfs', 'track'], { allowFail: true }),
      git(cwd, ['lfs', 'ls-files', '--long', '--size'], { allowFail: true }),
      git(cwd, ['config', '--get', 'filter.lfs.process'], { allowFail: true }),
    ]);
    const patterns = [];
    let section = 'tracked';
    for (const line of track.stdout.split('\n')) {
      if (/^Listing excluded/.test(line)) section = 'excluded';
      const m = line.match(/^\s+(.+?) \((.+)\)$/);
      if (m) patterns.push({ pattern: m[1], source: m[2], excluded: section === 'excluded' });
    }
    const list = [];
    for (const line of files.stdout.split('\n').filter(Boolean)) {
      const m = line.match(/^([0-9a-f]{64}) ([*-]) (.+?)(?: \(([^)]+)\))?$/);
      if (m) list.push({ oid: m[1], downloaded: m[2] === '*', path: m[3], size: m[4] || null });
    }
    const version = (await gitOut(cwd, ['lfs', 'version'])).trim();
    return { installed: true, version, configured: filter.code === 0, patterns, files: list };
  },

  async lfsInstall(cwd) {
    const r = await git(cwd, ['lfs', 'install', '--local']);
    return { output: (r.stdout + r.stderr).trim() };
  },

  async lfsPull(cwd, p) {
    const args = ['lfs', 'pull'];
    const paths = [].concat(p.paths || []);
    if (paths.length) args.push(`--include=${paths.map((x) => x.replace(/,/g, '\\,')).join(',')}`);
    const r = await git(cwd, args, { timeout: NET_TIMEOUT });
    return { output: (r.stdout + r.stderr).trim() };
  },

  async lfsTrack(cwd, p) {
    const pattern = String(p.pattern || '').trim();
    if (!pattern || pattern.startsWith('-')) throw new Error('Enter a pattern like *.psd');
    const r = await git(cwd, ['lfs', p.untrack ? 'untrack' : 'track', '--', pattern]);
    return { output: (r.stdout + r.stderr).trim() };
  },
};
