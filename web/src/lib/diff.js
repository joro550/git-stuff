// Diff parsing, patch building (for hunk/line staging) and fast imperative diff rendering.
// Rendering stays imperative on purpose: diffs can be tens of thousands of lines.
import { esc } from './format.js';
import { h } from './dom.js';
import { highlightLines, languageForPath } from './syntax.js';

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parse unified diff text into files -> hunks -> lines. */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLeft = 0;
  let newLeft = 0;
  let o = 0;
  let n = 0;
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === ' ' || c === '+' || c === '-' || line === '') {
        const t = c === undefined ? ' ' : c;
        const entry = { t, text: line.slice(1) };
        if (t === ' ') {
          entry.o = o++;
          entry.n = n++;
          oldLeft--;
          newLeft--;
        } else if (t === '-') {
          entry.o = o++;
          oldLeft--;
        } else {
          entry.n = n++;
          newLeft--;
        }
        hunk.lines.push(entry);
        continue;
      }
    }
    if (line.startsWith('\\')) {
      if (hunk) hunk.lines.push({ t: '\\', text: line });
      continue;
    }
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      file = { header: [line], hunks: [], oldPath: null, newPath: null, binary: false, isNew: false, isDeleted: false };
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      if (m) {
        file.oldPath = m[1];
        file.newPath = m[2];
      }
      files.push(file);
      hunk = null;
      continue;
    }
    const hm = line.match(HUNK_RE);
    if (hm && file) {
      o = +hm[1];
      n = +hm[3];
      oldLeft = hm[2] === undefined ? 1 : +hm[2];
      newLeft = hm[4] === undefined ? 1 : +hm[4];
      hunk = { header: line, oldStart: o, newStart: n, context: hm[5].trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!file) {
      file = { header: [], hunks: [], oldPath: null, newPath: null, binary: false };
      files.push(file);
    }
    if (!hunk) {
      file.header.push(line);
      if (line.startsWith('--- ')) file.oldPath = line === '--- /dev/null' ? null : line.slice(4).replace(/^a\//, '');
      else if (line.startsWith('+++ ')) file.newPath = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\//, '');
      else if (line.startsWith('new file mode')) file.isNew = true;
      else if (line.startsWith('deleted file mode')) file.isDeleted = true;
      else if (line.startsWith('Binary files') || line === 'GIT binary patch') file.binary = true;
      else if (line.startsWith('rename from ')) file.oldPath = line.slice(12);
      else if (line.startsWith('rename to ')) file.newPath = line.slice(10);
    }
  }
  return files;
}

/** Build a patch for one or more hunks, optionally restricted to selected line indexes. */
export function buildPatch(file, selections, reverse) {
  // selections: [{ hunk, lines: Set|null }]
  const header = file.header.filter((l) => !l.startsWith('similarity index') && !l.startsWith('dissimilarity'));
  if (!header.some((l) => l.startsWith('--- '))) {
    header.push(`--- ${file.oldPath ? 'a/' + file.oldPath : '/dev/null'}`);
    header.push(`+++ ${file.newPath ? 'b/' + file.newPath : '/dev/null'}`);
  }
  let body = '';
  for (const { hunk, lines: sel } of selections) {
    const out = [];
    let lastKept = false;
    let oc = 0;
    let nc = 0;
    let changes = 0;
    for (let i = 0; i < hunk.lines.length; i++) {
      const l = hunk.lines[i];
      if (l.t === '\\') {
        if (lastKept) out.push(l.text);
        continue;
      }
      if (l.t === ' ') {
        out.push(' ' + l.text);
        oc++;
        nc++;
        lastKept = true;
        continue;
      }
      if (!sel || sel.has(i)) {
        out.push(l.t + l.text);
        if (l.t === '-') oc++;
        else nc++;
        changes++;
        lastKept = true;
        continue;
      }
      // Unselected change: becomes context if it exists on the side the patch applies to.
      if ((l.t === '-' && !reverse) || (l.t === '+' && reverse)) {
        out.push(' ' + l.text);
        oc++;
        nc++;
        lastKept = true;
      } else lastKept = false;
    }
    if (!changes) continue;
    body += `@@ -${hunk.oldStart},${oc} +${hunk.newStart},${nc} @@\n${out.join('\n')}\n`;
  }
  if (!body) return null;
  return header.join('\n') + '\n' + body;
}

/** Compute differing middle spans of two similar lines. */
function intraline(a, b) {
  if (a.length > 1000 || b.length > 1000) return [[], []];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  if (s === 0 && e === 0) return [[], []];
  return [a.length - e > s ? [[s, a.length - e]] : [], b.length - e > s ? [[s, b.length - e]] : []];
}

