import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import rpc from 'vscode-jsonrpc/node.js';

const require = createRequire(import.meta.url);
const MAX_FILE = 2 * 1024 * 1024;
const MAX_REFERENCES = 3000;
const TIMEOUT = 60000;
const LANGUAGES = {
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact',
  '.py': 'python', '.cs': 'csharp',
};

function isWithin(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function serverFor(language) {
  if (language === 'csharp') return { command: 'csharp-ls', args: ['server', '--stdio'] };
  const pkg = language === 'python' ? 'pyright' : 'typescript-language-server';
  const entry = language === 'python' ? 'langserver.index.js' : 'lib/cli.mjs';
  const root = path.dirname(require.resolve(`${pkg}/package.json`));
  return { command: process.execPath, args: [path.join(root, entry), '--stdio'] };
}

async function locations(result, root) {
  if (result === null) return { references: [], outside: 0, truncated: false };
  if (!Array.isArray(result)) throw new Error('Language server returned an invalid references response');
  const unique = new Map();
  const resolved = new Map();
  let outside = 0;
  let truncated = false;
  for (const location of result) {
    const uri = location.uri || location.targetUri;
    const range = location.range || location.targetSelectionRange;
    if (typeof uri !== 'string' || !range?.start || !Number.isInteger(range.start.line)
      || !Number.isInteger(range.start.character) || range.start.line < 0 || range.start.character < 0) {
      throw new Error('Language server returned an invalid reference location');
    }
    let file;
    try {
      file = fileURLToPath(uri);
    } catch {
      outside++;
      continue;
    }
    if (!isWithin(root, file)) {
      outside++;
      continue;
    }
    if (!resolved.has(file)) {
      try {
        resolved.set(file, isWithin(root, await fs.realpath(file)));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        resolved.set(file, false);
      }
    }
    if (!resolved.get(file)) {
      outside++;
      continue;
    }
    const item = { path: path.relative(root, file).split(path.sep).join('/'), line: range.start.line + 1, column: range.start.character + 1 };
    unique.set(JSON.stringify(item), item);
    if (unique.size > MAX_REFERENCES) {
      truncated = true;
      unique.delete(JSON.stringify(item));
      break;
    }
  }
  const references = [...unique.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
  return { references, outside, truncated };
}

async function waitFor(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function symbolReferences(cwd, p) {
  if (typeof p.path !== 'string' || !p.path || path.isAbsolute(p.path) || p.path.includes('\0')) throw new Error('Invalid file path');
  const root = await fs.realpath(cwd);
  const input = path.resolve(root, p.path);
  if (!isWithin(root, input)) throw new Error('File must be inside the repository');
  const file = await fs.realpath(input);
  if (!isWithin(root, file)) throw new Error('File must be inside the repository');
  const language = LANGUAGES[path.extname(file).toLowerCase()];
  if (!language) throw new Error('References are supported for C#, TypeScript, JavaScript and Python files');
  if (!Number.isInteger(p.line) || p.line < 1 || !Number.isInteger(p.column) || p.column < 1) throw new Error('Invalid symbol position');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('File is not a regular file or is too large');
  const text = await fs.readFile(file, 'utf8');
  if (typeof p.content !== 'string' || p.content !== text) throw new Error('File changed since it was displayed; reopen it and try again');
  const lines = text.split('\n');
  if (p.line > lines.length || p.column > lines[p.line - 1].replace(/\r$/, '').length + 1) throw new Error('Symbol position is outside the file');
  const spec = serverFor(language);
  const child = spawn(spec.command, spec.args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-4000); });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (err) => reject(err.code === 'ENOENT' && language === 'csharp'
      ? new Error('C# references require csharp-ls on PATH and a .NET SDK for the project')
      : err));
  });
  const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(child.stdout), new rpc.StreamMessageWriter(child.stdin));
  let diagnosticsReady;
  const diagnostics = new Promise((resolve) => { diagnosticsReady = resolve; });
  connection.onNotification('textDocument/publishDiagnostics', (params) => {
    try {
      if (path.relative(file, fileURLToPath(params.uri)) === '') diagnosticsReady();
    } catch (err) {
      console.warn(`Invalid language server diagnostic URI: ${err.message}`);
    }
  });
  connection.onRequest('workspace/configuration', (params) => (params?.items || []).map(() => null));
  connection.onRequest('client/registerCapability', () => null);
  connection.onRequest('client/unregisterCapability', () => null);
  connection.onRequest('window/workDoneProgress/create', () => null);
  connection.listen();
  let timer;
  const failure = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Language server timed out while finding references')), TIMEOUT);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Language server exited unexpectedly (${code})${stderr ? `: ${stderr}` : ''}`)));
  });
  const uri = pathToFileURL(file).href;
  const closed = new Promise((resolve) => child.once('close', resolve));
  let initialized = false;
  let scope = '';
  try {
    return await Promise.race([failure, (async () => {
      const init = await connection.sendRequest('initialize', {
        processId: process.pid, rootUri: pathToFileURL(root).href,
        capabilities: { general: { positionEncodings: ['utf-16'] }, workspace: { configuration: true }, window: { workDoneProgress: true } },
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: path.basename(root) }],
      });
      if (init?.capabilities?.positionEncoding && init.capabilities.positionEncoding !== 'utf-16') throw new Error('Language server does not support UTF-16 positions');
      if (!init?.capabilities?.referencesProvider) throw new Error('Language server does not support finding references');
      await connection.sendNotification('initialized', {});
      initialized = true;
      await connection.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: language, version: 1, text } });
      if (language === 'python') await diagnostics;
      else if (language !== 'csharp') {
        const info = await connection.sendRequest('workspace/executeCommand', {
          command: 'typescript.tsserverRequest', arguments: ['projectInfo', { file: uri, needFileNameList: true }],
        });
        if (!info?.success || info.body?.languageServiceDisabled) throw new Error('TypeScript project could not be initialized');
        if (!info.body?.configFileName || info.body.configFileName.includes('inferredProject')) {
          scope = 'No TypeScript project configuration was found; results may not include other files.';
        }
      }
      const result = await connection.sendRequest('textDocument/references', {
        textDocument: { uri }, position: { line: p.line - 1, character: p.column - 1 }, context: { includeDeclaration: false },
      });
      if (await fs.readFile(file, 'utf8') !== text) throw new Error('File changed during analysis; reopen it and try again');
      return { ...(await locations(result, root)), language, scope };
    })()]);
  } finally {
    clearTimeout(timer);
    if (initialized && child.exitCode === null) {
      try {
        await waitFor(connection.sendRequest('shutdown'), 2000);
        await connection.sendNotification('exit');
      } catch (err) {
        console.warn(`Language server shutdown failed: ${err.message}`);
      }
    }
    if (child.exitCode === null) {
      await waitFor(closed, 2000);
    }
    if (child.exitCode === null) child.kill();
    await closed;
    connection.dispose();
  }
}
