import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { revisionReader, repositoryPath } from './revision-reader.js';

const MAX_TRACE = 256 * 1024;
const MAX_LINES = 3000;
const MAX_FRAMES = 200;
const MAX_BUNDLE = 16 * 1024 * 1024;
const MAX_MAP = 4 * 1024 * 1024;

export function parseFrame(text) {
  const python = /^\s*File "([^"]+)", line (\d+)/.exec(text);
  if (python) return { format: 'python', location: python[1], line: Number(python[2]), column: 1 };
  const dotnet = /\bin (.+):line (\d+)\s*$/.exec(text);
  if (dotnet) return { format: 'dotnet', location: dotnet[1], line: Number(dotnet[2]), column: 1 };
  const javascript = /\((.+):(\d+):(\d+)\)\s*$/.exec(text)
    || /^\s*at\s+(.+):(\d+):(\d+)\s*$/.exec(text)
    || /@(.+):(\d+):(\d+)\s*$/.exec(text);
  if (!javascript) return null;
  return { format: 'javascript', location: javascript[1], line: Number(javascript[2]), column: Number(javascript[3]) };
}

function suffixMatch(location, files) {
  const parts = location.replace(/\\/g, '/').split('/').filter(Boolean);
  let best = 0;
  const matches = [];
  for (const file of files) {
    const candidate = file.split('/');
    let count = 0;
    while (count < parts.length && count < candidate.length && parts[parts.length - 1 - count] === candidate[candidate.length - 1 - count]) count++;
    if (!count) continue;
    if (count > best) { best = count; matches.length = 0; }
    if (count === best) matches.push(file);
  }
  return matches.length === 1 ? matches[0] : null;
}

