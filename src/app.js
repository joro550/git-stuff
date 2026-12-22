import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, gitOut, safeRef } from './git.js';

const STATE_FILE = path.join(os.homedir(), '.gitstuff.json');

async function loadState() {
  try {
    return JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
  } catch {
    return { recent: [], settings: {} };
  }
}

async function saveState(state) {
  await fsp.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

const knownRepos = new Map();

/** Resolve any path inside a repository to its top-level directory. */
export async function resolveRepo(dir) {
  if (!dir || typeof dir !== 'string') throw new Error('No repository selected');
  const key = path.resolve(dir);
  if (knownRepos.has(key)) return knownRepos.get(key);
  if (!fs.existsSync(key)) throw new Error(`Folder does not exist: ${key}`);
  const r = await git(key, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (r.code !== 0) {
    const bare = await git(key, ['rev-parse', '--is-bare-repository'], { allowFail: true });
    if (bare.code === 0 && bare.stdout.trim() === 'true') throw new Error('Bare repositories are not supported (no working tree)');
    throw new Error(`Not a git repository: ${key}`);
  }
  const top = path.resolve(r.stdout.trim());
  knownRepos.set(key, top);
  knownRepos.set(top, top);
  return top;
}

async function addRecent(top) {
  const state = await loadState();
  state.recent = [{ path: top, name: path.basename(top), openedAt: new Date().toISOString() }, ...(state.recent || []).filter((r) => path.resolve(r.path) !== top)].slice(0, 20);
  await saveState(state);
}

function windowsDrives() {
  const drives = [];
  for (let c = 65; c <= 90; c++) {
    const d = `${String.fromCharCode(c)}:\\`;
    try {
      fs.accessSync(d);
      drives.push(d);
    } catch {
      /* not mounted */
    }
  }
  return drives;
}

export const appMethods = {
  async openRepo(p) {
    const top = await resolveRepo(p.path);
    await addRecent(top);
    return { path: top, name: path.basename(top) };
  },

  async recentRepos() {
    const state = await loadState();
    return {
      recent: (state.recent || []).map((r) => ({ ...r, exists: fs.existsSync(r.path) })),
    };
  },

  async removeRecent(p) {
    const state = await loadState();
    state.recent = (state.recent || []).filter((r) => path.resolve(r.path) !== path.resolve(p.path));
    await saveState(state);
    return true;
  },

  async listDir(p) {
    const dir = path.resolve(p.path || os.homedir());
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const dirs = [];
    for (const e of entries) {
      if (!e.isDirectory() || (e.name.startsWith('.') && !p.showHidden)) continue;
      const full = path.join(dir, e.name);
      dirs.push({ name: e.name, path: full, isRepo: fs.existsSync(path.join(full, '.git')) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    const parent = path.dirname(dir);
    return {
      path: dir,
      parent: parent !== dir ? parent : null,
      isRepo: fs.existsSync(path.join(dir, '.git')),
      home: os.homedir(),
      drives: process.platform === 'win32' ? windowsDrives() : [],
      sep: path.sep,
      dirs,
    };
  },

  async initRepo(p) {
    const dir = path.resolve(p.path);
    await fsp.mkdir(dir, { recursive: true });
    const args = ['init'];
    if (p.branch) args.push('-b', safeRef(p.branch, 'branch'));
    await git(dir, args);
    return appMethods.openRepo({ path: dir });
  },

  async cloneRepo(p) {
    const url = safeRef(p.url, 'url');
    const parent = path.resolve(p.parent || os.homedir());
    await fsp.mkdir(parent, { recursive: true });
    const name = p.name || path.basename(url).replace(/\.git$/, '');
    const args = ['clone', '--progress'];
    if (p.branch) args.push('-b', safeRef(p.branch, 'branch'));
    if (p.depth) args.push('--depth', String(+p.depth));
    args.push(url, name);
    await git(parent, args, { timeout: 60 * 60 * 1000 });
    return appMethods.openRepo({ path: path.join(parent, name) });
  },

  async gitVersion() {
    return gitOut(process.cwd(), ['--version']);
  },
};