/** Compute html for each line, adding intra-line marks for paired -/+ blocks. */
function lineHtml(lines, path) {
  const marks = lines.map(() => []);
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t !== '-') {
      i++;
      continue;
    }
    const ds = i;
    while (i < lines.length && lines[i].t === '-') i++;
    const as = i;
    while (i < lines.length && lines[i].t === '+') i++;
    const dn = as - ds;
    const an = i - as;
    if (dn && dn === an && dn <= 50) {
      for (let k = 0; k < dn; k++) {
        [marks[ds + k], marks[as + k]] = intraline(lines[ds + k].text, lines[as + k].text);
      }
    }
  }
  const oldIndexes = [];
  const newIndexes = [];
  lines.forEach((line, index) => {
    if (line.t === ' ' || line.t === '-') oldIndexes.push(index);
    if (line.t === ' ' || line.t === '+') newIndexes.push(index);
  });
  const oldLines = highlightLines(oldIndexes.map((index) => lines[index].text).join('\n'), path, oldIndexes.map((index) => marks[index]));
  const newLines = highlightLines(newIndexes.map((index) => lines[index].text).join('\n'), path, newIndexes.map((index) => marks[index]));
  const oldHtml = lines.map((line) => esc(line.text));
  const newHtml = [...oldHtml];
  oldIndexes.forEach((index, i) => { oldHtml[index] = oldLines[i]; });
  newIndexes.forEach((index, i) => { newHtml[index] = newLines[i]; });
  return { oldHtml, newHtml };
}

function visibleMask(lines, fold) {
  if (fold == null) return null;
  const n = lines.length;
  const dist = new Array(n).fill(Infinity);
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    if (lines[i].t === '+' || lines[i].t === '-') last = i;
    dist[i] = i - last;
  }
  last = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    if (lines[i].t === '+' || lines[i].t === '-') last = i;
    dist[i] = Math.min(dist[i], last - i);
  }
  return dist.map((d) => d <= fold);
}

const MAX_RENDER_LINES = 25000;

/**
 * Render a diff into `container`.
 * opts: {
 *   mode: 'unified' | 'split',
 *   hunkActions: [{ label, reverse, danger, run(patch) }],   // per hunk / selected lines
 *   selectable: boolean,                                     // allow line selection (unified only)
 *   fold: number | null,                                     // collapse context further than N lines from a change
 *   singleColumn: boolean,                                   // show only new line numbers (player)
 *   showFileHeader: boolean,
 *   emptyText: string,
 * }
 */
