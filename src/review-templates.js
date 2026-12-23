import fs from 'node:fs/promises';
import path from 'node:path';

async function fileFor(cwd, create) {
  const dir = path.join(cwd, '.gitstuff');
  try {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('.gitstuff must be a regular directory');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (create) await fs.mkdir(dir);
  }
  const file = path.join(dir, 'review-templates.json');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Review templates must be a regular file');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return file;
}

function validate(items) {
  if (!Array.isArray(items) || items.length > 100) throw new Error('Invalid review templates');
  const names = new Set();
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200
      || typeof item.body !== 'string' || !item.body.trim() || item.body.length > 20000
      || names.has(item.name.toLowerCase())) throw new Error('Invalid or duplicate review template');
    names.add(item.name.toLowerCase());
  }
}

async function read(cwd) {
  const file = await fileFor(cwd, false);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { items: [], revision: null };
    throw err;
  }
  const data = JSON.parse(raw);
  if (data.version !== 1) throw new Error('Unsupported review templates version');
  validate(data.items);
  return { items: data.items, revision: raw };
}

export const reviewTemplateMethods = {
  async reviewTemplates(cwd) {
    return read(cwd);
  },
  async saveReviewTemplates(cwd, p) {
    validate(p.items);
    if (p.revision !== null && typeof p.revision !== 'string') throw new Error('Missing review templates revision');
    const current = await read(cwd);
    if (current.revision !== p.revision) throw new Error('Review templates changed on disk; reload before saving');
    const file = await fileFor(cwd, true);
    const revision = JSON.stringify({ version: 1, items: p.items }, null, 2) + '\n';
    await fs.writeFile(file, revision, 'utf8');
    return { items: p.items, revision };
  },
};
