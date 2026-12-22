// End-to-end smoke test against a running gitstuff (e.g. the Docker image in CI).
//
//   node scripts/smoke-test.mjs <base-url> <repo-path-as-seen-by-the-server> [user:password]
//
// The repository must exist, have at least one commit and a user.name/user.email configured.
// It is modified (a commit is made and then undone), so use a throwaway repository.

const [base = 'http://127.0.0.1:4567', repo = '/repos/demo', auth] = process.argv.slice(2);
const headers = auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {};

function check(cond, msg) {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  console.log(`ok   ${msg}`);
}

async function waitForHealthy(timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error(`FAILED: ${base}/healthz did not respond within ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

await waitForHealthy();
check(true, 'health check responds');

if (auth) check((await fetch(base)).status === 401, 'login is required');

const html = await (await fetch(base, { headers })).text();
const token = html.match(/name="gitstuff-token" content="([^"]+)"/)?.[1];
check(token && token !== '__GITSTUFF_TOKEN__', 'page is served with a session token');

const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
check(assets.length >= 2, 'page references built JS/CSS');
for (const a of assets) check((await fetch(base + a, { headers })).ok, `asset ${a} is served`);

async function call(method, params = {}) {
  const res = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'X-GitStuff-Token': token },
    body: JSON.stringify({ repo, ...params }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`FAILED: ${method}: ${body.error}`);
  return body;
}

const boot = (await call('bootstrap')).data;
check(/^git version/.test(boot.version), `git is available (${boot.version})`);

const opened = (await call('openRepo', { path: repo })).data;
check(opened.path, `opens ${opened.path}`);
const ov = (await call('overview')).data;
check(ov.status.branch.head, `reads status (branch ${ov.status.branch.head})`);
const log = (await call('log', { limit: 5 })).data;
check(log.commits.length > 0, `reads history (${log.commits.length} commits)`);
check((await call('stacks')).data.stacks !== undefined, 'stacks endpoint works');
check(Array.isArray((await call('dashboard')).data.repos), 'dashboard works');

// Writing: proves the container user can modify the mounted repository.
const before = log.commits[0].sha;
await call('saveFile', { path: 'gitstuff-smoke.txt', content: `smoke ${Date.now()}\n` });
await call('stage', { paths: ['gitstuff-smoke.txt'] });
const commit = await call('commit', { message: 'gitstuff smoke test' });
check(commit.undo?.label === 'Commit “gitstuff smoke test”', 'commits, and records an undo entry');
await call('undo');
await call('unstageAll');
const after = (await call('log', { limit: 1 })).data.commits[0].sha;
check(after === before, 'undo restores the previous commit');
await call('discard', { paths: ['gitstuff-smoke.txt'], untracked: ['gitstuff-smoke.txt'] });
check((await call('overview')).data.status.untracked.every((f) => f.path !== 'gitstuff-smoke.txt'), 'cleans up its test file');

// Live updates: the change feed connects.
const events = await fetch(`${base}/api/events?token=${token}&repo=${encodeURIComponent(repo)}`, { headers, signal: AbortSignal.timeout(5000) });
const reader = events.body.getReader();
const first = new TextDecoder().decode((await reader.read()).value);
reader.cancel();
check(events.ok && first.includes('retry:'), 'live update stream connects');

console.log('\nSmoke test passed.');
