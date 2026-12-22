import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';

test('notification settings and event stream are available through the authenticated server', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-notify-server-'));
  const original = process.env.GITSTUFF_HOME;
  process.env.GITSTUFF_HOME = home;
  const app = createServer();
  const port = await app.listen(0);
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const response = await fetch(`${root}/api/notifySettings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitStuff-Token': token }, body: '{}',
    });
    assert.equal((await response.json()).data.enabled, true);
    const stream = await fetch(`${root}/api/notifications/stream?token=${encodeURIComponent(token)}`);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const reader = stream.body.getReader();
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /retry: 5000|event: status/);
    await reader.cancel();
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    if (original === undefined) delete process.env.GITSTUFF_HOME;
    else process.env.GITSTUFF_HOME = original;
    await fs.rm(home, { recursive: true, force: true });
  }
});
