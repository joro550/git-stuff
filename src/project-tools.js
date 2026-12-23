import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const MAX_OUTPUT = 1024 * 1024;
const TIMEOUT = 120000;

export async function resolveNodeScript(cwd, name) {
  if (typeof name !== 'string' || path.isAbsolute(name) || !/\.(?:cjs|mjs|js)$/i.test(name) || name.includes('\0')) {
    throw new Error('Choose a repository-relative JavaScript file (.js, .mjs or .cjs)');
  }
  const root = await fs.realpath(cwd);
  const inside = (file) => {
    const relative = path.relative(root, file);
    return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const candidate = path.resolve(root, name);
  if (!inside(candidate)) throw new Error('JavaScript file must be inside the repository');
  const file = await fs.realpath(candidate);
  if (!inside(file) || !(await fs.stat(file)).isFile()) throw new Error('JavaScript file must be inside the repository');
  return { root, file };
}

export function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let reason = null;
    function stop(why) {
      if (reason) return;
      reason = why;
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const collect = (target) => (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) stop('Output exceeded 1 MiB');
      else target.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    const timer = setTimeout(() => stop('Timed out after 120 seconds'), TIMEOUT);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, reason, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

export async function runProjectTests(cwd, p) {
  if (typeof p.command !== 'string' || !p.command.trim() || p.command.length > 8000 || p.command.includes('\0')) {
    throw new Error('Enter a test command of at most 8,000 characters');
  }
  return run(p.command, [], { cwd, shell: true, env: { ...process.env, CI: 'true' } });
}

const ACCESSIBILITY_RULES = new Set([
  'alt-text', 'button-has-type', 'click-events-have-key-events', 'elements-content',
  'interactive-supports-focus', 'label-has-associated-control', 'mouse-events-have-key-events',
  'no-autofocus', 'no-positive-tabindex', 'role-has-required-aria', 'table-scope', 'valid-aria',
]);

function isAccessibilityRule(rule) {
  if (typeof rule !== 'string') return false;
  if (rule.startsWith('jsx-a11y/')) return true;
  const prefix = '@angular-eslint/template/';
  if (!rule.startsWith(prefix)) return false;
  const name = rule.slice(prefix.length);
  return name.startsWith('accessibility-') || ACCESSIBILITY_RULES.has(name);
}

function isEnabled(value) {
  const severity = Array.isArray(value) ? value[0] : value;
  return severity === 1 || severity === 2 || severity === 'warn' || severity === 'error';
}

function requireSuccess(result, description) {
  if (result.reason) throw new Error(`${description}: ${result.reason}`);
  if (result.code !== 0) throw new Error(`${description}: ${(result.stderr || result.stdout || `exit code ${result.code}`).trim().slice(0, 4000)}`);
}

export async function angularAccessibility(cwd, p) {
  if (typeof p.path !== 'string' || !/\.(html|ts)$/i.test(p.path) || typeof p.content !== 'string') throw new Error('Select an Angular template or TypeScript file');
  const root = await fs.realpath(cwd);
  const absolute = path.resolve(root, p.path);
  const inside = (file) => {
    const rel = path.relative(root, file);
    return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  if (!inside(absolute) || !inside(await fs.realpath(absolute))) throw new Error('File must be inside the repository');
  if (await fs.readFile(absolute, 'utf8') !== p.content) throw new Error('The local file changed; reopen it before linting');
  let eslint;
  try {
    eslint = createRequire(absolute).resolve('eslint/bin/eslint.js');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' && err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
    throw new Error('Install ESLint and configure Angular accessibility rules in this project');
  }
  if (!inside(await fs.realpath(eslint))) throw new Error('ESLint must be installed inside the repository');
  const options = { cwd: root, env: { ...process.env, CI: 'true' } };
  const config = await run(process.execPath, [eslint, '--print-config', absolute], options);
  requireSuccess(config, 'Could not load ESLint configuration');
  let parsed;
  try { parsed = JSON.parse(config.stdout); } catch { throw new Error('ESLint returned invalid configuration JSON'); }
  const rules = Object.entries(parsed?.rules || {}).filter(([rule, setting]) => isAccessibilityRule(rule) && isEnabled(setting)).map(([rule]) => rule);
  if (!rules.length) throw new Error('No supported accessibility rules are enabled for this file in the project ESLint configuration');
  const result = await run(process.execPath, [eslint, '--format', 'json', '--', absolute], options);
  if (result.reason || (result.code !== 0 && result.code !== 1)) requireSuccess(result, 'ESLint failed');
  let reports;
  try { reports = JSON.parse(result.stdout); } catch { throw new Error(`ESLint returned invalid results: ${result.stderr.trim().slice(0, 2000)}`); }
  if (!Array.isArray(reports) || reports.length !== 1 || !Array.isArray(reports[0].messages)) throw new Error('ESLint returned invalid results');
  const fatal = reports[0].messages.filter((message) => message.fatal);
  if (fatal.length) throw new Error(`ESLint could not analyze the file: ${fatal.map((message) => message.message).join('; ')}`);
  const general = reports[0].messages.filter((message) => message.ruleId == null).map((message) => message.message);
  if (general.some((message) => /ignored/i.test(message))) throw new Error(`ESLint did not analyze this file: ${general.join('; ')}`);
  return {
    rules,
    warning: [result.stderr.trim(), ...general].filter(Boolean).join('\n'),
    diagnostics: reports[0].messages.filter((message) => isAccessibilityRule(message.ruleId))
      .map((message) => ({ rule: message.ruleId, message: message.message, severity: message.severity, line: message.line, column: message.column })),
  };
}