export function renderDiff(container, text, opts = {}) {
  container.innerHTML = '';
  const files = typeof text === 'string' ? parseDiff(text) : text;
  if (!files.length || files.every((f) => !f.hunks.length && !f.binary)) {
    const meta = files.flatMap((f) => f.header.filter((l) => /mode|rename|similarity/.test(l)));
    container.append(h('div', { class: 'empty-state' }, meta.length ? h('pre', { class: 'opacity-70' }, meta.join('\n')) : opts.emptyText || 'No changes'));
    return { files };
  }
  const total = files.reduce((s, f) => s + f.hunks.reduce((a, hk) => a + hk.lines.length, 0), 0);
  if (total > MAX_RENDER_LINES && !opts.force) {
    container.append(h('div', { class: 'empty-state' }, `Large diff (${total.toLocaleString()} lines).`,
      h('button', { class: 'btn btn-sm mt-2', onclick: () => {
        const rendered = renderDiff(container, files, { ...opts, force: true });
        opts.onRender?.(rendered);
      } }, 'Render anyway')));
    return { files };
  }

  const mode = opts.mode === 'split' ? 'split' : 'unified';
  const selection = new Map(); // key `${fi}:${hi}` -> Set of line indexes
  const root = h('div', { class: `diffview diff-${mode} ${opts.singleColumn ? 'diff-single' : ''}` });

  files.forEach((file, fi) => {
    const fileEl = h('div', { class: 'diff-file' });
    if (opts.showFileHeader) {
      const name = file.newPath && file.oldPath && file.newPath !== file.oldPath ? `${file.oldPath} → ${file.newPath}` : file.newPath || file.oldPath || '';
      fileEl.append(h('div', { class: 'diff-file-header' }, name));
    }
    if (file.binary) {
      fileEl.append(h('div', { class: 'empty-state' }, 'Binary file changed'));
      root.append(fileEl);
      return;
    }
    const table = document.createElement('table');
    table.className = 'diff-table';
    const columns = mode === 'split'
      ? '<col class="ln-col"><col><col class="ln-col"><col>'
      : opts.singleColumn ? '<col class="ln-col"><col>' : '<col class="ln-col"><col class="ln-col"><col>';
    let html = `<colgroup>${columns}</colgroup>`;
    file.hunks.forEach((hunk, hi) => {
      const span = mode === 'split' ? 4 : opts.singleColumn ? 2 : 3;
      if (!opts.hideHunkHeaders) {
        html += `<tr class="hunk-row" data-f="${fi}" data-h="${hi}"><td colspan="${span}"><div class="flex items-center gap-2"><span class="flex-1 truncate">${esc(hunk.header)}</span><span class="hunk-actions flex gap-1 font-sans"></span></div></td></tr>`;
      }
      const filePath = languageForPath(file.newPath) ? file.newPath : languageForPath(file.oldPath) ? file.oldPath : opts.path;
      const { oldHtml, newHtml } = lineHtml(hunk.lines, filePath);
      const mask = visibleMask(hunk.lines, opts.fold);
      if (mode === 'unified') {
        let hidden = 0;
        let hiddenStart = -1;
        const flushFold = (idx) => {
          if (!hidden) return;
          html += `<tr class="fold-row" data-f="${fi}" data-h="${hi}" data-from="${hiddenStart}" data-to="${idx}"><td colspan="${span}">⋯ ${hidden} unchanged line${hidden > 1 ? 's' : ''} — click to expand</td></tr>`;
          hidden = 0;
        };
        hunk.lines.forEach((l, li) => {
          if (mask && !mask[li]) {
            if (!hidden) hiddenStart = li;
            hidden++;
            html += `<tr class="ctx folded" data-f="${fi}" data-h="${hi}" data-l="${li}">${rowCells(l, l.t === '-' ? oldHtml[li] : newHtml[li], opts)}</tr>`;
            return;
          }
          flushFold(li);
          const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '\\' ? 'nonl' : 'ctx';
          html += `<tr class="${cls}" data-f="${fi}" data-h="${hi}" data-l="${li}">${rowCells(l, l.t === '-' ? oldHtml[li] : newHtml[li], opts)}</tr>`;
        });
        flushFold(hunk.lines.length);
      } else {
        html += splitRows(hunk, oldHtml, newHtml, mask);
      }
    });
    table.innerHTML = html;
    fileEl.append(table);
    root.append(fileEl);

    // Fold expansion
    table.addEventListener('click', (e) => {
      const fold = e.target.closest('.fold-row');
      if (!fold) return;
      let r = fold.nextElementSibling;
      while (r && r.classList.contains('folded')) {
        r.classList.remove('folded');
        r = r.nextElementSibling;
      }
      fold.remove();
    });

    // Hunk actions
    if (opts.hunkActions?.length) {
      table.querySelectorAll('.hunk-row').forEach((row) => {
        const hi = +row.dataset.h;
        const holder = row.querySelector('.hunk-actions');
        for (const a of opts.hunkActions) {
          holder.append(h('button', {
            class: `btn btn-xs ${a.danger ? 'btn-ghost text-error' : 'btn-soft btn-primary'}`,
            onclick: (e) => {
              e.stopPropagation();
              const key = `${fi}:${hi}`;
              const sel = selection.get(key);
              const patch = buildPatch(file, [{ hunk: file.hunks[hi], lines: sel && sel.size ? sel : null }], a.reverse);
              if (patch) a.run(patch, { lines: sel?.size || 0 });
            },
          }, a.label));
        }
      });
    }

    // Line selection (click / shift-click on line numbers or rows)
    if (opts.selectable && mode === 'unified') {
      let anchor = null;
      table.addEventListener('mousedown', (e) => {
        const row = e.target.closest('tr.add, tr.del');
        if (!row || !e.target.closest('td.ln, td.sel')) return;
        e.preventDefault();
        const hi = +row.dataset.h;
        const li = +row.dataset.l;
        const key = `${fi}:${hi}`;
        if (!selection.has(key)) selection.set(key, new Set());
        const set = selection.get(key);
        const rows = [];
        if (e.shiftKey && anchor && anchor.key === key) {
          const [a, b] = [Math.min(anchor.li, li), Math.max(anchor.li, li)];
          for (let i = a; i <= b; i++) if (file.hunks[hi].lines[i].t === '+' || file.hunks[hi].lines[i].t === '-') rows.push(i);
          rows.forEach((i) => set.add(i));
        } else {
          if (set.has(li)) set.delete(li);
          else set.add(li);
          anchor = { key, li };
        }
        table.querySelectorAll(`tr[data-h="${hi}"]`).forEach((r) => r.classList.toggle('selected', set.has(+r.dataset.l)));
        updateHunkLabels(table, hi, set.size);
        opts.onSelectionChange?.(countSelection(selection));
      });
    }
  });
  container.append(root);

  return {
    files,
    root,
    selectionPatch(reverse) {
      const byFile = new Map();
      for (const [key, set] of selection) {
        if (!set.size) continue;
        const [fi, hi] = key.split(':').map(Number);
        if (!byFile.has(fi)) byFile.set(fi, []);
        byFile.get(fi).push({ hunk: files[fi].hunks[hi], lines: set });
      }
      return [...byFile].map(([fi, sels]) => buildPatch(files[fi], sels, reverse)).filter(Boolean).join('');
    },
    clearSelection() {
      selection.clear();
      root.querySelectorAll('tr.selected').forEach((r) => r.classList.remove('selected'));
    },
    scrollToFirstChange() {
      const el = root.querySelector('tr.add, tr.del');
      el?.scrollIntoView({ block: 'center' });
    },
  };
}

