// Parse and rebuild files containing git conflict markers (merge, diff3 and zdiff3 styles).

const START = /^<{7}(?: (.*))?$/;
const BASE = /^\|{7}(?: (.*))?$/;
const SEP = /^={7}$/;
const END = /^>{7}(?: (.*))?$/;

/**
 * Returns { segments, eol, finalNewline } or null when the text has no complete conflict blocks.
 * segments: [{ type: 'common', lines } | { type: 'conflict', ours, base, theirs, oursLabel, baseLabel, theirsLabel }]
 */
export function parseConflicts(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = /\r?\n$/.test(text);
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  const segments = [];
  let common = [];
  let cur = null;
  let state = null;
  for (const line of lines) {
    let m;
    if (state === null && (m = line.match(START))) {
      if (common.length) segments.push({ type: 'common', lines: common });
      common = [];
      cur = { type: 'conflict', ours: [], base: null, theirs: [], oursLabel: m[1] || '', baseLabel: '', theirsLabel: '' };
      state = 'ours';
    } else if (state === 'ours' && (m = line.match(BASE))) {
      cur.base = [];
      cur.baseLabel = m[1] || '';
      state = 'base';
    } else if ((state === 'ours' || state === 'base') && SEP.test(line)) {
      state = 'theirs';
    } else if (state === 'theirs' && (m = line.match(END))) {
      cur.theirsLabel = m[1] || '';
      segments.push(cur);
      cur = null;
      state = null;
    } else if (state === null) common.push(line);
    else cur[state].push(line);
  }
  if (cur) return null; // unterminated block: not something we can safely edit
  if (common.length) segments.push({ type: 'common', lines: common });
  if (!segments.some((s) => s.type === 'conflict')) return null;
  return { segments, eol, finalNewline };
}

/** The original marker block, used for conflicts that are still unresolved when saving. */
export function markerLines(c) {
  return [
    `<<<<<<<${c.oursLabel ? ' ' + c.oursLabel : ''}`,
    ...c.ours,
    ...(c.base ? [`|||||||${c.baseLabel ? ' ' + c.baseLabel : ''}`, ...c.base] : []),
    '=======',
    ...c.theirs,
    `>>>>>>>${c.theirsLabel ? ' ' + c.theirsLabel : ''}`,
  ];
}

/** Text for a resolution choice. */
export function resolutionText(c, choice) {
  const j = (l) => l.join('\n');
  if (choice === 'ours') return j(c.ours);
  if (choice === 'theirs') return j(c.theirs);
  if (choice === 'ours+theirs') return j([...c.ours, ...c.theirs]);
  if (choice === 'theirs+ours') return j([...c.theirs, ...c.ours]);
  if (choice === 'base') return j(c.base || []);
  return '';
}

/**
 * Build the file. resolutions[i] = { text } for resolved conflict i, or null to keep its markers.
 * A resolution with empty text removes the block entirely.
 */
export function buildFile(parsed, resolutions) {
  const out = [];
  let ci = 0;
  for (const s of parsed.segments) {
    if (s.type === 'common') out.push(...s.lines);
    else {
      const r = resolutions[ci++];
      if (r == null) out.push(...markerLines(s));
      else if (r.text !== '') out.push(...r.text.split(/\r?\n/));
    }
  }
  return out.join(parsed.eol) + (parsed.finalNewline ? parsed.eol : '');
}
