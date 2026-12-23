import ts from 'typescript';
import { git, gitOut, safeRef } from './git.js';
import { projectFiles } from './project-explorer.js';
import { fileCoverage } from './coverage.js';

const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const MAX_SOURCE = 256 * 1024;
const LIMIT = 200;
const MAX_ATOMS = 5000;
const MAX_ATOM_TEXT = 2 * 1024 * 1024;

function parse(file, text) {
  const kind = /\.tsx$/i.test(file) ? ts.ScriptKind.TSX : /\.jsx$/i.test(file) ? ts.ScriptKind.JSX
    : /\.(?:[cm]?js)$/i.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  if (source.parseDiagnostics.length) throw new Error(`Cannot analyze ${file}: syntax errors were found`);
  return source;
}

function atoms(source) {
  const items = [];
  let textSize = 0;
  function walk(node, scope) {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node))
      && node.name) scope = `${scope}.${node.name.getText(source)}`;
    let kind;
    let expression;
    if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      kind = 'condition'; expression = node.expression;
    } else if (ts.isForStatement(node) && node.condition) {
      kind = 'condition'; expression = node.condition;
    } else if (ts.isConditionalExpression(node)) {
      kind = 'condition'; expression = node.condition;
    } else if (ts.isReturnStatement(node)) {
      kind = 'return'; expression = node.expression;
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      kind = 'call'; expression = node;
    }
    if (kind) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const text = expression?.getText(source) || '(no value)';
      textSize += text.length;
      if (items.length >= MAX_ATOMS || textSize > MAX_ATOM_TEXT) throw new Error('File exceeds the semantic analysis complexity limit');
      items.push({ scope, kind, text, line });
    }
    ts.forEachChild(node, (child) => walk(child, scope));
  }
  walk(source, '(file)');
  return items;
}

function compare(before, after) {
  const groups = new Map();
  for (const [side, items] of [['before', before], ['after', after]]) {
    for (const item of items) {
      const key = `${item.scope}\0${item.kind}`;
      if (!groups.has(key)) groups.set(key, { before: [], after: [] });
      groups.get(key)[side].push(item);
    }
  }
  const changes = [];
  for (const { before: old, after: current } of groups.values()) {
    const remaining = current.slice();
    const removed = [];
    for (const item of old) {
      const exact = remaining.findIndex((value) => value.text === item.text);
      if (exact < 0) removed.push(item);
      else remaining.splice(exact, 1);
    }
    const count = Math.max(removed.length, remaining.length);
    for (let i = 0; i < count; i++) {
      const a = removed[i] || null;
      const b = remaining[i] || null;
      changes.push({ kind: (b || a).kind, scope: (b || a).scope, before: a, after: b });
    }
  }
  return changes;
}

export async function semanticDiff(cwd, p) {
  if (typeof p.path !== 'string' || !CODE.test(p.path)) throw new Error('Select a JavaScript or TypeScript file');
  const basePath = p.basePath || p.path;
  if (typeof basePath !== 'string' || !CODE.test(basePath) || basePath.includes('\0')
    || basePath.startsWith('/') || basePath.includes('\\') || basePath.split('/').includes('..')) {
    throw new Error('Baseline file path must be a repository-relative JavaScript or TypeScript path');
  }
  const project = await projectFiles(cwd, p.rev, p.path, CODE);
  const text = project.contents.get(p.path);
  if (typeof p.content !== 'string' || text !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const base = await gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${safeRef(p.base || 'HEAD', 'base revision')}^{commit}`]);
  const result = await git(cwd, ['cat-file', 'blob', `${base}:${basePath}`], { allowFail: true, buffer: true, maxBuffer: MAX_SOURCE + 1 });
  let baseMissing = false;
  if (result.code !== 0) {
    const entry = await gitOut(cwd, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', base, '--', basePath]);
    if (entry) throw new Error('Could not read the baseline file as a Git blob');
    baseMissing = true;
  }
  if (result.stdout.length > MAX_SOURCE) throw new Error('Baseline file exceeds the 256 KiB analysis limit');
  const changes = compare(atoms(parse(basePath, baseMissing ? '' : result.stdout.toString('utf8'))), atoms(parse(p.path, text)));
  return { base, basePath, baseMissing, revision: project.revision, changes: changes.slice(0, LIMIT), truncated: changes.length > LIMIT };
}

export async function testSuggestions(cwd, p) {
  const diff = await semanticDiff(cwd, p);
  const suggestions = [];
  for (const change of diff.changes) {
    const item = change.after || change.before;
    const where = `${change.scope} (line ${item.line})`;
    const expression = item.text.length > 200 ? `${item.text.slice(0, 200)}…` : item.text;
    if (change.kind === 'condition') {
      suggestions.push(`Exercise both outcomes of ${expression} in ${where}`);
      suggestions.push(`Check boundary and exceptional inputs for ${expression} in ${where}`);
    } else if (change.kind === 'return') {
      suggestions.push(`Verify return value ${expression} and edge cases in ${where}`);
    } else {
      suggestions.push(`Verify observable behavior and errors around ${expression} in ${where}`);
    }
  }
  const unique = [...new Set(suggestions)].slice(0, LIMIT);
  return {
    ...diff, suggestions: unique,
    scaffold: `import { test } from 'node:test';\n\n${unique.map((suggestion) => `test.todo(${JSON.stringify(suggestion)});`).join('\n')}\n`,
    suggestionsTruncated: suggestions.length > LIMIT,
  };
}

export async function deadCodeCandidates(cwd, p) {
  if (typeof p.path !== 'string' || !CODE.test(p.path)) throw new Error('Select a JavaScript or TypeScript file');
  const project = await projectFiles(cwd, p.rev, p.path, CODE);
  const text = project.contents.get(p.path);
  if (typeof p.content !== 'string' || text !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const source = parse(p.path, text);
  const declarations = [];
  for (const node of source.statements) {
    if (node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declarations.push(node.name);
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) if (ts.isIdentifier(declaration.name)) declarations.push(declaration.name);
    }
  }
  const names = new Set(declarations.map((node) => node.text));
  const counts = new Map();
  for (const [file, content] of project.contents) {
    const tree = file === p.path ? source : parse(file, content);
    function walk(node) {
      if (ts.isIdentifier(node) && names.has(node.text)) counts.set(node.text, (counts.get(node.text) || 0) + 1);
      ts.forEachChild(node, walk);
    }
    walk(tree);
  }
  let coverage = null;
  if (p.report) {
    if (project.revision !== 'WORKTREE') throw new Error('Coverage is only available for the working tree');
    coverage = (await fileCoverage(cwd, { path: p.path, content: text, report: p.report })).lines;
  }
  const candidates = declarations.filter((node) => counts.get(node.text) === 1).map((node) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    return { name: node.text, line, coverage: coverage && Object.hasOwn(coverage, line) ? coverage[line] : null };
  });
  return { revision: project.revision, notices: project.notices, candidates: candidates.slice(0, LIMIT), truncated: candidates.length > LIMIT, hasCoverage: !!coverage };
}
