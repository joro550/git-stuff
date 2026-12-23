import ts from 'typescript';
import { projectFiles, relativeImport } from './project-explorer.js';

const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/i;
const MAX_ROUTES = 1000;
const MAX_DEPTH = 12;

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

function field(object, name) {
  return object.properties.find((item) => ts.isPropertyAssignment(item)
    && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === name)?.initializer;
}

function string(node) {
  node = unwrap(node);
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

function describe(node, source) {
  return node ? node.getText(source).slice(0, 500) : null;
}

function location(file, source, node) {
  return { path: file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 };
}

function importsFor(source, file, contents) {
  const bindings = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const spec = statement.moduleSpecifier.text;
    const target = relativeImport(file, spec, contents);
    const clause = statement.importClause;
    if (clause?.name) bindings.set(clause.name.text, { target, exported: 'default', spec });
    const named = clause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const item of named.elements) bindings.set(item.name.text, { target, exported: item.propertyName?.text || item.name.text, spec });
    } else if (named && ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, { target, exported: '*', spec });
    }
  }
  return bindings;
}

function lazyImport(node) {
  let module = null;
  let exported = null;
  function visit(item) {
    if (ts.isCallExpression(item) && item.expression.kind === ts.SyntaxKind.ImportKeyword && item.arguments.length === 1) {
      module = string(item.arguments[0]);
    }
    if (ts.isCallExpression(item) && ts.isPropertyAccessExpression(item.expression) && item.expression.name.text === 'then') {
      const callback = item.arguments[0];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
        && ts.isPropertyAccessExpression(callback.body)) exported = callback.body.name.text;
    }
    ts.forEachChild(item, visit);
  }
  if (node) visit(node);
  return { module, exported };
}

