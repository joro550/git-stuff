import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { git, gitOut, safeRef } from './git.js';
import { parseLsTree } from './parsers.js';

const MAX_FILES = 500;
const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 12 * 1024 * 1024;
const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const ANGULAR = /\.(?:[cm]?ts|html)$/i;

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function projectFiles(cwd, revision, selected, matches) {
  const root = await fs.realpath(cwd);
  const notices = [];
  let entries;
  let resolved = 'WORKTREE';
  if (!revision || revision === 'WORKTREE') {
    const out = await gitOut(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 16 * 1024 * 1024 });
    entries = [...new Set(out.split('\0').filter(Boolean))].map((name) => ({ name }));
  } else {
    resolved = await gitOut(root, ['rev-parse', '--verify', '--end-of-options', `${safeRef(revision)}^{commit}`]);
    const out = await gitOut(root, ['ls-tree', '-r', '-z', '-l', resolved], { maxBuffer: 16 * 1024 * 1024 });
    entries = parseLsTree(out).filter((entry) => entry.type === 'blob' && /^100/.test(entry.mode));
  }
  const allPaths = new Set(entries.map((entry) => entry.name));
  if (!allPaths.has(selected)) throw new Error('The selected file is not available at this revision');
  const candidates = entries.filter((entry) => matches.test(entry.name));
  const selectedDir = path.posix.dirname(selected);
  candidates.sort((a, b) => Number(b.name === selected) - Number(a.name === selected)
    || Number(path.posix.dirname(b.name) === selectedDir) - Number(path.posix.dirname(a.name) === selectedDir)
    || a.name.localeCompare(b.name));
  if (candidates.length > MAX_FILES) notices.push(`Only ${MAX_FILES} of ${candidates.length} supported files were scanned.`);
  const chosen = [];
  let bytes = 0;
  let skipped = 0;
  for (const entry of candidates.slice(0, MAX_FILES)) {
    if (resolved === 'WORKTREE') {
      try {
        const absolute = path.resolve(root, entry.name);
        if (!inside(root, absolute)) { skipped++; continue; }
        const stat = await fs.lstat(absolute);
        if (!stat.isFile() || stat.size > MAX_FILE || bytes + stat.size > MAX_TOTAL || !inside(root, await fs.realpath(absolute))) { skipped++; continue; }
        const content = await fs.readFile(absolute);
        if (content.length > MAX_FILE || bytes + content.length > MAX_TOTAL) { skipped++; continue; }
        bytes += content.length;
        chosen.push({ ...entry, content: content.toString('utf8') });
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        skipped++;
      }
    } else {
      if (entry.size > MAX_FILE || bytes + entry.size > MAX_TOTAL) { skipped++; continue; }
      bytes += entry.size;
      chosen.push(entry);
    }
  }
  if (skipped) notices.push(`${skipped} file(s) were unavailable, unsafe, too large or exceeded the size limit.`);
  if (resolved !== 'WORKTREE' && chosen.length) {
    const input = chosen.map((entry) => entry.sha).join('\n') + '\n';
    const data = (await git(root, ['cat-file', '--batch'], { input, buffer: true, maxBuffer: MAX_TOTAL + 1024 * 1024 })).stdout;
    let offset = 0;
    for (const entry of chosen) {
      const end = data.indexOf(10, offset);
      if (end < 0) throw new Error('Git returned an incomplete blob batch');
      const header = data.subarray(offset, end).toString('utf8');
      const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
      if (!match || match[1] !== entry.sha || +match[2] !== entry.size) throw new Error('Git returned an invalid blob batch');
      offset = end + 1;
      if (offset + entry.size >= data.length || data[offset + entry.size] !== 10) throw new Error('Git returned an incomplete blob');
      entry.content = data.subarray(offset, offset + entry.size).toString('utf8');
      offset += entry.size + 1;
    }
  }
  const contents = new Map(chosen.map((entry) => [entry.name, entry.content]));
  if (!contents.has(selected)) throw new Error('The selected file could not be scanned; it may be too large or a symlink');
  return { contents, allPaths, notices, revision: resolved };
}

