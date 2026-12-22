#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { startNotifier } from '../src/notify.js';

function usage() {
  console.log(`gitstuff - a local web UI for git

Usage: gitstuff [repo-path] [options]

Options:
  -p, --port <n>   Port to listen on (default 4567, next free port is used if busy)
  --no-open        Do not open the browser automatically
  -h, --help       Show this help`);
}

const argv = process.argv.slice(2);
let repo = null;
let port = 4567;
let open = true;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    usage();
    process.exit(0);
  } else if (a === '-p' || a === '--port') port = +argv[++i];
  else if (a.startsWith('--port=')) port = +a.slice(7);
  else if (a === '--no-open') open = false;
  else if (!a.startsWith('-')) repo = path.resolve(a);
  else {
    console.error(`Unknown option ${a}`);
    usage();
    process.exit(1);
  }
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

const app = createServer({ initialRepo: repo });
let actual = null;
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    actual = await app.listen(port + attempt);
    break;
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
  }
}
if (!actual) {
  console.error(`Could not find a free port starting at ${port}`);
  process.exit(1);
}

startNotifier();
const url = `http://127.0.0.1:${actual}/${repo ? `#repo=${encodeURIComponent(repo)}` : ''}`;
console.log(`gitstuff running at http://127.0.0.1:${actual}/`);
if (repo) console.log(`Repository: ${repo}`);
console.log('Press Ctrl+C to stop.');
if (open) openBrowser(url);
