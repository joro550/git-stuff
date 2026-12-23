import ts from 'typescript';
import { git, gitOut } from './git.js';
import { parseLsTree, parseNameStatusZ } from './parsers.js';
import { angularDeclarations, projectFiles, relativeImport } from './project-explorer.js';
import { angularRoutes } from './angular-routes.js';
import { suggestPrTests, testStem } from './pr-verification.js';
import { likelyTest } from './test-paths.js';

const SHA = /^[a-f0-9]{40,64}$/;
const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const SCANNABLE = /\.(?:[cm]?[jt]sx?|html|css|scss|sass|less)$/i;
const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/i;
const MAX_SOURCES = 20;
const MAX_NODES = 250;
const MAX_EDGES = 10000;
const MAX_DEPTH = 4;
const MAX_ROUTES = 100;
const MAX_COMPONENTS = 100;
const MAX_NOTICES = 100;

async function graphAt(cwd, revision, sources, label, notices) {
  if (!sources.length) return null;
  const tree = parseLsTree(await gitOut(cwd, ['ls-tree', '-r', '-z', '-l', revision], { maxBuffer: 16 * 1024 * 1024 }));
  const available = new Set(tree.filter((entry) => entry.type === 'blob' && /^100/.test(entry.mode) && entry.size <= 256 * 1024).map((entry) => entry.name));
  const selected = sources.find((name) => available.has(name));
  if (!selected) {
    notices.push(`${label}: no changed source, template or style file could be scanned.`);
    return null;
  }
  const project = await projectFiles(cwd, revision, selected, SCANNABLE);
  notices.push(...project.notices.map((notice) => `${label}: ${notice}`));
  const reverse = new Map();
  let edges = 0;
  let unresolved = 0;
  let edgeLimit = false;
  let angularMetadataIncomplete = false;
  const declarationsByFile = new Map();
  function addEdge(target, entry) {
    if (edges >= MAX_EDGES) { edgeLimit = true; return; }
    edges++;
    if (!reverse.has(target)) reverse.set(target, []);
    reverse.get(target).push(entry);
  }
  for (const [file, content] of project.contents) {
    if (!CODE.test(file)) continue;
    const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    for (const item of ts.preProcessFile(content, true, true).importedFiles) {
      if (!item.fileName.startsWith('.')) continue;
      const target = relativeImport(file, item.fileName, project.contents);
      if (!target) { unresolved++; continue; }
      const entry = { path: file, line: sourceFile.getLineAndCharacterOfPosition(item.pos).line + 1, imports: target };
      addEdge(target, entry);
    }
    const metadataNotices = [];
    const declarations = angularDeclarations(file, content, metadataNotices);
    declarationsByFile.set(file, declarations);
    if (metadataNotices.length) angularMetadataIncomplete = true;
    for (const declaration of declarations) {
      for (const [target, kind] of [
        ...(declaration.templatePath ? [[declaration.templatePath, 'template']] : []),
        ...declaration.styles.map((style) => [style, 'style']),
      ]) {
        if (project.allPaths.has(target)) addEdge(target, { path: file, line: declaration.line, imports: target, kind });
      }
    }
  }
  if (angularMetadataIncomplete) notices.push(`${label}: some Angular declarations use dynamic or unsupported metadata; template and style links may be incomplete.`);
  if (unresolved) notices.push(`${label}: ${unresolved} relative import(s) were unresolved or outside the scan.`);
  if (edgeLimit) notices.push(`${label}: dependency analysis was limited to ${MAX_EDGES} edges.`);
  const queue = [];
  const found = new Map();
  for (const file of sources.slice(0, MAX_SOURCES)) {
    if (!project.contents.has(file)) { notices.push(`${label}: ${file} could not be scanned.`); continue; }
    if (!found.has(file)) {
      const item = { path: file, source: file, chain: [], revision };
      found.set(file, item);
      queue.push(item);
    }
  }
  if (sources.length > MAX_SOURCES) notices.push(`${label}: only the first ${MAX_SOURCES} changed files were followed.`);
  let truncated = false;
  while (queue.length) {
    const item = queue.shift();
    const incoming = reverse.get(item.path) || [];
    if (item.chain.length >= MAX_DEPTH) {
      if (incoming.some((edge) => !found.has(edge.path))) truncated = true;
      continue;
    }
    for (const edge of incoming) {
      if (found.has(edge.path)) continue;
      if (found.size >= MAX_NODES) { truncated = true; break; }
      const next = { path: edge.path, source: item.source, chain: [...item.chain, edge], revision };
      found.set(edge.path, next);
      queue.push(next);
    }
  }
  if (truncated) notices.push(`${label}: impact traversal was limited to ${MAX_DEPTH} dependency levels and ${MAX_NODES} files.`);
  const components = [];
  let omittedComponents = 0;
  const addComponent = (component) => {
    if (components.length < MAX_COMPONENTS) components.push(component);
    else omittedComponents++;
  };
  for (const item of found.values()) {
    if (likelyTest(item.path)) continue;
    const declarations = declarationsByFile.get(item.path) || [];
    for (const declaration of declarations) {
      addComponent({ ...item, line: declaration.line, name: declaration.name, kind: `Angular ${declaration.kind}` });
    }
    if (!declarations.length && /\.(?:jsx|tsx)$/i.test(item.path)) {
      addComponent({ ...item, line: 1, name: item.path, kind: 'JSX/TSX component candidate' });
    }
  }
  if (omittedComponents) notices.push(`${label}: ${omittedComponents} component candidate(s) beyond the ${MAX_COMPONENTS}-result limit were omitted.`);
  const routes = [];
  const tsFile = [...project.contents.keys()].find((file) => TYPESCRIPT.test(file));
  if (tsFile && [...project.contents.values()].some((content) => content.includes('@angular/router'))) {
    const result = await angularRoutes(cwd, { rev: revision, path: tsFile, content: project.contents.get(tsFile) });
    notices.push(...result.notices.map((notice) => `${label} routes: ${notice}`));
    const seen = new Set();
    function walk(items, parent = '') {
      for (const route of items) {
        const joined = [parent, route.routePath].filter(Boolean).join('/');
        const affected = [route.component?.path, ...route.guards.map((guard) => guard.path), route.path]
          .map((file) => found.get(file)).find(Boolean);
        const key = JSON.stringify([route.path, route.line, joined]);
        if (affected && !seen.has(key)) {
          seen.add(key);
          if (routes.length < MAX_ROUTES) routes.push({
            path: route.path, line: route.line, name: joined || '/', component: route.component?.label || null,
            source: affected.source, chain: affected.chain, revision, via: affected.path,
          });
        }
        walk(route.children, joined);
      }
    }
    for (const group of result.groups) walk(group.routes);
    if (seen.size > MAX_ROUTES) notices.push(`${label}: only the first ${MAX_ROUTES} affected route candidates are shown.`);
  }
  return { files: [...found.values()], components, routes };
}

