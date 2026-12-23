import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { git, gitOut, safeRef } from './git.js';

function isWithin(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function signatures(text, fileName) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  if (source.parseDiagnostics.length) throw new Error('Cannot compare API signatures: the file has syntax errors');
  const exports = new Map();
  const aliases = new Map();
  let reexports = false;
  for (const node of source.statements) {
    if (!ts.isExportDeclaration(node)) continue;
    if (node.moduleSpecifier || !node.exportClause || !ts.isNamedExports(node.exportClause)) {
      reexports = true;
      continue;
    }
    for (const element of node.exportClause.elements) {
      const local = (element.propertyName || element.name).text;
      const list = aliases.get(local) || [];
      list.push(element.name.text);
      aliases.set(local, list);
    }
  }
  const has = (node, kind) => node.modifiers?.some((m) => m.kind === kind);
  const signature = (node) => {
    const end = node.body ? node.body.getStart(source) : node.end;
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text.slice(node.getStart(source), end));
    const tokens = [];
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) tokens.push(scanner.getTokenText());
    return tokens.join(' ');
  };
  const add = (name, value) => {
    const list = exports.get(name) || [];
    list.push(value);
    exports.set(name, list);
  };
  for (const node of source.statements) {
    if (!ts.isFunctionDeclaration(node) && !ts.isClassDeclaration(node) && !ts.isInterfaceDeclaration(node)) continue;
    const local = node.name?.text;
    const names = [...(local ? aliases.get(local) || [] : [])];
    if (has(node, ts.SyntaxKind.ExportKeyword)) names.push(has(node, ts.SyntaxKind.DefaultKeyword) ? 'default' : local);
    for (const name of new Set(names.filter(Boolean))) {
      if (ts.isFunctionDeclaration(node)) {
        add(name, signature(node));
        continue;
      }
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) && !ts.isMethodSignature(member) && !ts.isConstructorDeclaration(member)
          && !ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member)) continue;
        if (has(member, ts.SyntaxKind.PrivateKeyword) || has(member, ts.SyntaxKind.ProtectedKeyword)
          || member.name && ts.isPrivateIdentifier(member.name)) continue;
        const memberName = ts.isConstructorDeclaration(member) ? 'constructor' : member.name?.getText(source);
        if (memberName) add(`${name}.${memberName}`, signature(member));
      }
    }
  }
  return { exports, reexports };
}

export async function apiChanges(cwd, p) {
  if (typeof p.path !== 'string' || path.isAbsolute(p.path) || !/\.(?:ts|tsx)$/i.test(p.path) || p.path.includes('\0')) {
    throw new Error('API comparison currently supports TypeScript files only');
  }
  const root = await fs.realpath(cwd);
  const candidate = path.resolve(root, p.path);
  if (!isWithin(root, candidate)) throw new Error('File must be inside the repository');
  const relative = path.relative(root, candidate).split(path.sep).join('/');
  let bytes;
  let revision = null;
  if (p.rev && p.rev !== 'WORKTREE') {
    const ref = safeRef(p.rev, 'revision');
    revision = await gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    const blob = await git(cwd, ['cat-file', 'blob', `${revision}:${relative}`], { allowFail: true, buffer: true });
    if (blob.code !== 0) throw new Error('File is not present at the selected revision');
    bytes = blob.stdout;
  } else {
    const file = await fs.realpath(candidate);
    if (!isWithin(root, file) || path.relative(candidate, file) !== '') throw new Error('API comparison cannot analyze symlinked files or files outside the repository');
    bytes = await fs.readFile(file);
  }
  if (bytes.length > 2 * 1024 * 1024) throw new Error('File is too large to compare');
  const current = bytes.toString('utf8');
  if (p.content !== current) throw new Error('File changed since it was displayed; reopen it and try again');
  const ref = safeRef(p.base || 'HEAD', 'base revision');
  const sha = await gitOut(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  const old = await git(cwd, ['cat-file', 'blob', `${sha}:${relative}`], { allowFail: true, buffer: true });
  if (old.code !== 0) throw new Error('File is not present at the selected baseline revision');
  if (old.stdout.length > 2 * 1024 * 1024) throw new Error('Baseline file is too large to compare');
  const before = signatures(old.stdout.toString('utf8'), relative);
  const after = signatures(current, relative);
  const changes = [];
  for (const [name, values] of before.exports) {
    if (!after.exports.has(name)) changes.push({ name, kind: 'removed' });
    else if (values.slice().sort().join('\n') !== after.exports.get(name).slice().sort().join('\n')) changes.push({ name, kind: 'changed' });
  }
  for (const name of after.exports.keys()) if (!before.exports.has(name)) changes.push({ name, kind: 'added' });
  return { base: sha, revision, changes: changes.sort((a, b) => a.name.localeCompare(b.name)), reexports: before.reexports || after.reexports };
}