function countSelection(selection) {
  let n = 0;
  for (const s of selection.values()) n += s.size;
  return n;
}

function updateHunkLabels(table, hi, n) {
  const row = table.querySelector(`.hunk-row[data-h="${hi}"]`);
  if (!row) return;
  row.querySelectorAll('.hunk-actions button').forEach((b) => {
    b.textContent = b.textContent.replace(/ (hunk|\d+ lines?)$/, n ? ` ${n} line${n > 1 ? 's' : ''}` : ' hunk');
  });
}

function rowCells(l, html, opts) {
  const sign = l.t === '\\' ? '' : l.t === ' ' ? ' ' : l.t;
  const sel = opts.selectable && (l.t === '+' || l.t === '-') ? ' sel' : '';
  if (opts.singleColumn) {
    const no = l.t === '-' ? '' : l.n ?? '';
    return `<td class="ln${sel}">${no}</td><td class="code"><span class="sign">${sign}</span>${html || ' '}</td>`;
  }
  return `<td class="ln${sel}">${l.o ?? ''}</td><td class="ln${sel}">${l.n ?? ''}</td><td class="code"><span class="sign">${sign}</span>${html || ' '}</td>`;
}

function splitRows(hunk, oldHtml, newHtml, mask) {
  let html = '';
  const L = hunk.lines;
  let i = 0;
  const cell = (l, x, cls) => (l ? `<td class="ln">${l.t === '+' ? l.n : l.o}</td><td class="code ${cls}">${x || ' '}</td>` : '<td class="ln empty-cell"></td><td class="code empty-cell"></td>');
  while (i < L.length) {
    const l = L[i];
    if (l.t === ' ') {
      const folded = mask && !mask[i] ? ' folded' : '';
      html += `<tr class="ctx${folded}"><td class="ln">${l.o}</td><td class="code">${oldHtml[i] || ' '}</td><td class="ln">${l.n}</td><td class="code">${newHtml[i] || ' '}</td></tr>`;
      i++;
      continue;
    }
    if (l.t === '\\') {
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < L.length && (L[i].t === '-' || L[i].t === '\\')) {
      if (L[i].t === '-') dels.push(i);
      i++;
    }
    while (i < L.length && (L[i].t === '+' || L[i].t === '\\')) {
      if (L[i].t === '+') adds.push(i);
      i++;
    }
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      const d = dels[k];
      const a = adds[k];
      html += `<tr class="pair">${cell(d != null ? L[d] : null, d != null ? oldHtml[d] : '', 'del')}${cell(a != null ? L[a] : null, a != null ? newHtml[a] : '', 'add')}</tr>`;
    }
  }
  return html;
}

/** Render plain file content with line numbers. */
export function renderContent(container, text, { highlight = null, path = null } = {}) {
  container.innerHTML = '';
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const table = document.createElement('table');
  table.className = 'diff-table content-table';
  const html = highlightLines(lines.join('\n'), path);
  table.innerHTML = lines.map((l, i) => `<tr${highlight === i + 1 ? ' class="hl"' : ''}><td class="ln">${i + 1}</td><td class="code">${html[i] || ' '}</td></tr>`).join('');
  container.append(h('div', { class: 'diffview diff-single' }, table));
  if (highlight) table.querySelector('tr.hl')?.scrollIntoView({ block: 'center' });
}

/** Turn whole-file content into a single-hunk "diff" where every line is added or deleted. */
export function contentAsDiff(text, type) {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const hunk = { header: '', oldStart: 1, newStart: 1, lines: [] };
  lines.forEach((t, i) => hunk.lines.push(type === '+' ? { t: '+', text: t, n: i + 1 } : type === '-' ? { t: '-', text: t, o: i + 1 } : { t: ' ', text: t, o: i + 1, n: i + 1 }));
  return [{ header: [], hunks: [hunk], binary: false }];
}

export function diffStats(files) {
  let add = 0;
  let del = 0;
  for (const f of files) for (const hk of f.hunks) for (const l of hk.lines) {
    if (l.t === '+') add++;
    else if (l.t === '-') del++;
  }
  return { add, del };
}
