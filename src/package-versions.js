import path from 'node:path';
import semver from 'semver';
import { revisionReader, repositoryPath } from './revision-reader.js';

const MAX_MANIFEST = 2 * 1024 * 1024;
const MAX_LOCK = 32 * 1024 * 1024;
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function parseJson(buffer, file) {
  try { return JSON.parse(buffer.toString('utf8')); }
  catch (err) { throw new Error(`${file} is not valid JSON: ${err.message}`); }
}

function rangeFor(spec) {
  if (typeof spec !== 'string') return null;
  if (spec.startsWith('npm:')) {
    const alias = spec.slice(4);
    const index = alias.lastIndexOf('@');
    const range = index > 0 ? alias.slice(index + 1) : null;
    return range && semver.validRange(range) ? range : null;
  }
  return semver.validRange(spec) ? spec : null;
}

function resolvedPackage(lock, workspace, name) {
  if (!lock.packages) return workspace ? null : lock.dependencies?.[name] || null;
  let dir = workspace;
  while (true) {
    const key = `${dir ? `${dir}/` : ''}node_modules/${name}`;
    const found = lock.packages[key];
    if (found) {
      if (found.link && typeof found.resolved === 'string') {
        const linked = path.posix.normalize(found.resolved);
        if (linked !== '..' && !linked.startsWith('../') && !path.posix.isAbsolute(linked)) {
          return { ...lock.packages[linked], link: true };
        }
      }
      return found;
    }
    if (!dir) break;
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
  return null;
}

export async function packageVersions(cwd, p) {
  const file = repositoryPath(p.path);
  if (path.posix.basename(file) !== 'package.json') throw new Error('Select a package.json file');
  const reader = await revisionReader(cwd, p.rev);
  const data = await reader.read(file, MAX_MANIFEST);
  if (!data) throw new Error('The package.json is unavailable at this revision');
  if (typeof p.content !== 'string' || data.toString('utf8') !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const manifest = parseJson(data, file);
  let dir = path.posix.dirname(file);
  if (dir === '.') dir = '';
  let lockDir = dir;
  let lockPath;
  let lockData;
  while (true) {
    lockPath = `${lockDir ? `${lockDir}/` : ''}package-lock.json`;
    lockData = await reader.read(lockPath, MAX_LOCK);
    if (lockData || !lockDir) break;
    lockDir = lockDir.includes('/') ? lockDir.slice(0, lockDir.lastIndexOf('/')) : '';
  }
  if (!lockData) throw new Error('No package-lock.json was found in the package directory or its ancestors');
  const lock = parseJson(lockData, lockPath);
  if (![1, 2, 3].includes(lock.lockfileVersion)) throw new Error(`Unsupported npm lockfile version: ${lock.lockfileVersion ?? 'missing'}`);
  if (lock.lockfileVersion >= 2 && (!lock.packages || typeof lock.packages !== 'object')) throw new Error('npm lockfile is missing its packages table');
  const workspace = path.posix.relative(lockDir || '.', dir || '.');
  const notices = [];
  if (lock.lockfileVersion === 1 && workspace) notices.push('npm v1 lockfiles do not provide workspace package mappings.');
  const recorded = lock.packages?.[workspace];
  if (lock.lockfileVersion >= 2 && !recorded) notices.push('This package is not recorded as a workspace in the lockfile.');
  const dependencies = [];
  for (const section of SECTIONS) {
    const declared = manifest[section];
    if (declared == null) continue;
    if (typeof declared !== 'object' || Array.isArray(declared)) throw new Error(`Invalid ${section} in ${file}`);
    for (const [name, spec] of Object.entries(declared)) {
      if (typeof spec !== 'string') throw new Error(`Invalid version for ${name} in ${section}`);
      const pkg = resolvedPackage(lock, workspace, name);
      const version = typeof pkg?.version === 'string' ? pkg.version : null;
      const range = rangeFor(spec);
      const status = !pkg ? (lock.lockfileVersion === 1 && workspace ? 'unknown' : 'missing') : version && range && semver.valid(version)
        ? (semver.satisfies(version, range) ? 'satisfied' : 'mismatch') : 'unknown';
      dependencies.push({
        name, section, declared: spec, version, status, link: !!pkg?.link,
        recorded: typeof recorded?.[section]?.[name] === 'string' ? recorded[section][name] : null,
      });
    }
  }
  dependencies.sort((a, b) => a.name.localeCompare(b.name) || a.section.localeCompare(b.section));
  return { revision: reader.revision, manifest: file, lock: lockPath, lockfileVersion: lock.lockfileVersion, dependencies, notices };
}
