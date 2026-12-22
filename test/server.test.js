import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, hostName } from '../src/server.js';

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('hostName strips ports and IPv6 brackets', () => {
  assert.equal(hostName('LocalHost:8080'), 'localhost');
  assert.equal(hostName('[::1]:4567'), '::1');
  assert.equal(hostName('127.0.0.1'), '127.0.0.1');
});

test('Host check: localhost on any port (Docker port mapping), configured names, nothing else', async () => {
  const app = createServer({ allowedHosts: ['nas.local'] });
  const port = await app.listen(0);
  try {
    assert.equal((await get(port, '/healthz', { Host: 'localhost:8080' })).status, 200);
    assert.equal((await get(port, '/healthz', { Host: '[::1]:1' })).status, 200);
    assert.equal((await get(port, '/healthz', { Host: 'nas.local:4567' })).status, 200);
    const evil = await get(port, '/', { Host: 'evil.example:4567' });
    assert.equal(evil.status, 403, 'DNS-rebinding guard still blocks foreign host names');
    assert.match(evil.body, /GITSTUFF_ALLOWED_HOSTS/);
  } finally {
    app.server.close();
  }
});

test('optional basic auth protects pages and the API, but not the health check', async () => {
  const app = createServer({ auth: 'ada:s3cret' });
  const port = await app.listen(0);
  try {
    const anon = await get(port, '/', { Host: 'localhost' });
    assert.equal(anon.status, 401);
    assert.match(anon.headers['www-authenticate'], /Basic/);
    assert.equal((await get(port, '/', { Host: 'localhost', Authorization: basic('ada', 'wrong') })).status, 401);
    assert.equal((await get(port, '/api/bootstrap', { Host: 'localhost' })).status, 401);
    assert.equal((await get(port, '/healthz', { Host: 'localhost' })).status, 200);
    const ok = await get(port, '/', { Host: 'localhost', Authorization: basic('ada', 's3cret') });
    assert.notEqual(ok.status, 401);
  } finally {
    app.server.close();
  }
});

test('password-only auth uses the user name "gitstuff"', async () => {
  const app = createServer({ auth: 'pw' });
  const port = await app.listen(0);
  try {
    assert.equal((await get(port, '/healthz', { Host: 'localhost' })).status, 200);
    assert.notEqual((await get(port, '/', { Host: 'localhost', Authorization: basic('gitstuff', 'pw') })).status, 401);
  } finally {
    app.server.close();
  }
});