function fromLocation(location, root) {
  if (location.startsWith('file:')) {
    try { location = fileURLToPath(location); } catch { return { path: null, reason: 'Invalid file URL' }; }
  } else if (/^[A-Za-z][\w+.-]*:\/\//.test(location)) {
    try {
      const url = new URL(location);
      return { path: decodeURIComponent(url.pathname).replace(/^\/+/, ''), url: true };
    } catch { return { path: null, reason: 'Invalid URL in stack frame' }; }
  }
  if (path.isAbsolute(location)) {
    const relative = path.relative(root, location);
    if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return { path: relative.replace(/\\/g, '/') };
    return { path: location.replace(/\\/g, '/'), suffixOnly: true };
  }
  if (path.win32.isAbsolute(location)) return { path: location.replace(/\\/g, '/'), suffixOnly: true };
  return { path: location.replace(/\\/g, '/').replace(/^\.\//, '') };
}

async function findFile(reader, location, buildDir = '') {
  const parsed = fromLocation(location, reader.root);
  if (!parsed.path) return { file: null, note: parsed.reason };
  let candidate = parsed.path;
  if (parsed.url && buildDir) candidate = path.posix.join(buildDir, candidate);
  if (!parsed.suffixOnly) {
    try {
      candidate = repositoryPath(candidate);
      if (await reader.read(candidate, MAX_BUNDLE) !== null) return { file: candidate, note: null };
    } catch (err) {
      return { file: null, note: `Cannot inspect path: ${err.message}` };
    }
  }
  const matched = suffixMatch(parsed.path, reader.files);
  if (!matched) return { file: null, note: 'No unique repository file matches this location' };
  try {
    if (await reader.read(matched, MAX_BUNDLE) !== null) return { file: matched, note: 'Matched by path suffix; verify the location' };
  } catch (err) {
    return { file: null, note: `Cannot inspect matched file: ${err.message}` };
  }
  return { file: null, note: 'The matching file is unavailable at this revision' };
}

async function mapFrame(reader, file, line, column) {
  const bundle = await reader.read(file, MAX_BUNDLE);
  if (!bundle) throw new Error('Generated file is unavailable');
  let reference = null;
  for (const comment of bundle.toString('utf8').matchAll(/[#@]\s*sourceMappingURL\s*=\s*([^\s*]+)/g)) reference = comment[1];
  if (!reference) throw new Error('Generated file does not reference a source map');
  let content;
  let mapFile = file;
  if (reference.startsWith('data:')) {
    const match = /^data:application\/json(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/i.exec(reference);
    if (!match || match[1].length > Math.ceil(MAX_MAP * 4 / 3) + 4) throw new Error('Unsupported or oversized inline source map');
    content = Buffer.from(match[1], 'base64');
  } else {
    if (/^[A-Za-z][\w+.-]*:/.test(reference) || reference.startsWith('/') || reference.startsWith('\\')) throw new Error('Remote or absolute source-map URLs are not loaded');
    let decoded;
    try { decoded = decodeURIComponent(reference.split(/[?#]/, 1)[0]); } catch { throw new Error('Invalid source-map URL'); }
    mapFile = repositoryPath(path.posix.join(path.posix.dirname(file), decoded.replace(/\\/g, '/')));
    content = await reader.read(mapFile, MAX_MAP);
    if (!content) throw new Error(`Source map ${mapFile} is unavailable`);
  }
  if (content.length > MAX_MAP) throw new Error('Source map exceeds 4 MiB');
  let map;
  try { map = JSON.parse(content.toString('utf8')); } catch { throw new Error('Source map is not valid JSON'); }
  if (map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== 'string') throw new Error('Unsupported source-map format');
  let original;
  try {
    const trace = new TraceMap(map, pathToFileURL(path.resolve(reader.root, mapFile)).href);
    original = originalPositionFor(trace, { line, column: column - 1 });
  } catch (err) {
    throw new Error(`Invalid source map: ${err.message}`);
  }
  if (!original.source || !Number.isInteger(original.line) || !Number.isInteger(original.column)) throw new Error('The source map has no mapping for this location');
  const source = await findFile(reader, original.source);
  if (!source.file) throw new Error(`Mapped source unavailable: ${source.note}`);
  return { path: source.file, line: original.line, column: original.column + 1, note: source.note };
}

export async function resolveStackTrace(cwd, p) {
  if (typeof p.trace !== 'string' || !p.trace.trim() || Buffer.byteLength(p.trace, 'utf8') > MAX_TRACE) throw new Error('Enter a stack trace of at most 256 KiB');
  const buildDir = p.buildDir ? repositoryPath(p.buildDir) : '';
  const reader = await revisionReader(cwd, p.rev);
  const input = p.trace.split(/\r?\n/);
  const notices = [];
  if (input.length > MAX_LINES) notices.push(`Only the first ${MAX_LINES} lines were examined.`);
  const lines = [];
  let frames = 0;
  for (const raw of input.slice(0, MAX_LINES)) {
    if (raw.length > 16384) { lines.push({ raw, note: 'Line exceeds the 16 KiB parsing limit' }); continue; }
    const frame = parseFrame(raw);
    if (!frame) { lines.push({ raw }); continue; }
    if (++frames > MAX_FRAMES) { lines.push({ raw, note: `Only the first ${MAX_FRAMES} frames are resolved.` }); continue; }
    if (!Number.isSafeInteger(frame.line) || frame.line < 1 || !Number.isSafeInteger(frame.column) || frame.column < 1) {
      lines.push({ raw, note: 'Invalid line or column' });
      continue;
    }
    const found = await findFile(reader, frame.location, frame.format === 'javascript' ? buildDir : '');
    if (!found.file) { lines.push({ raw, note: found.note }); continue; }
    let target = { path: found.file, line: frame.line, column: frame.column };
    let note = found.note;
    let mapped = false;
    if (frame.format === 'javascript' && /\.(?:[cm]?js)$/i.test(found.file)) {
      try {
        target = await mapFrame(reader, found.file, frame.line, frame.column);
        mapped = true;
        note = [note, target.note].filter(Boolean).join('; ') || null;
      } catch (err) {
        note = [note, `Source map unavailable: ${err.message}`].filter(Boolean).join('; ');
      }
    }
    lines.push({ raw, target, mapped, note });
  }
  return { revision: reader.revision, lines, notices };
}
