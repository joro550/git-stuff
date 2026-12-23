import { Lang, parse, registerDynamicLanguage } from '@ast-grep/napi';
import python from '@ast-grep/lang-python';
import go from '@ast-grep/lang-go';
import rust from '@ast-grep/lang-rust';
import { Worker } from 'node:worker_threads';
import { revisionReader } from './revision-reader.js';

registerDynamicLanguage({ python, go, rust });

const LANGUAGES = {
  javascript: { lang: Lang.JavaScript, extensions: /\.(?:[cm]?js|jsx)$/i },
  typescript: { lang: Lang.TypeScript, extensions: /\.(?:[cm]?ts)$/i },
  tsx: { lang: Lang.Tsx, extensions: /\.tsx$/i },
  python: { lang: 'python', extensions: /\.py$/i },
  go: { lang: 'go', extensions: /\.go$/i },
  rust: { lang: 'rust', extensions: /\.rs$/i },
  html: { lang: Lang.Html, extensions: /\.html$/i },
  css: { lang: Lang.Css, extensions: /\.css$/i },
};

let activeWorkers = 0;

export async function structuralSearch(cwd, p) {
  if (activeWorkers >= 2) throw new Error('Two structural searches are already running');
  activeWorkers++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./structural-worker.js', import.meta.url), {
        workerData: { cwd, params: p }, resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      let settled = false;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch((terminationError) => console.error('Could not terminate structural search worker:', terminationError));
        if (err) reject(err); else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('Structural search exceeded the 30-second limit')), 30000);
      worker.on('message', (message) => message.error ? finish(new Error(message.error)) : finish(null, message.result));
      worker.on('error', (err) => finish(err));
      worker.on('exit', (code) => { if (!settled) finish(new Error(`Structural search worker exited unexpectedly (${code})`)); });
    });
  } finally { activeWorkers--; }
}

export async function searchStructuralInWorker(cwd, p) {
  const config = LANGUAGES[p.language];
  if (!config) throw new Error('Choose a supported language');
  if (typeof p.pattern !== 'string' || !p.pattern.trim() || p.pattern.length > 2000 || p.pattern.includes('\0')) {
    throw new Error('Enter a structural pattern of at most 2,000 characters');
  }
  try { parse(config.lang, '').root().findAll(p.pattern); }
  catch (err) { throw new Error(`Invalid structural pattern: ${err.message}`); }
  const reader = await revisionReader(cwd, p.rev);
  const files = reader.files.filter((file) => config.extensions.test(file)).sort();
  const results = [];
  const notices = [];
  let scanned = 0;
  let skipped = 0;
  let bytes = 0;
  let truncated = false;
  for (const file of files.slice(0, 500)) {
    let data;
    try { data = await reader.read(file, 256 * 1024); }
    catch (err) {
      skipped++;
      if (notices.length < 5) notices.push(`${file}: ${err.message}`);
      continue;
    }
    if (!data || data.includes(0) || bytes + data.length > 12 * 1024 * 1024) { skipped++; continue; }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { skipped++; continue; }
    bytes += data.length;
    scanned++;
    const matches = parse(config.lang, text).root().findAll(p.pattern);
    for (const match of matches) {
      if (results.length >= 500) { truncated = true; break; }
      const position = match.range().start;
      results.push({ path: file, line: position.line + 1, column: position.column + 1, text: match.text().slice(0, 2000) });
    }
    if (truncated) break;
  }
  if (files.length > 500) notices.push(`Only 500 of ${files.length} matching files were considered.`);
  if (skipped) notices.push(`${skipped} file(s) were unavailable, binary, unsafe or exceeded a scan limit.`);
  return { revision: reader.revision, scanned, notices, results, truncated };
}
