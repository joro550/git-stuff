import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_REPORT = 16 * 1024 * 1024;
const MAX_SOURCE = 3 * 1024 * 1024;

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function localFile(root, name, label) {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw new Error(`Missing or invalid ${label}`);
  const file = path.resolve(root, name);
  if (!inside(root, file)) throw new Error(`${label} must be inside the repository`);
  const actual = await fs.realpath(file);
  if (!inside(root, actual)) throw new Error(`${label} resolves outside the repository`);
  return actual;
}

export function parseLcov(text, root, source) {
  const counts = new Map();
  let current = null;
  let open = false;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('SF:')) {
      if (open) throw new Error('Invalid LCOV: missing end_of_record');
      const name = raw.slice(3);
      if (!name) throw new Error('Invalid LCOV: empty source path');
      current = path.resolve(root, name);
      open = true;
    } else if (raw.startsWith('DA:')) {
      if (!open) throw new Error('Invalid LCOV: line data without a source');
      const match = /^DA:(\d+),(\d+)(?:,.*)?$/.exec(raw);
      if (!match || +match[1] < 1 || !Number.isSafeInteger(+match[1]) || !Number.isSafeInteger(+match[2])) throw new Error('Invalid LCOV line data');
      if (current === source) {
        const total = (counts.get(+match[1]) || 0) + +match[2];
        if (!Number.isSafeInteger(total)) throw new Error('Invalid LCOV: line count exceeds the supported range');
        counts.set(+match[1], total);
      }
    } else if (raw === 'end_of_record') {
      if (!open) throw new Error('Invalid LCOV: unexpected end_of_record');
      open = false;
      current = null;
    }
  }
  if (open) throw new Error('Invalid LCOV: missing end_of_record');
  return Object.fromEntries(counts);
}

export async function fileCoverage(cwd, p) {
  const root = await fs.realpath(cwd);
  const report = await localFile(root, p.report || 'coverage/lcov.info', 'Coverage report');
  const source = await localFile(root, p.path, 'Source file');
  const [reportStat, sourceStat] = await Promise.all([fs.stat(report), fs.stat(source)]);
  if (!reportStat.isFile() || reportStat.size > MAX_REPORT) throw new Error('Coverage report must be a file no larger than 16 MiB');
  if (!sourceStat.isFile() || sourceStat.size > MAX_SOURCE) throw new Error('Source must be a file no larger than 3 MiB');
  if (typeof p.content !== 'string') throw new Error('Displayed source content is required');
  const [reportText, actual] = await Promise.all([fs.readFile(report, 'utf8'), fs.readFile(source, 'utf8')]);
  if (actual !== p.content) throw new Error('The local source differs from the displayed revision; coverage cannot be matched');
  const lines = parseLcov(reportText, root, path.resolve(root, p.path));
  if (!Object.keys(lines).length) throw new Error('No line coverage for this file was found in the report');
  return { lines };
}