export function relativeImport(file, specifier, files) {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  const stem = base.replace(/\.(?:mjs|cjs|js|jsx)$/i, '');
  const candidates = [base, ...[stem, base].flatMap((name) => ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js'].map((suffix) => name + suffix))];
  return candidates.find((candidate) => files.has(candidate)) || null;
}

function findCycles(edges) {
  const state = new Map();
  const stack = [];
  const cycles = [];
  function visit(file) {
    if (cycles.length >= 30) return;
    state.set(file, 1);
    stack.push(file);
    for (const next of edges.get(file) || []) {
      if (state.get(next) === 1) cycles.push([...stack.slice(stack.indexOf(next)), next]);
      else if (!state.has(next)) visit(next);
      if (cycles.length >= 30) break;
    }
    stack.pop();
    state.set(file, 2);
  }
  for (const file of edges.keys()) if (!state.has(file)) visit(file);
  return cycles;
}

export async function dependencyGraph(cwd, p) {
  if (typeof p.path !== 'string' || !CODE.test(p.path)) throw new Error('Select a JavaScript or TypeScript file');
  if (p.paths != null && (!Array.isArray(p.paths) || p.paths.length > 20 || p.paths.some((file) => typeof file !== 'string' || !file))) {
    throw new Error('Dependency summary accepts at most 20 file paths');
  }
  const project = await projectFiles(cwd, p.rev, p.path, CODE);
  if (typeof p.content !== 'string' || project.contents.get(p.path) !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const edges = new Map();
  let unresolved = 0;
  for (const [file, text] of project.contents) {
    const deps = new Set();
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    for (const item of imports) {
      if (!item.fileName.startsWith('.')) continue;
      const target = relativeImport(file, item.fileName, project.contents);
      if (target) deps.add(target);
      else unresolved++;
    }
    edges.set(file, [...deps].sort());
  }
  const cycles = findCycles(edges);
  const requested = Array.isArray(p.paths) ? [...new Set(p.paths)].slice(0, 20) : [p.path];
  return {
    revision: project.revision, notices: project.notices, unresolved,
    imports: edges.get(p.path), importers: [...edges].filter(([, values]) => values.includes(p.path)).map(([file]) => file),
    cycles,
    files: requested.map((file) => ({
      path: file, scanned: edges.has(file),
      importers: edges.has(file) ? [...edges].filter(([, values]) => values.includes(file)).length : null,
      cycles: edges.has(file) ? cycles.filter((cycle) => cycle.includes(file)).length : null,
    })),
  };
}

function property(object, name) {
  return object.properties.find((item) => ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === name)?.initializer;
}

function textValue(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

function related(file, relative) {
  if (typeof relative !== 'string' || !relative || relative.startsWith('/')) return null;
  const result = path.posix.normalize(path.posix.join(path.posix.dirname(file), relative));
  return result === '..' || result.startsWith('../') ? null : result;
}

export function angularDeclarations(file, text, notices) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const aliases = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== '@angular/core') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) aliases.set(item.name.text, item.propertyName?.text || item.name.text);
    }
  }
  const output = [];
  function walk(node) {
    if (ts.isClassDeclaration(node)) {
      for (const decorator of ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : []) {
        const call = decorator.expression;
        if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
        const kind = aliases.get(call.expression.text);
        if (!['Component', 'Directive', 'Pipe'].includes(kind)) continue;
        const object = call.arguments[0];
        if (!object || !ts.isObjectLiteralExpression(object)) {
          notices.push(`${file}: ${kind} metadata is not a static object; declaration was not scanned.`);
          continue;
        }
        const selector = textValue(property(object, kind === 'Pipe' ? 'name' : 'selector'));
        const templateNode = property(object, 'template');
        const template = textValue(templateNode);
        const templateUrl = textValue(property(object, 'templateUrl'));
        const style = textValue(property(object, 'styleUrl'));
        const stylesNode = property(object, 'styleUrls');
        const styles = stylesNode && ts.isArrayLiteralExpression(stylesNode) ? stylesNode.elements.map(textValue).filter(Boolean) : [];
        if (!selector) notices.push(`${file}: ${kind} selector/name is not a static string.`);
        if (templateNode && template == null) notices.push(`${file}: dynamic inline template was not scanned.`);
        if (property(object, 'templateUrl') && templateUrl == null) notices.push(`${file}: dynamic template URL was not scanned.`);
        output.push({
          path: file, name: node.name?.text || '(anonymous)', kind, selector,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          template, templateLine: templateNode ? source.getLineAndCharacterOfPosition(templateNode.getStart(source)).line + 1 : null,
          hasInlineStyles: !!property(object, 'styles'),
          templatePath: related(file, templateUrl), styles: [style, ...styles].filter(Boolean).map((value) => related(file, value)).filter(Boolean),
        });
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
  return output;
}

function selectorMatches(selector, tag, attributes) {
  const match = /^([a-z][\w-]*)?(?:\.([\w-]+)|\[([\w-]+)\])?$/i.exec(selector);
  if (!match || !(match[1] || match[2] || match[3])) return null;
  if (match[1] && match[1].toLowerCase() !== tag.toLowerCase()) return false;
  if (match[2]) {
    const classes = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    if (!(classes?.[1] || classes?.[2] || '').split(/\s+/).includes(match[2])) return false;
  }
  if (match[3]) {
    const names = [...attributes.matchAll(/(?:^|\s)(?:\[\(?([\w-]+)\)?\]|\*?([\w-]+))/g)].map((item) => item[1] || item[2]);
    if (!names.includes(match[3])) return false;
  }
  return true;
}

export async function angularExplorer(cwd, p) {
  if (typeof p.path !== 'string' || !ANGULAR.test(p.path)) throw new Error('Select an Angular TypeScript file or HTML template');
  const project = await projectFiles(cwd, p.rev, p.path, ANGULAR);
  if (typeof p.content !== 'string' || project.contents.get(p.path) !== p.content) throw new Error('The selected file changed; reopen it before analyzing');
  const declarationsFound = [];
  const templates = [];
  for (const [file, content] of project.contents) {
    if (/\.html$/i.test(file)) templates.push({ path: file, content, line: 1 });
    else {
      const found = angularDeclarations(file, content, project.notices);
      declarationsFound.push(...found);
      for (const item of found) if (item.template != null) templates.push({ path: file, content: item.template, line: item.templateLine });
    }
  }
  let targets = declarationsFound.filter((item) => item.path === p.path || item.templatePath === p.path);
  if (!targets.length) throw new Error('No statically declared Angular component, directive or pipe was found for this file in the scanned files');
  if (targets.length > 20) {
    project.notices.push('Only the first 20 Angular declarations in the selected file were analyzed.');
    targets = targets.slice(0, 20);
  }
  const usage = [];
  const unsupported = new Set();
  let truncated = false;
  scan: for (const target of targets) {
    const selectors = target.kind === 'Pipe' ? [] : (target.selector || '').split(',').map((item) => item.trim()).filter(Boolean);
    for (const selector of selectors) if (selectorMatches(selector, '_validation', '') === null) unsupported.add(selector);
    for (const template of templates) {
      if (target.kind === 'Pipe' && target.selector) {
        for (const match of template.content.matchAll(/(?<!\|)\|(?!\|)\s*([A-Za-z_$][\w$]*)/g)) {
          if (match[1] === target.selector) {
            usage.push({ name: target.name, path: template.path, line: template.line + template.content.slice(0, match.index).split('\n').length - 1 });
            if (usage.length > 1000) { truncated = true; break scan; }
          }
        }
      } else {
        for (const match of template.content.matchAll(/<([a-z][\w:-]*)(\s[^<>]*?)?\s*\/?>/gi)) {
          for (const selector of selectors) {
            const result = selectorMatches(selector, match[1], match[2] || '');
            if (result) {
              usage.push({ name: target.name, path: template.path, line: template.line + template.content.slice(0, match.index).split('\n').length - 1 });
              if (usage.length > 1000) { truncated = true; break scan; }
            }
          }
        }
      }
    }
  }
  if (unsupported.size) project.notices.push(`Unsupported complex selectors: ${[...unsupported].join(', ')}`);
  const unique = [...new Map(usage.map((item) => [JSON.stringify(item), item])).values()];
  if (truncated) project.notices.push('Template usage is limited to the first 1,000 matches.');
  return {
    revision: project.revision, notices: project.notices, targets: targets.map(({ template, ...item }) => {
      const dependencies = ts.preProcessFile(project.contents.get(item.path), true, true).importedFiles
        .map((entry) => entry.fileName).filter((name) => name.startsWith('.'));
      const imports = dependencies.map((name) => relativeImport(item.path, name, project.contents));
      return {
        ...item, hasInlineTemplate: template != null,
        templateAvailable: item.templatePath ? project.allPaths.has(item.templatePath) : null,
        styles: item.styles.map((name) => ({ path: name, available: project.allPaths.has(name) })),
        imports: [...new Set(imports.filter(Boolean))], unresolvedImports: imports.filter((name) => !name).length,
      };
    }), usage: unique.slice(0, 1000),
  };
}
