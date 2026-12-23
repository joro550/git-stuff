import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { assertDockerContainer } from './docker-runner.js';

const active = new Set();
const MAX_STREAMS = 10;

export async function serveDockerLogs(cwd, id, req, res) {
  const root = await assertDockerContainer(cwd, id);
  if (res.destroyed) return;
  if (active.size >= MAX_STREAMS) throw new Error('Too many live Docker log streams');
  const child = spawn('docker', ['logs', '--follow', '--tail', '200', '--timestamps', id], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  active.add(child);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
  });
  let closed = false;
  const send = (type, data) => {
    if (closed) return;
    if (!res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)) {
      child.stdout.pause();
      child.stderr.pause();
    }
  };
  res.on('drain', () => { child.stdout.resume(); child.stderr.resume(); });
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    stream.on('data', (chunk) => { const text = decoder.write(chunk); if (text) send('log', { text }); });
    stream.on('end', () => { const text = decoder.end(); if (text) send('log', { text }); });
  }
  const heartbeat = setInterval(() => { if (!closed) res.write(': keepalive\n\n'); }, 15000);
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    active.delete(child);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (!res.writableEnded) res.end();
  };
  child.on('error', (err) => { send('stream-error', { message: err.message }); finish(); });
  child.on('close', (code, signal) => {
    if (code !== 0) send('stream-error', { message: `Docker logs ended (${signal || `exit ${code}`})` });
    else send('done', {});
    finish();
  });
  res.on('close', finish);
}
