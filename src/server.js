import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appMethods, resolveRepo } from './app.js';
import { repoMethods } from './repo.js';
import { git } from './git.js';
import { withUndo } from './undo.js';
import { serveEvents } from './watch.js';
import { forgeAppMethods } from './forge.js';
import { dashboardAppMethods } from './dashboard.js';
import { lfsPointer, lfsSmudge } from './modules.js';
import { notifyAppMethods, serveNotifications } from './notify.js';

const APP_METHODS = { ...appMethods, ...forgeAppMethods, ...dashboardAppMethods, ...notifyAppMethods };

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > limit) {
        reject(new Error('Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Hostname part of a Host header ("localhost:8080" -> "localhost", "[::1]:80" -> "::1"). */
export function hostName(header) {
  if (!header) return '';
  const h = header.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.replace(/:\d+$/, '');
}

function parseAuth(spec) {
  if (!spec) return null;
  const i = spec.indexOf(':');
  return i === -1 ? { user: 'gitstuff', pass: spec } : { user: spec.slice(0, i), pass: spec.slice(i + 1) };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * options:
 *   initialRepo   repository to open when the page loads
 *   token         API session token (random by default; scripts/dev.js passes a fixed one)
 *   allowedHosts  extra host names accepted in the Host header (e.g. a NAS name when running in Docker)
 *   auth          "user:password" or "password": require HTTP basic auth on every request
 */
export function createServer({
  initialRepo = null,
  token = crypto.randomBytes(24).toString('hex'),
  allowedHosts = [],
  auth = null,
} = {}) {
  // The per-process token protects the API from cross-site requests by other web pages.
  // The Host check blocks DNS rebinding (a hostile domain resolving to this machine). Any port is
  // fine: with Docker the browser-side port often differs from the one we listen on.
  const hosts = new Set(['127.0.0.1', 'localhost', '::1', ...allowedHosts.map((h) => hostName(h)).filter(Boolean)]);
  const allowedHost = (header) => hosts.has(hostName(header));
  const credentials = parseAuth(auth);

  const authorized = (req) => {
    if (!credentials) return true;
    const m = String(req.headers.authorization || '').match(/^Basic\s+(.+)$/i);
    if (!m) return false;
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    return i !== -1 && safeEqual(decoded.slice(0, i), credentials.user) && safeEqual(decoded.slice(i + 1), credentials.pass);
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host)) {
        return send(res, 403, `Forbidden: unexpected host "${hostName(req.headers.host)}". Add it with --allowed-hosts / GITSTUFF_ALLOWED_HOSTS.`, 'text/plain');
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
      if (!authorized(req)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="gitstuff", charset="UTF-8"', 'Content-Type': 'text/plain' });
        return res.end('Authentication required');
      }

      if (url.pathname.startsWith('/api/')) {
        const provided = req.headers['x-gitstuff-token'] || url.searchParams.get('token');
        if (provided !== token) return send(res, 401, JSON.stringify({ ok: false, error: 'Invalid session token. Reload the page.' }));

        if (req.method === 'GET' && url.pathname === '/api/blob') return serveBlob(url, res);
        if (req.method === 'GET' && url.pathname === '/api/events') return serveEvents(req, res, await resolveRepo(url.searchParams.get('repo')));
        if (req.method === 'GET' && url.pathname === '/api/notifications/stream') return serveNotifications(req, res);
        if (req.method !== 'POST') return send(res, 405, JSON.stringify({ ok: false, error: 'Method not allowed' }));

        const method = url.pathname.slice(5);
        const raw = await readBody(req);
        const params = raw ? JSON.parse(raw) : {};
        let data;
        let undo = null;
        if (method === 'bootstrap') {
          data = { initialRepo, platform: process.platform, version: (await git(process.cwd(), ['--version'])).stdout.trim() };
        } else if (Object.hasOwn(APP_METHODS, method)) {
          data = await APP_METHODS[method](params);
        } else if (Object.hasOwn(repoMethods, method)) {
          const cwd = await resolveRepo(params.repo);
          ({ data, undo } = await withUndo(cwd, method, params, () => repoMethods[method](cwd, params)));
        } else {
          return send(res, 404, JSON.stringify({ ok: false, error: `Unknown method ${method}` }));
        }
        return send(res, 200, JSON.stringify({ ok: true, data: data ?? null, undo }));
      }

      return serveStatic(url, res);
    } catch (err) {
      const status = err.name === 'GitError' || err instanceof SyntaxError ? 400 : 500;
      if (status === 500 && err.name !== 'Error') console.error(err);
      return send(res, status, JSON.stringify({ ok: false, error: err.message, args: err.args, stale: err.stale || undefined }));
    }
  });

  async function serveBlob(url, res) {
    const cwd = await resolveRepo(url.searchParams.get('repo'));
    const rev = url.searchParams.get('rev') || 'HEAD';
    const file = url.searchParams.get('path');
    if (!file || rev.startsWith('-')) return send(res, 400, 'Bad request', 'text/plain');
    let buf;
    if (rev === 'WORKTREE') {
      const abs = path.resolve(cwd, file);
      if (!abs.startsWith(cwd)) return send(res, 400, 'Bad request', 'text/plain');
      buf = await fsp.readFile(abs);
    } else {
      buf = (await git(cwd, ['cat-file', '-p', `${rev}:${file}`], { buffer: true })).stdout;
    }
    // Git LFS: serve the real file, not the small pointer stored in git.
    if (lfsPointer(buf)) buf = (await lfsSmudge(cwd, file, buf)) || buf;
    const type = MIME[path.extname(file).toLowerCase()];
    // Only serve inert image types inline; everything else as plain bytes.
    const safe = type && type.startsWith('image/') && type !== 'image/svg+xml' ? type : 'application/octet-stream';
    send(res, 200, buf, safe);
  }

  async function serveStatic(url, res) {
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.resolve(PUBLIC, '.' + rel);
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden', 'text/plain');
    try {
      let body = await fsp.readFile(file);
      if (rel === '/index.html') body = Buffer.from(body.toString('utf8').replace('__GITSTUFF_TOKEN__', token));
      send(res, 200, body, MIME[path.extname(file)] || 'application/octet-stream');
    } catch {
      send(res, 404, 'Not found', 'text/plain');
    }
  }

  return {
    server,
    listen(p, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(p, host, () => {
          server.off('error', onError);
          resolve(server.address().port);
        });
      });
    },
  };
}
