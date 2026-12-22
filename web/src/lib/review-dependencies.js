export function reviewDependencies(prs) {
  const heads = new Map();
  for (const pr of prs) {
    const same = heads.get(pr.head) || [];
    same.push(pr);
    heads.set(pr.head, same);
  }
  const parent = new Map();
  for (const pr of prs) {
    const candidates = heads.get(pr.base) || [];
    if (candidates.length === 1 && candidates[0] !== pr) parent.set(pr.number, candidates[0]);
  }
  const rows = [];
  const visited = new Set();
  function visit(pr, depth, chain) {
    if (visited.has(pr.number)) return;
    visited.add(pr.number);
    rows.push({ pr, depth, parent: parent.get(pr.number) || null, cycle: chain });
    for (const child of prs.filter((p) => parent.get(p.number) === pr)) visit(child, depth + 1, chain);
  }
  for (const pr of prs) if (!parent.has(pr.number)) visit(pr, 0, false);
  for (const pr of prs) if (!visited.has(pr.number)) visit(pr, 0, true);
  return rows;
}
