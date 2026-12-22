#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { startNotifier } from '../src/notify.js';

function usage() {
  console.log(`gitstuff - a local web UI for git

Usage: gitstuff [repo-path] [options]

Options:
  -p, --port <n>           Port to listen on (default 4567; the next free port is used if busy,
                           unless the port was set explicitly)
  --host <addr>            Address to listen on (default 127.0.0.1). Use 0.0.0.0 in containers.
  --allowed-hosts <list>   Extra host names the browser may use, comma separated (e.g. nas.local)
  --auth <user:password>   Require a login (HTTP basic auth). Recommended when not on 127.0.0.1.
  --no-open                Do not open the browser automatically
  -h, --help               Show this help

Environment variables (same meaning): GITSTUFF_PORT (or PORT), GITSTUFF_HOST, GITSTUFF_ALLOWED_HOSTS,
GITSTUFF_AUTH, GITSTUFF_NO_OPEN=1, GITSTUFF_WORKSPACE (default folder for browsing/cloning),
GITSTUFF_HOME (where settings are stored, default: your home folder).`);
}

const env = process.env;
const argv = process.argv.slice(2);
let repo = env.GITSTUFF_REPO ? path.resolve(env.GITSTUFF_REPO) : null;
let port = +(env.GITSTUFF_PORT || env.PORT || 0) || null;
let host = env.GITSTUFF_HOST || '127.0.0.1';
let allowedHosts = (env.GITSTUFF_ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
let auth = env.GITSTUFF_AUTH || null;
let open = !/^(1|true|yes)$/i.test(env.GITSTUFF_NO_OPEN || '');

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const value = () => {
    const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
    if (v == null) {
      console.error(`${a} needs a value`);
      process.exit(1);
    }
    return v;
  };
  if (a === '-h' || a === '--help') {
    usage();
    process.exit(0);
  } else if (a === '-p' || a === '--port' || a.startsWith('--port=')) port = +value();
  else if (a === '--host' || a.startsWith('--host=')) host = value();
  else if (a === '--allowed-hosts' || a.startsWith('--allowed-hosts=')) allowedHosts = value().split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--auth' || a.startsWith('--auth=')) auth = value();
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

const app = createServer({ initialRepo: repo, allowedHosts, auth });
const fixedPort = port != null;
let actual = null;
for (let attempt = 0; attempt < (fixedPort ? 1 : 20); attempt++) {
  try {
    actual = await app.listen((port || 4567) + attempt, host);
    break;
  } catch (err) {
    if (err.code !== 'EADDRINUSE' || fixedPort) {
      console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : err.message);
      process.exit(1);
    }
  }
}
if (!actual) {
  console.error('Could not find a free port starting at 4567');
  process.exit(1);
}

const local = /^(0\.0\.0\.0|::|127\.0\.0\.1|localhost|::1)$/.test(host) ? '127.0.0.1' : host;
const url = `http://${local}:${actual}/${repo ? `#repo=${encodeURIComponent(repo)}` : ''}`;
console.log(`gitstuff running at http://${local}:${actual}/${host !== '127.0.0.1' ? `  (listening on ${host})` : ''}`);
if (repo) console.log(`Repository: ${repo}`);
if (!/^(127\.0\.0\.1|localhost|::1)$/.test(host) && !auth) {
  console.warn('Warning: listening beyond this machine without --auth. Anyone who can reach this port can run git in your repositories.');
}
console.log('Press Ctrl+C to stop.');
if (open) openBrowser(url);
startNotifier();

// Shut down cleanly when stopped (e.g. `docker stop` sends SIGTERM).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    app.server.close();
    process.exit(0);
  });
}
