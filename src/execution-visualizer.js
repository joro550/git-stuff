import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sessions = new Map();
const MAX_LOG = 128 * 1024;
const LIFETIME = 5 * 60 * 1000;

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function append(session, chunk) {
  const value = chunk.toString('utf8');
  const remaining = MAX_LOG - session.output.length;
  if (remaining > 0) session.output += value.slice(0, remaining);
  if (value.length > remaining) session.outputTruncated = true;
}

function close(session, reason) {
  if (reason && !session.reason) session.reason = reason;
  if (session.child.exitCode == null && session.child.signalCode == null) session.child.kill();
  if (session.socket) session.socket.close();
}

function protocol(session, method, params = {}) {
  if (!session.socket || session.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Debugger connection is closed'));
  const id = ++session.messageId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`Debugger did not respond to ${method}`));
    }, 10000);
    session.pending.set(id, { resolve, reject, timer });
    session.socket.send(JSON.stringify({ id, method, params }));
  });
}

function attach(session, address) {
  const socket = new WebSocket(address);
  session.socket = socket;
  socket.addEventListener('open', async () => {
    try {
      await protocol(session, 'Runtime.enable');
      await protocol(session, 'Debugger.enable');
      await protocol(session, 'Runtime.runIfWaitingForDebugger');
    } catch (err) {
      close(session, `Could not start debugger: ${err.message}`);
    }
  });
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = session.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      session.pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    } else if (message.method === 'Debugger.scriptParsed') {
      session.scripts.set(message.params.scriptId, message.params.url);
    } else if (message.method === 'Debugger.paused') {
      session.frames = message.params.callFrames;
      session.state = 'paused';
    } else if (message.method === 'Debugger.resumed') {
      session.frames = [];
      session.state = 'running';
    }
  });
  socket.addEventListener('error', () => close(session, 'Debugger connection failed'));
  socket.addEventListener('close', () => {
    for (const request of session.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Debugger connection closed'));
    }
    session.pending.clear();
    if (session.state !== 'exited' && !session.finishing) close(session, 'Debugger connection closed unexpectedly');
  });
}

async function getSession(cwd, id) {
  const root = await fs.realpath(cwd);
  const session = sessions.get(id);
  if (!session || session.root !== root) throw new Error('Execution session not found or expired');
  return session;
}

export async function startExecution(cwd, p) {
  if (typeof WebSocket !== 'function') throw new Error('Execution visualization requires a Node.js runtime with WebSocket support');
  if (typeof p.path !== 'string' || path.isAbsolute(p.path) || !/\.(?:cjs|mjs|js)$/i.test(p.path) || p.path.includes('\0')) {
    throw new Error('Choose a repository-relative JavaScript test file (.js, .mjs or .cjs)');
  }
  const root = await fs.realpath(cwd);
  const candidate = path.resolve(root, p.path);
  if (!inside(root, candidate)) throw new Error('Test file must be inside the repository');
  const file = await fs.realpath(candidate);
  if (!inside(root, file) || !(await fs.stat(file)).isFile()) throw new Error('Test file must be inside the repository');
  if ([...sessions.values()].filter((item) => item.state !== 'exited').length >= 5) throw new Error('Too many execution sessions are running; stop one first');
  const child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:0', file], {
    cwd: root, env: { ...process.env, CI: 'true' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const session = {
    root, child, state: 'starting', frames: [], scripts: new Map(), pending: new Map(),
    sources: new Map(), messageId: 0, output: '', outputTruncated: false, reason: null, finishing: false,
  };
  const id = crypto.randomUUID();
  sessions.set(id, session);
  let startup = '';
  child.stdout.on('data', (chunk) => append(session, chunk));
  const startupTimeout = setTimeout(() => {
    if (!session.socket) close(session, 'Node.js did not start its debugger within 10 seconds');
  }, 10000);
  startupTimeout.unref();
  child.stderr.on('data', (chunk) => {
    append(session, chunk);
    if (!session.socket) {
      startup = (startup + chunk.toString('utf8')).slice(-4096);
      const match = /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+)/i.exec(startup);
      if (match) {
        clearTimeout(startupTimeout);
        attach(session, match[1]);
      }
    }
    if (session.socket && session.state === 'running' && session.output.includes('Waiting for the debugger to disconnect')) {
      session.finishing = true;
      session.socket.close();
    }
  });
  const timeout = setTimeout(() => close(session, 'Stopped after five minutes'), LIFETIME);
  timeout.unref();
  child.on('error', (err) => { session.reason = `Could not start Node.js: ${err.message}`; });
  child.on('close', (code, signal) => {
    clearTimeout(timeout);
    clearTimeout(startupTimeout);
    session.state = 'exited';
    session.code = code;
    session.signal = signal;
    session.frames = [];
    session.finishing = true;
    if (session.socket) session.socket.close();
    const cleanup = setTimeout(() => sessions.delete(id), 60000);
    cleanup.unref();
  });
  return { id };
}

