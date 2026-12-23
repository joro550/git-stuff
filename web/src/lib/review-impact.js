import { parseDiff } from './diff.js';

export function changedSymbols(diff, symbols) {
  const hunks = parseDiff(diff).flatMap((file) => file.hunks);
  const added = hunks.flatMap((hunk) => hunk.lines.filter((line) => line.t === '+').map((line) => line.n));
  return {
    symbols: symbols.filter((symbol) => (symbol.kind === 6 || symbol.kind === 12)
      && added.some((line) => line >= symbol.line && line <= symbol.endLine && !(line === symbol.endLine && symbol.endColumn === 1))),
    hasAdded: added.length > 0,
    hasRemoved: hunks.some((hunk) => hunk.lines.some((line) => line.t === '-')),
  };
}

export function addedLineCoverage(diff, coverage) {
  const added = parseDiff(diff).flatMap((file) => file.hunks)
    .flatMap((hunk) => hunk.lines.filter((line) => line.t === '+').map((line) => line.n));
  const covered = added.filter((line) => Object.hasOwn(coverage, line) && coverage[line] > 0).length;
  const uncovered = added.filter((line) => Object.hasOwn(coverage, line) && coverage[line] === 0).length;
  return { covered, uncovered, unknown: added.length - covered - uncovered };
}