export async function angularRoutes(cwd, p) {
  if (typeof p.path !== 'string' || !TYPESCRIPT.test(p.path)) throw new Error('Select a TypeScript file to scan Angular routes');
  const project = await projectFiles(cwd, p.rev, p.path, TYPESCRIPT);
  if (typeof p.content !== 'string' || project.contents.get(p.path) !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const files = new Map();
  const roots = [];
  const rootIds = new Set();
  for (const [file, text] of project.contents) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const bindings = importsFor(source, file, project.contents);
    const vars = new Map();
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) vars.set(declaration.name.text, declaration);
      }
    }
    files.set(file, { source, bindings, vars });
  }
  const notices = [...project.notices];
  const addNotice = (message) => { if (!notices.includes(message) && notices.length < 100) notices.push(message); };
  function resolveArray(file, node, seen = new Set()) {
    node = unwrap(node);
    if (!node) return null;
    if (ts.isArrayLiteralExpression(node)) return { file, node };
    if (!ts.isIdentifier(node)) return null;
    const id = `${file}:${node.text}`;
    if (seen.has(id)) return null;
    seen.add(id);
    const info = files.get(file);
    const declaration = info?.vars.get(node.text);
    if (declaration) return resolveArray(file, declaration.initializer, seen);
    const binding = info?.bindings.get(node.text);
    if (!binding?.target || !files.has(binding.target)) return null;
    const imported = files.get(binding.target).vars.get(binding.exported);
    return imported ? resolveArray(binding.target, imported.initializer, seen) : null;
  }
  function addRoot(file, node) {
    const resolved = resolveArray(file, node);
    if (!resolved) { addNotice(`${file}: a route array could not be resolved statically.`); return; }
    const id = `${resolved.file}:${resolved.node.pos}`;
    if (!rootIds.has(id)) { rootIds.add(id); roots.push(resolved); }
  }
  for (const [file, info] of files) {
    for (const declaration of info.vars.values()) {
      const type = declaration.type;
      const typeName = type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : null;
      if (info.bindings.get(typeName)?.spec === '@angular/router' && info.bindings.get(typeName)?.exported === 'Routes') addRoot(file, declaration.initializer);
    }
    function walk(node) {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const expr = node.expression;
        const binding = ts.isIdentifier(expr) ? info.bindings.get(expr.text) : null;
        const isProvide = binding?.spec === '@angular/router' && binding.exported === 'provideRouter';
        const owner = ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) ? info.bindings.get(expr.expression.text) : null;
        const isModule = owner?.spec === '@angular/router' && owner.exported === 'RouterModule'
          && ['forRoot', 'forChild'].includes(expr.name.text);
        if (isProvide || isModule) addRoot(file, node.arguments[0]);
      }
      ts.forEachChild(node, walk);
    }
    walk(info.source);
  }
  let count = 0;
  function reference(file, node) {
    node = unwrap(node);
    if (!node) return null;
    const info = files.get(file);
    const label = describe(node, info.source);
    if (!ts.isIdentifier(node)) return { label };
    const binding = info.bindings.get(node.text);
    const targetFile = binding?.target || (!binding ? file : null);
    const target = files.get(targetFile);
    if (!target) return { label };
    const name = binding?.exported || node.text;
    const found = target.source.statements.find((item) =>
      (ts.isClassDeclaration(item) || ts.isFunctionDeclaration(item)) && item.name?.text === name
      || ts.isVariableStatement(item) && item.declarationList.declarations.some((decl) => ts.isIdentifier(decl.name) && decl.name.text === name));
    return found ? { label, ...location(targetFile, target.source, found) } : { label };
  }
  function parseRoutes(file, array, seen, depth) {
    const id = `${file}:${array.pos}`;
    if (seen.has(id)) { addNotice(`${file}: cyclic route-array reference omitted.`); return []; }
    if (depth > MAX_DEPTH) { addNotice(`Route nesting is limited to ${MAX_DEPTH} levels.`); return []; }
    const nextSeen = new Set(seen).add(id);
    const info = files.get(file);
    const result = [];
    for (const raw of array.elements) {
      if (count >= MAX_ROUTES) { addNotice(`Route results are limited to ${MAX_ROUTES} entries.`); break; }
      if (ts.isSpreadElement(raw)) {
        const spread = resolveArray(file, raw.expression);
        if (spread) result.push(...parseRoutes(spread.file, spread.node, nextSeen, depth));
        else addNotice(`${file}: a spread route array could not be resolved.`);
        continue;
      }
      const item = unwrap(raw);
      if (!ts.isObjectLiteralExpression(item)) { addNotice(`${file}: a dynamic route entry was omitted.`); continue; }
      count++;
      const pathNode = field(item, 'path');
      const routePath = string(pathNode);
      const matcher = field(item, 'matcher');
      if (pathNode && routePath == null) addNotice(`${file}: a dynamic route path could not be evaluated.`);
      const guards = [];
      for (const kind of ['canActivate', 'canActivateChild', 'canDeactivate', 'canMatch', 'canLoad']) {
        const value = unwrap(field(item, kind));
        if (!value) continue;
        if (!ts.isArrayLiteralExpression(value)) { guards.push({ kind, label: describe(value, info.source) }); continue; }
        for (const guard of value.elements) guards.push({ kind, ...reference(file, guard) });
      }
      const childrenNode = field(item, 'children');
      const childArray = childrenNode && resolveArray(file, childrenNode);
      if (childrenNode && !childArray) addNotice(`${file}: a children route array could not be resolved.`);
      let children = childArray ? parseRoutes(childArray.file, childArray.node, nextSeen, depth + 1) : [];
      const lazy = field(item, 'loadChildren');
      const lazyComponent = field(item, 'loadComponent');
      let lazyLabel = describe(lazy || lazyComponent, info.source);
      if (lazy) {
        const { module, exported } = lazyImport(lazy);
        const target = module && relativeImport(file, module, project.contents);
        const declaration = target && exported && files.get(target)?.vars.get(exported);
        const lazyArray = declaration && resolveArray(target, declaration.initializer);
        if (lazyArray) children = [...children, ...parseRoutes(lazyArray.file, lazyArray.node, nextSeen, depth + 1)];
        else addNotice(`${file}: lazy routes ${module || lazyLabel || '(dynamic)'} could not be expanded.`);
      }
      let component = reference(file, field(item, 'component'));
      if (lazyComponent) {
        const imported = lazyImport(lazyComponent);
        const target = imported.module && relativeImport(file, imported.module, project.contents);
        component = { label: imported.exported || lazyLabel, ...(target ? { path: target, line: 1 } : {}) };
      }
      result.push({
        ...location(file, info.source, item), routePath: routePath ?? (matcher ? '[matcher]' : '[dynamic or missing path]'),
        component, redirect: describe(field(item, 'redirectTo'), info.source), guards, lazy: lazyLabel, children,
      });
    }
    return result;
  }
  const groups = roots.map(({ file, node }) => ({
    ...location(file, files.get(file).source, node), routes: parseRoutes(file, node, new Set(), 0),
  }));
  if (!groups.length) notices.push('No statically recognizable Angular route arrays were found in the scanned files.');
  return { revision: project.revision, groups, notices };
}