export async function prImpactMap(cwd, p) {
  if (typeof p.head !== 'string' || !SHA.test(p.head) || typeof p.base !== 'string' || !SHA.test(p.base)) {
    throw new Error('Exact PR head and base commit IDs are required');
  }
  const [head, base] = await Promise.all([
    gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${p.head}^{commit}`]),
    gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${p.base}^{commit}`]),
  ]);
  if (head !== p.head || base !== p.base) throw new Error('The PR revisions could not be verified');
  const mergeBase = await gitOut(cwd, ['merge-base', base, head]);
  if (!SHA.test(mergeBase)) throw new Error('Git returned an invalid merge base');
  const changed = parseNameStatusZ((await git(cwd, ['diff', '--name-status', '-z', '-M', mergeBase, head, '--'], { maxBuffer: 16 * 1024 * 1024 })).stdout);
  const notices = [];
  const headSources = changed.filter((file) => file.status !== 'D' && SCANNABLE.test(file.path)).map((file) => file.path);
  const oldSources = changed.filter((file) => (file.status === 'D' || file.status === 'R') && SCANNABLE.test(file.oldPath || file.path)).map((file) => file.oldPath || file.path);
  const unsupported = changed.filter((file) => !SCANNABLE.test(file.path) && !likelyTest(file.path));
  if (unsupported.length) notices.push(`${unsupported.length} changed file(s) have unsupported types and are not followed by impact analysis.`);
  const [current, previous, suggestions] = await Promise.all([
    graphAt(cwd, head, headSources, 'PR head', notices),
    graphAt(cwd, mergeBase, oldSources, 'Base (deleted or renamed files)', notices),
    suggestPrTests(cwd, head, base),
  ]);
  if (suggestions.warning) notices.push(suggestions.warning);
  const graphs = [current, previous].filter(Boolean);
  const uniqueNotices = [...new Set(notices)];
  if (uniqueNotices.length > MAX_NOTICES) {
    uniqueNotices.splice(MAX_NOTICES, uniqueNotices.length - MAX_NOTICES, `Additional limitations beyond the first ${MAX_NOTICES} were omitted.`);
  }
  return {
    head, base, mergeBase,
    importers: graphs.flatMap((graph) => graph.files.filter((item) => item.chain.length)),
    components: graphs.flatMap((graph) => graph.components),
    routes: graphs.flatMap((graph) => graph.routes),
    tests: [
      ...graphs.flatMap((graph) => graph.files.filter((item) => likelyTest(item.path)).map((item) => ({ ...item, reason: item.chain.length ? 'imports affected code' : 'changed in PR' }))),
      ...suggestions.tests.filter((item) => !graphs.some((graph) => graph.files.some((file) => file.revision === head && file.path === item.path)))
        .map((item) => ({
          ...item, revision: head, chain: [],
          source: item.reason === 'changed in PR' ? item.path
            : changed.find((file) => file.status !== 'D' && !likelyTest(file.path) && testStem(file.path) === testStem(item.path))?.path || null,
        })),
    ],
    notices: uniqueNotices,
  };
}
