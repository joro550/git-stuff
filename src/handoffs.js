import fs from 'node:fs/promises';
import path from 'node:path';

const DIR = '.gitstuff';
const FILE = 'knowledge-handoffs.json';

export function validDueDate(value) {
  if (value == null || value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function location(cwd, create) {
  const dir = path.join(cwd, DIR);
  try {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${DIR} must be a regular directory`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (create) await fs.mkdir(dir);
  }
  const file = path.join(dir, FILE);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${DIR}/${FILE} must be a regular file`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return file;
}

function validate(items) {
  if (!Array.isArray(items) || items.length > 1000) throw new Error('Invalid handover plan');
  const ids = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || !['id', 'area', 'from', 'to', 'notes', 'status'].every((key) => typeof item[key] === 'string' && item[key].length <= 4000)
      || !item.id || !item.area || !['planned', 'in-progress', 'done'].includes(item.status) || !validDueDate(item.dueDate) || ids.has(item.id)) throw new Error('Invalid handover plan entry');
    ids.add(item.id);
  }
}

async function read(cwd) {
  const file = await location(cwd, false);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { items: [], revision: null };
    throw err;
  }
  const data = JSON.parse(raw);
  if (data.version !== 1) throw new Error('Unsupported handover plan version');
  validate(data.items);
  return { items: data.items, revision: raw };
}

export const handoffMethods = {
  async knowledgeHandoffs(cwd) {
    return read(cwd);
  },
  async saveKnowledgeHandoffs(cwd, p) {
    validate(p.items);
    if (p.revision !== null && typeof p.revision !== 'string') throw new Error('Missing handover plan revision');
    const current = await read(cwd);
    if (current.revision !== p.revision) throw new Error('Handover plan changed on disk; reload before saving');
    const file = await location(cwd, true);
    const revision = JSON.stringify({ version: 1, items: p.items }, null, 2) + '\n';
    await fs.writeFile(file, revision, 'utf8');
    return { items: p.items, revision };
  },
};
