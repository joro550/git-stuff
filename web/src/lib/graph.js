// Commit graph layout. Commits must be ordered so children appear before parents
// (git log --date-order / --topo-order guarantees this).

export const COLORS = ['#4f9cf7', '#e5534b', '#57ab5a', '#c69026', '#986ee2', '#39c5cf', '#e275ad', '#d4a72c', '#6cb6ff', '#f47067'];
export const LANE_W = 14;
export const ROW_H = 28;

/**
 * Returns an array of rows: { col, color, edges: [{ from, to, color, kind }] , width }
 * Edge coordinates are lane indexes; kind: 'pass' (top->bottom), 'in' (top->node), 'out' (node->bottom).
 */
export function layoutGraph(commits) {
  let lanes = []; // [{ sha, color }]
  let colorSeq = 0;
  const rows = [];
  let maxCols = 1;

  for (const c of commits) {
    const before = lanes;
    let col = before.findIndex((l) => l && l.sha === c.sha);
    let color;
    if (col === -1) {
      color = COLORS[colorSeq++ % COLORS.length];
    } else color = before[col].color;

    // Build next lane state.
    const after = before.map((l) => (l && l.sha === c.sha ? null : l));
    if (col === -1) {
      col = after.indexOf(null);
      if (col === -1) {
        col = after.length;
        after.push(null);
      }
    }
    const parents = c.parents || [];
    if (parents.length) {
      const existing = after.findIndex((l) => l && l.sha === parents[0]);
      if (existing === -1) after[col] = { sha: parents[0], color };
    }
    for (let i = 1; i < parents.length; i++) {
      if (after.some((l) => l && l.sha === parents[i])) continue;
      let slot = after.indexOf(null);
      if (slot === -1) {
        slot = after.length;
        after.push(null);
      }
      after[slot] = { sha: parents[i], color: COLORS[colorSeq++ % COLORS.length] };
    }
    while (after.length && after[after.length - 1] == null) after.pop();

    const edges = [];
    before.forEach((l, i) => {
      if (!l) return;
      if (l.sha === c.sha) edges.push({ from: i, to: col, color: l.color, kind: 'in' });
      else {
        const j = after.findIndex((x) => x && x.sha === l.sha);
        if (j !== -1) edges.push({ from: i, to: j, color: l.color, kind: 'pass' });
      }
    });
    parents.forEach((p) => {
      const j = after.findIndex((x) => x && x.sha === p);
      if (j !== -1) edges.push({ from: col, to: j, color: after[j].color, kind: 'out' });
    });

    const width = Math.max(before.length, after.length, col + 1);
    maxCols = Math.max(maxCols, width);
    rows.push({ col, color, edges, width, merge: parents.length > 1 });
    lanes = after;
  }
  return { rows, maxCols };
}

const x = (i) => i * LANE_W + LANE_W / 2;

export function graphSvg(row, cols, isHead = false) {
  const w = Math.max(cols, 1) * LANE_W;
  const mid = ROW_H / 2;
  let paths = '';
  for (const e of row.edges) {
    let d;
    if (e.kind === 'pass') {
      d = e.from === e.to ? `M${x(e.from)} 0 V${ROW_H}` : `M${x(e.from)} 0 C${x(e.from)} ${mid} ${x(e.to)} ${mid} ${x(e.to)} ${ROW_H}`;
    } else if (e.kind === 'in') {
      d = e.from === e.to ? `M${x(e.from)} 0 V${mid}` : `M${x(e.from)} 0 C${x(e.from)} ${mid * 0.8} ${x(e.to)} ${mid * 0.4} ${x(e.to)} ${mid}`;
    } else {
      d = e.from === e.to ? `M${x(e.from)} ${mid} V${ROW_H}` : `M${x(e.from)} ${mid} C${x(e.from)} ${ROW_H * 0.8} ${x(e.to)} ${mid * 1.2} ${x(e.to)} ${ROW_H}`;
    }
    paths += `<path d="${d}" stroke="${e.color}" />`;
  }
  const r = row.merge ? 3.5 : 4.5;
  const node = isHead
    ? `<circle cx="${x(row.col)}" cy="${mid}" r="5.5" fill="var(--color-base-100)" stroke="${row.color}" stroke-width="2.5"/>`
    : `<circle cx="${x(row.col)}" cy="${mid}" r="${r}" fill="${row.color}" />`;
  return `<svg class="graph" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}">${paths}${node}</svg>`;
}