export async function executionStatus(cwd, p) {
  const session = await getSession(cwd, p.id);
  const frames = session.frames.slice(0, 30).map((frame) => {
    const url = session.scripts.get(frame.location.scriptId) || '';
    let file = url;
    if (url.startsWith('file:')) {
      const absolute = fileURLToPath(url);
      file = inside(session.root, absolute) ? path.relative(session.root, absolute).split(path.sep).join('/') : '(outside repository)';
    }
    return { name: frame.functionName || '(anonymous)', file, line: frame.location.lineNumber + 1, column: frame.location.columnNumber + 1 };
  });
  const locals = [];
  let source = null;
  if (session.state === 'paused' && session.frames[0]) {
    const frame = session.frames[0];
    const url = session.scripts.get(frame.location.scriptId) || '';
    if (url.startsWith('file:') && inside(session.root, fileURLToPath(url))) {
      let text = session.sources.get(frame.location.scriptId);
      if (text === undefined) {
        const script = await protocol(session, 'Debugger.getScriptSource', { scriptId: frame.location.scriptId });
        text = script.scriptSource;
        if (typeof text !== 'string') throw new Error('Debugger returned invalid script source');
        session.sources.set(frame.location.scriptId, text.length <= 1024 * 1024 ? text : null);
      }
      if (text && text.length <= 1024 * 1024) {
        const lines = text.split('\n');
        const start = Math.max(0, frame.location.lineNumber - 3);
        source = lines.slice(start, frame.location.lineNumber + 4)
          .map((line, index) => ({ number: start + index + 1, text: line.slice(0, 1000), current: start + index === frame.location.lineNumber }));
      }
    }
    const scope = frame.scopeChain.find((item) => item.type === 'local');
    if (scope?.object?.objectId) {
      const properties = await protocol(session, 'Runtime.getProperties', { objectId: scope.object.objectId, ownProperties: true, generatePreview: false });
      for (const item of properties.result.slice(0, 50)) {
        const value = item.value;
        locals.push({ name: item.name, value: value ? String(value.description ?? value.value ?? value.type).slice(0, 500) : '(accessor)' });
      }
    }
  }
  return {
    state: session.state, frames, locals, source, output: session.output, outputTruncated: session.outputTruncated,
    reason: session.reason, code: session.code, signal: session.signal,
  };
}

export async function controlExecution(cwd, p) {
  const session = await getSession(cwd, p.id);
  if (p.action === 'stop') {
    close(session, 'Stopped by user');
    return { stopped: true };
  }
  const actions = { into: 'Debugger.stepInto', over: 'Debugger.stepOver', out: 'Debugger.stepOut', continue: 'Debugger.resume' };
  if (!Object.hasOwn(actions, p.action)) throw new Error('Unknown debugger action');
  if (session.state !== 'paused') throw new Error('Execution is not paused');
  session.state = 'running';
  try {
    await protocol(session, actions[p.action]);
  } catch (err) {
    if (session.state === 'running') session.state = 'paused';
    throw err;
  }
  return { started: true };
}
