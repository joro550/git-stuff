import { Worker } from 'node:worker_threads';
import { getFormatByFile } from '@jscpd/tokenizer';
import { projectFiles } from './project-explorer.js';

const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const MAX_FILES = 100;
const MAX_BYTES = 2 * 1024 * 1024;
let running = 0;

function detect(entries) {
  if (running >= 2) throw new Error('Two duplicate scans are already running; try again when one finishes');
  const worker = new Worker(new URL('./duplicate-code-worker.js', import.meta.url), {
    workerData: { entries }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  running++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch((err) => console.error('Could not stop duplicate scan:', err));
      reject(new Error('Duplicate scan exceeded its 30-second limit'));
    }, 30000);
    worker.on('message', (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error));
      else resolve(message.result);
    });
    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Duplicate scan failed: ${err.message}`));
    });
    worker.on('exit', (code) => {
      running--;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Duplicate scan stopped unexpectedly (exit ${code})`));
    });
  });
}

export async function duplicateCode(cwd, p) {
  if (typeof p.path !== 'string' || !CODE.test(p.path)) throw new Error('Select a JavaScript or TypeScript file');
  const project = await projectFiles(cwd, p.rev, p.path, CODE);
  if (typeof p.content !== 'string' || project.contents.get(p.path) !== p.content) {
    throw new Error('The selected file changed; reopen it before analyzing');
  }
  const entries = [];
  let bytes = 0;
  let omitted = 0;
  for (const [file, text] of project.contents) {
    const size = Buffer.byteLength(text);
    if (entries.length >= MAX_FILES || bytes + size > MAX_BYTES) {
      omitted++;
      continue;
    }
    const format = getFormatByFile(file.toLowerCase());
    if (!format) throw new Error(`No jscpd language format is available for ${file}`);
    entries.push({ path: file, text, format });
    bytes += size;
  }
  const { matches, truncated, rejected } = await detect(entries);
  const notices = [...project.notices];
  if (omitted) notices.push(`${omitted} scanned-project file(s) exceeded the duplicate scan's 100-file or 2 MiB limit.`);
  if (rejected) notices.push(`${rejected} jscpd match(es) could not be verified and were excluded.`);
  return { revision: project.revision, scanned: entries.length, notices, matches, truncated };
}
