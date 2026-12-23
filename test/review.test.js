// Azure DevOps support, PR review threads (GitHub / GitLab / Azure DevOps) and background
// notifications, against a fake API server (no network access needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-home-'));
process.env.GITSTUFF_HOME = home;
process.env.GITHUB_TOKEN = 'gh-test-token';
process.env.GITLAB_TOKEN = 'gl-test-token';
process.env.AZURE_DEVOPS_TOKEN = 'az-test-token';
const { git } = await import('../src/git.js');
const { repoMethods: m } = await import('../src/repo.js');
const { parseAzure, parseRemoteUrl, forgeAppMethods } = await import('../src/forge.js');
const { diffSnapshots, staleReviewEvents, checkAll, notifyAppMethods, resetNotifications } = await import('../src/notify.js');

// ----- fake API ---------------------------------------------------------------------------

const fake = { az: [], azThreads: {}, ghThreads: [], ghResolved: [], glDiscussions: [], seen: [] };
let api;
let apiUrl;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handleAzure(req, res, url, body) {
  if (req.headers.authorization !== `Basic ${Buffer.from(':az-test-token').toString('base64')}`) {
    // What Azure DevOps really does with a bad PAT: a 203 sign-in page.
    res.writeHead(203, { 'Content-Type': 'text/html' });
    return res.end('<html>Sign in</html>');
  }
  assert.ok(url.searchParams.get('api-version'), `api-version missing on ${url.pathname}`);
  const p = decodeURIComponent(url.pathname);
  const repo = '/org/My Project/_apis/git/repositories/app';
  let mm;
  if (p === '/org/_apis/connectionData') return json(res, 200, { authenticatedUser: { providerDisplayName: 'Ada Lovelace' } });
  if (p === '/org/My Project/_apis/policy/evaluations') {
    assert.match(url.searchParams.get('artifactId'), /^vstfs:\/\/\/CodeReview\/CodeReviewId\/proj-1\/\d+$/);
    return json(res, 200, { value: [{ status: 'rejected', configuration: { type: { displayName: 'Build' } } }, { status: 'approved', configuration: { type: { displayName: 'Minimum number of reviewers' } } }] });
  }
  if (p.toLowerCase() === `${repo}/pullrequests`.toLowerCase() && req.method === 'GET') {
    assert.equal(url.searchParams.get('searchCriteria.status'), 'all');
    return json(res, 200, { value: fake.az, count: fake.az.length });
  }
  if (p.toLowerCase() === `${repo}/pullrequests`.toLowerCase() && req.method === 'POST') {
    const id = fake.az.length + 101;
    const pr = {
      pullRequestId: id, title: body.title, description: body.description, status: 'active', isDraft: body.isDraft,
      sourceRefName: body.sourceRefName, targetRefName: body.targetRefName, lastMergeSourceCommit: { commitId: `sha${id}` },
      repository: { project: { id: 'proj-1' } }, reviewers: [],
    };
    fake.az.unshift(pr);
    return json(res, 201, pr);
  }
  if ((mm = p.match(/\/pullrequests\/(\d+)$/i)) && req.method === 'PATCH') {
    const pr = fake.az.find((x) => x.pullRequestId === +mm[1]);
    if (body.targetRefName) pr.targetRefName = body.targetRefName;
    if (body.description != null) {
      assert.ok(body.description.length <= 4000, 'Azure DevOps descriptions are limited to 4000 characters');
      pr.description = body.description;
    }
    return json(res, 200, pr);
  }
  if ((mm = p.match(/\/pullRequests\/(\d+)\/statuses$/i))) return json(res, 200, { value: [{ state: 'succeeded' }] });
  if ((mm = p.match(/\/pullRequests\/(\d+)\/threads$/i))) {
    const list = (fake.azThreads[mm[1]] ||= []);
    if (req.method === 'POST') {
      const t = { id: 900 + list.length, status: body.status, comments: body.comments.map((c, i) => ({ id: i + 1, content: c.content, author: { displayName: 'Ada Lovelace' }, commentType: 'text' })) };
      list.push(t);
      return json(res, 200, t);
    }
    return json(res, 200, { value: list, count: list.length });
  }
  if ((mm = p.match(/\/pullRequests\/(\d+)\/threads\/(\d+)\/comments$/i)) && req.method === 'POST') {
    const t = fake.azThreads[mm[1]].find((x) => x.id === +mm[2]);
    assert.equal(body.parentCommentId, 1);
    t.comments.push({ id: t.comments.length + 1, content: body.content, author: { displayName: 'Ada Lovelace' }, commentType: 'text' });
    return json(res, 200, {});
  }
  if ((mm = p.match(/\/pullRequests\/(\d+)\/threads\/(\d+)$/i)) && req.method === 'PATCH') {
    fake.azThreads[mm[1]].find((x) => x.id === +mm[2]).status = body.status;
    return json(res, 200, {});
  }
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

function handleGitHub(req, res, url, body) {
  if (req.headers.authorization !== 'Bearer gh-test-token') return json(res, 401, { message: 'Bad credentials' });
  const p = url.pathname;
  if (p === '/graphql') {
    if (/resolveReviewThread|unresolveReviewThread/.test(body.query)) {
      fake.ghResolved.push([body.query.includes('unresolve') ? 'unresolve' : 'resolve', body.variables.id]);
      return json(res, 200, { data: {} });
    }
    assert.deepEqual(body.variables, { owner: 'acme', name: 'app', number: 1 });
    return json(res, 200, { data: { repository: { pullRequest: { reviewThreads: { nodes: fake.ghThreads } } } } });
  }
  if (p === '/repos/acme/app/pulls') {
    return json(res, 200, [{ number: 1, html_url: 'https://github.test/acme/app/pull/1', title: 'One', body: '', state: 'open', draft: false, merged_at: null, head: { ref: 'b1', sha: 'remote-sha', repo: { full_name: 'acme/app' } }, base: { ref: 'main' } }]);
  }
  if (p === '/repos/acme/app/issues/1/comments' && req.method === 'GET') return json(res, 200, [{ id: 7, user: { login: 'bob' }, body: 'Overall looks good', created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.test/c/7' }]);
  if (p === '/repos/acme/app/issues/1/comments' && req.method === 'POST') return json(res, 201, { id: 8 });
  if (p === '/repos/acme/app/pulls/1/comments/55/replies' && req.method === 'POST') {
    fake.ghThreads[0].comments.nodes.push({ databaseId: 56, body: body.body, author: { login: 'ada' }, createdAt: '2026-01-02T00:00:00Z', url: 'u' });
    return json(res, 201, { id: 56 });
  }
  if (/\/(check-runs|status|reviews)$/.test(p)) return json(res, 200, /reviews$/.test(p) ? [] : {});
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

function handleGitLab(req, res, url, body) {
  if (req.headers['private-token'] !== 'gl-test-token') return json(res, 401, { message: '401 Unauthorized' });
  const p = decodeURIComponent(url.pathname);
  let mm;
  if (p === '/projects/grp/app/merge_requests') return json(res, 200, [{ iid: 3, web_url: 'https://gitlab.test/grp/app/-/merge_requests/3', title: 'One', description: '', state: 'opened', source_branch: 'b1', target_branch: 'main', sha: 'x' }]);
  if (p === '/projects/grp/app/merge_requests/3/discussions') return json(res, 200, fake.glDiscussions);
  if ((mm = p.match(/^\/projects\/grp\/app\/merge_requests\/3\/discussions\/(\w+)$/)) && req.method === 'PUT') {
    for (const n of fake.glDiscussions.find((d) => d.id === mm[1]).notes) if (n.resolvable) n.resolved = url.searchParams.get('resolved') === 'true';
    return json(res, 200, {});
  }
  if ((mm = p.match(/^\/projects\/grp\/app\/merge_requests\/3\/discussions\/(\w+)\/notes$/)) && req.method === 'POST') {
    fake.glDiscussions.find((d) => d.id === mm[1]).notes.push({ id: 99, body: body.body, author: { username: 'ada' }, resolvable: true, resolved: false });
    return json(res, 201, {});
  }
  if (/\/(approvals)$/.test(p) || /merge_requests\/3$/.test(p)) return json(res, 200, {});
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

before(async () => {
  api = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        const url = new URL(req.url, 'http://x');
        const body = raw ? JSON.parse(raw) : {};
        fake.seen.push(`${req.method} ${url.pathname}`);
        const sub = new URL(req.url.slice(3), 'http://x');
        if (url.pathname.startsWith('/az')) return handleAzure(req, res, sub, body);
        if (url.pathname.startsWith('/gh')) return handleGitHub(req, res, sub, body);
        if (url.pathname.startsWith('/gl')) return handleGitLab(req, res, sub, body);
        json(res, 404, {});
      } catch (err) {
        json(res, 500, { message: `fake server: ${err.message}` });
      }
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});

after(() => {
  api.close();
  fs.rmSync(home, { recursive: true, force: true });
});

async function makeRepo({ type, api: apiPath, repo }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-'));
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-remote-'));
  const g = async (...args) => (await git(dir, args)).stdout.trim();
  const commit = async (f, c, msg) => {
    fs.writeFileSync(path.join(dir, f), c);
    await g('add', '-A');
    await g('commit', '-q', '-m', msg);
  };
  await git(remote, ['init', '-q', '--bare', '-b', 'main']);
  await git(dir, ['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@t'], ['core.autocrlf', 'false']]) await g('config', k, v);
  await g('remote', 'add', 'origin', remote);
  if (type) {
    await g('config', 'gitstuff.forge.type', type);
    await g('config', 'gitstuff.forge.api', `${apiUrl}${apiPath}`);
    await g('config', 'gitstuff.forge.repo', repo);
  }
  await commit('base.txt', 'base\n', 'main 1');
  await g('push', '-q', '-u', 'origin', 'main');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await commit('one.txt', 'one\n', 'Add the one feature');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await commit('two.txt', 'two\n', 'b2 part A');
  return { dir, remote, g, commit, cleanup: () => [dir, remote].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}

// ----- Azure DevOps ---------------------------------------------------------------------------

test('Azure DevOps remote URLs', () => {
  const az = (u) => parseAzure(parseRemoteUrl(u));
  assert.deepEqual(az('https://acme@dev.azure.com/acme/My%20Project/_git/app'), { apiUrl: 'https://dev.azure.com/acme', tokenHost: 'dev.azure.com', project: 'My Project', repo: 'app' });
  assert.deepEqual(az('https://dev.azure.com/acme/_git/app'), { apiUrl: 'https://dev.azure.com/acme', tokenHost: 'dev.azure.com', project: 'app', repo: 'app' });
  assert.deepEqual(az('git@ssh.dev.azure.com:v3/acme/My%20Project/app'), { apiUrl: 'https://dev.azure.com/acme', tokenHost: 'dev.azure.com', project: 'My Project', repo: 'app' });
  assert.deepEqual(az('https://acme.visualstudio.com/DefaultCollection/Proj/_git/app'), { apiUrl: 'https://acme.visualstudio.com/DefaultCollection', tokenHost: 'acme.visualstudio.com', project: 'Proj', repo: 'app' });
  assert.deepEqual(az('https://acme.visualstudio.com/Proj/_git/app'), { apiUrl: 'https://acme.visualstudio.com', tokenHost: 'acme.visualstudio.com', project: 'Proj', repo: 'app' });
  assert.deepEqual(az('acme@vs-ssh.visualstudio.com:v3/acme/Proj/app'), { apiUrl: 'https://acme.visualstudio.com', tokenHost: 'acme.visualstudio.com', project: 'Proj', repo: 'app' });
  assert.deepEqual(az('https://tfs.example.com/tfs/DefaultCollection/Proj/_git/app'), { apiUrl: 'https://tfs.example.com/tfs/DefaultCollection', tokenHost: 'tfs.example.com', project: 'Proj', repo: 'app' });
  assert.equal(az('https://github.com/acme/app.git'), null);
});

test('Azure DevOps is detected from the remote URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['remote', 'add', 'origin', 'https://dev.azure.com/acme/My%20Project/_git/app']);
    const info = await m.forgeInfo(dir);
    assert.equal(info.type, 'azure');
    assert.equal(info.repo, 'My Project/app');
    assert.equal(info.webUrl, 'https://dev.azure.com/acme/My%20Project/_git/app');
    assert.equal(info.hasToken, true, 'AZURE_DEVOPS_TOKEN is used');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Azure DevOps: stacked PRs, checks from policies, votes, threads, reply and resolve', async () => {
  fake.az = [];
  fake.azThreads = {};
  const r = await makeRepo({ type: 'azure', api: '/az/org', repo: 'My Project/app' });
  try {
    assert.equal((await m.forgeTest(r.dir)).user, 'Ada Lovelace');
    const res = await m.stackSubmit(r.dir, { branch: 'main', draft: true });
    assert.deepEqual(Object.keys(res.prs), ['b1', 'b2']);
    const [pr2, pr1] = fake.az;
    assert.equal(pr1.sourceRefName, 'refs/heads/b1');
    assert.equal(pr1.targetRefName, 'refs/heads/main');
    assert.equal(pr2.targetRefName, 'refs/heads/b1');
    assert.equal(pr1.isDraft, true);
    assert.match(pr2.description, /\*\*!102 `b2`\*\* 👈 this PR/);

    pr1.isDraft = false;
    pr1.reviewers = [{ vote: 10 }, { vote: 0 }];
    pr2.reviewers = [{ vote: 10 }, { vote: -5 }];
    fake.azThreads[101] = [
      { id: 1, status: 'active', threadContext: { filePath: '/one.txt', rightFileStart: { line: 1 } }, comments: [{ id: 1, content: 'Typo?', author: { displayName: 'Bob' }, commentType: 'text' }] },
      { id: 2, status: 'fixed', threadContext: { filePath: '/one.txt', leftFileStart: { line: 1 } }, comments: [{ id: 1, content: 'Done', author: { displayName: 'Bob' }, commentType: 'text' }] },
      { id: 3, comments: [{ id: 1, content: 'Policy updated', commentType: 'system' }] },
    ];
    const s = await m.stackPRs(r.dir);
    assert.equal(s.forge.type, 'azure');
    assert.equal(s.prs.b1.ref, '!101');
    assert.equal(s.prs.b1.state, 'open');
    assert.equal(s.prs.b2.state, 'draft');
    assert.equal(s.prs.b1.review, 'approved');
    assert.equal(s.prs.b2.review, 'changes_requested');
    assert.equal(s.prs.b1.checks, 'failure', 'a rejected build policy fails the checks');
    assert.equal(s.prs.b1.unresolved, 1);
    assert.equal(s.prs.b1.votes, undefined);
    assert.equal(s.prs.b1.projectId, undefined);

    const t = await m.prThreads(r.dir, { branch: 'b1' });
    assert.equal(t.pr.ref, '!101');
    assert.equal(t.diffBase, 'origin/main');
    assert.equal(t.diffHead, 'b1');
    assert.equal(t.headMatches, false, 'the fake PR head is not the local commit');
    assert.equal(t.threads.length, 2, 'system-only threads are hidden');
    assert.deepEqual(
      t.threads.map((x) => [x.id, x.path, x.line, x.side, x.resolved]),
      [[1, 'one.txt', 1, 'new', false], [2, 'one.txt', 1, 'old', true]],
    );
    await m.prReply(r.dir, { branch: 'b1', threadId: 1, body: 'Fixed' });
    await m.prResolve(r.dir, { branch: 'b1', threadId: 1, resolved: true });
    await m.prComment(r.dir, { branch: 'b1', body: 'Ready for another look' });
    assert.deepEqual(fake.azThreads[101][0].comments.map((c) => c.content), ['Typo?', 'Fixed']);
    assert.equal(fake.azThreads[101][0].status, 'fixed');
    assert.equal(fake.azThreads[101].at(-1).comments[0].content, 'Ready for another look');
    await assert.rejects(m.prReply(r.dir, { branch: 'b1', threadId: 1, body: '  ' }), /Write a reply/);
    await assert.rejects(m.prThreads(r.dir, { branch: 'main' }), /No pull request found for main/);
  } finally {
    r.cleanup();
  }
});

test('review list: every open PR of the repo, including ones whose branch exists only on the remote', async () => {
  fake.az = [];
  fake.azThreads = {};
  const r = await makeRepo({ type: 'azure', api: '/az/org', repo: 'My Project/app' });
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-clone-'));
  try {
    await m.stackSubmit(r.dir, { branch: 'main' });
    // A colleague pushes a branch and opens a PR for it; it was never fetched here.
    await git(os.tmpdir(), ['clone', '-q', r.remote, clone]);
    fs.writeFileSync(path.join(clone, 'theirs.txt'), 'their line 1\ntheir line 2\n');
    await git(clone, ['add', '-A']);
    await git(clone, ['-c', 'user.name=C', '-c', 'user.email=c@c', 'commit', '-q', '-m', 'Their change']);
    await git(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/colleague/feature']);
    const theirSha = (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim();
    fake.az.unshift({
      pullRequestId: 200, title: 'Their change', description: '', status: 'active', isDraft: false,
      sourceRefName: 'refs/heads/colleague/feature', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: theirSha },
      repository: { project: { id: 'proj-1' } }, reviewers: [], createdBy: { displayName: 'Carol' }, creationDate: '2026-12-01T10:00:00Z',
    });
    fake.az.push({ ...fake.az[0], pullRequestId: 300, status: 'completed', title: 'Old merged one' });
    fake.azThreads[200] = [{ id: 5, status: 'active', threadContext: { filePath: '/theirs.txt', rightFileStart: { line: 2 } }, comments: [{ id: 1, content: 'Nit', author: { displayName: 'Ada' }, commentType: 'text' }] }];

    const list = await m.prList(r.dir);
    assert.deepEqual(list.prs.map((p) => p.ref), ['!200', '!102', '!101'], 'open PRs only, merged ones are left out');
    const theirs = list.prs[0];
    assert.equal(theirs.author, 'Carol');
    assert.equal(theirs.local, null);
    assert.equal(theirs.unresolved, 1);
    assert.equal(list.prs[2].local, 'b1', 'PRs from your own branches point at the local branch');
    assert.equal(theirs.votes, undefined);

    const t = await m.prThreads(r.dir, { number: 200 });
    assert.equal(t.diffHead, 'origin/colleague/feature', 'the remote branch was fetched and is used');
    assert.equal(t.local, null);
    assert.equal(t.headMatches, true);
    assert.equal(t.threads[0].path, 'theirs.txt');
    const cmp = await m.compare(r.dir, { base: t.diffBase, head: t.diffHead });
    assert.deepEqual(cmp.files.map((f) => f.path), ['theirs.txt']);

    const mine = await m.prThreads(r.dir, { number: 101 });
    assert.equal(mine.diffHead, 'b1');
    await m.prReply(r.dir, { number: 200, threadId: 5, body: 'Will fix' });
    assert.equal(fake.azThreads[200][0].comments.at(-1).content, 'Will fix');
    await assert.rejects(m.prThreads(r.dir, { number: 999 }), /Pull request 999 was not found/);
  } finally {
    r.cleanup();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

test('new pull request: suggested target/title, push, create, and no duplicates', async () => {
  fake.az = [];
  fake.azThreads = {};
  const r = await makeRepo({ type: 'azure', api: '/az/org', repo: 'My Project/app' });
  try {
    // A plain branch off main (not stacked, never pushed) with two commits.
    await r.g('switch', '-q', 'main');
    await r.g('switch', '-q', '-c', 'fix/login-bug');
    await r.commit('login.txt', 'a\n', 'Fix the login check');
    await r.commit('login.txt', 'b\n', 'Add a test for it');

    let d = await m.prDraft(r.dir, { branch: 'fix/login-bug' });
    assert.equal(d.base, 'main', 'targets the default branch');
    assert.equal(d.pushed, false);
    assert.deepEqual(d.commits.map((c) => c.subject), ['Fix the login check', 'Add a test for it']);
    assert.equal(d.title, 'Login bug');
    assert.equal(d.body, '- Fix the login check\n- Add a test for it');
    assert.equal(d.existing, null);

    // A stacked branch targets its parent once that is on the remote.
    await git(r.dir, ['push', '-q', '-u', 'origin', 'b1']);
    const stacked = await m.prDraft(r.dir, { branch: 'b2' });
    assert.equal(stacked.base, 'b1');
    assert.equal(stacked.title, 'b2 part A', 'one commit: its subject is the title');

    const created = await m.prCreate(r.dir, { branch: 'fix/login-bug', base: d.base, title: 'Fix login', body: 'Details', draft: true });
    assert.equal(created.ref, '!101');
    const pr = fake.az[0];
    assert.equal(pr.sourceRefName, 'refs/heads/fix/login-bug');
    assert.equal(pr.targetRefName, 'refs/heads/main');
    assert.equal(pr.isDraft, true);
    assert.equal(pr.description, 'Details');
    assert.equal((await git(r.remote, ['rev-parse', 'fix/login-bug'])).stdout.trim(), await r.g('rev-parse', 'fix/login-bug'), 'branch was pushed');
    assert.equal(await r.g('rev-parse', '--abbrev-ref', 'fix/login-bug@{upstream}'), 'origin/fix/login-bug', 'upstream was set');

    d = await m.prDraft(r.dir, { branch: 'fix/login-bug' });
    assert.equal(d.existing.ref, '!101');
    await assert.rejects(m.prCreate(r.dir, { branch: 'fix/login-bug', base: 'main', title: 'Again' }), /already has an open pull request: !101/);
    await assert.rejects(m.prCreate(r.dir, { branch: 'b2', base: 'main', title: ' ' }), /Enter a title/);
    await assert.rejects(m.prCreate(r.dir, { branch: 'main', base: 'main', title: 'x' }), /same/);
  } finally {
    r.cleanup();
  }
});

test('review list: not connected is reported, not thrown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-'));
  try {
    await git(dir, ['init', '-q']);
    const list = await m.prList(dir);
    assert.deepEqual(list.prs, []);
    assert.match(list.forge.error, /No origin remote/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Azure DevOps: long descriptions are shortened but keep the stack map', async () => {
  fake.az = [];
  const r = await makeRepo({ type: 'azure', api: '/az/org', repo: 'My Project/app' });
  try {
    await r.g('checkout', '-q', 'b1');
    await r.g('commit', '-q', '--amend', '-m', `Big change\n\n${'x'.repeat(5000)}`);
    await m.stackSync(r.dir, { branch: 'b1' });
    await m.stackSubmit(r.dir, { branch: 'main' });
    const pr1 = fake.az.find((x) => x.sourceRefName === 'refs/heads/b1');
    assert.ok(pr1.description.length <= 4000);
    assert.match(pr1.description, /…\n\n<!-- gitstuff-stack -->[\s\S]*<!-- \/gitstuff-stack -->$/);
  } finally {
    r.cleanup();
  }
});

test('Azure DevOps: a rejected token is reported clearly', async () => {
  const r = await makeRepo({ type: 'azure', api: '/az/org', repo: 'My Project/app' });
  const saved = process.env.AZURE_DEVOPS_TOKEN;
  try {
    process.env.AZURE_DEVOPS_TOKEN = 'wrong';
    await assert.rejects(m.forgeTest(r.dir), /did not accept the access token/);
    assert.match((await m.stackPRs(r.dir)).forge.error, /did not accept the access token/);
  } finally {
    process.env.AZURE_DEVOPS_TOKEN = saved;
    r.cleanup();
  }
});

test('Azure DevOps hosts can be saved in settings', async () => {
  await forgeAppMethods.forgeSave({ host: 'dev.azure.com', token: 'pat' });
  assert.deepEqual((await forgeAppMethods.forgeHosts()).hosts, [{ host: 'dev.azure.com', type: 'azure', apiUrl: null, hasToken: true }]);
  assert.equal((await forgeAppMethods.forgeHosts()).env.azure, true);
  await forgeAppMethods.forgeRemove({ host: 'dev.azure.com' });
});

// ----- GitHub / GitLab review threads -----------------------------------------------------------

test('GitHub: review threads via GraphQL plus the conversation, reply and resolve', async () => {
  fake.ghThreads = [{ id: 'T_1', isResolved: false, isOutdated: false, path: 'one.txt', line: 1, originalLine: 1, diffSide: 'RIGHT', comments: { nodes: [{ databaseId: 55, body: 'Why?', author: { login: 'bob' }, createdAt: '2026-01-01T00:00:00Z', url: 'https://github.test/c/55' }] } }];
  fake.ghResolved = [];
  const r = await makeRepo({ type: 'github', api: '/gh', repo: 'acme/app' });
  try {
    const t = await m.prThreads(r.dir, { branch: 'b1' });
    assert.deepEqual(t.threads.map((x) => [x.id, x.path, x.line, x.side, x.resolvable]), [['T_1', 'one.txt', 1, 'new', true], ['conversation', null, null, 'new', false]]);
    assert.equal(t.threads[1].comments[0].body, 'Overall looks good');
    await m.prReply(r.dir, { branch: 'b1', threadId: 'T_1', body: 'Because' });
    assert.equal(fake.ghThreads[0].comments.nodes.at(-1).body, 'Because');
    await m.prResolve(r.dir, { branch: 'b1', threadId: 'T_1', resolved: true });
    await m.prResolve(r.dir, { branch: 'b1', threadId: 'T_1', resolved: false });
    assert.deepEqual(fake.ghResolved, [['resolve', 'T_1'], ['unresolve', 'T_1']]);
    await assert.rejects(m.prResolve(r.dir, { branch: 'b1', threadId: 'conversation' }), /cannot be resolved/);
    await m.prReply(r.dir, { branch: 'b1', threadId: 'conversation', body: 'Thanks' });
    assert.ok(fake.seen.includes('POST /gh/repos/acme/app/issues/1/comments'));
  } finally {
    r.cleanup();
  }
});

test('GitLab: discussions become threads; system notes are skipped', async () => {
  fake.glDiscussions = [
    { id: 'd1', notes: [{ id: 1, body: 'Rename this', author: { username: 'bob' }, resolvable: true, resolved: false, position: { new_path: 'one.txt', new_line: 1, old_line: null } }] },
    { id: 'd2', notes: [{ id: 2, body: 'added 1 commit', system: true }] },
    { id: 'd3', notes: [{ id: 3, body: 'General note', author: { username: 'bob' }, resolvable: false }] },
  ];
  const r = await makeRepo({ type: 'gitlab', api: '/gl', repo: 'grp/app' });
  try {
    const t = await m.prThreads(r.dir, { branch: 'b1' });
    assert.deepEqual(t.threads.map((x) => [x.id, x.path, x.line, x.resolvable, x.resolved]), [['d1', 'one.txt', 1, true, false], ['d3', null, null, false, false]]);
    await m.prReply(r.dir, { branch: 'b1', threadId: 'd1', body: 'Done' });
    await m.prResolve(r.dir, { branch: 'b1', threadId: 'd1', resolved: true });
    const again = await m.prThreads(r.dir, { branch: 'b1' });
    assert.equal(again.threads[0].resolved, true);
    assert.equal(again.threads[0].comments.length, 2);
  } finally {
    r.cleanup();
  }
});

// ----- notifications -----------------------------------------------------------------------------

test('diffSnapshots: first look is a baseline; then reports PR and branch changes once', () => {
  const prev = {
    branches: { main: { upstream: 'origin/main', sha: 'a', behind: 0 } },
    stale: [],
    forge: 'azure',
    prs: { b1: { ref: '!1', url: 'u', title: 'T', state: 'open', review: null, checks: 'pending', unresolved: 0 } },
  };
  assert.deepEqual(diffSnapshots('/r', null, prev), []);
  const next = {
    branches: { main: { upstream: 'origin/main', sha: 'b', behind: 2 } },
    stale: ['b2'],
    forge: 'azure',
    prs: { b1: { ref: '!1', url: 'u', title: 'T', state: 'open', review: 'approved', checks: 'failure', unresolved: 2 } },
  };
  const ev = diffSnapshots('/r', prev, next);
  assert.deepEqual(ev.map((e) => e.kind).sort(), ['behind', 'checks', 'comments', 'review', 'stack']);
  assert.match(ev.find((e) => e.kind === 'behind').title, /2 new commits on origin\/main/);
  assert.deepEqual(diffSnapshots('/r', next, next), [], 'nothing new, nothing reported');
  const merged = diffSnapshots('/r', next, { ...next, prs: { b1: { ...next.prs.b1, state: 'merged' } } });
  assert.deepEqual(merged.map((e) => e.kind), ['merged']);
});

test('review inbox notifications report new requests and updated requests once', () => {
  const base = { branches: {}, stale: [], prs: {}, reviewInbox: {} };
  const request = { number: 4, ref: '#4', title: 'Review me', updated: 'one', url: 'https://example.test/4' };
  const added = { ...base, reviewInbox: { 4: request } };
  assert.deepEqual(diffSnapshots('/r', base, added).map((e) => e.title), ['Review requested on #4']);
  const changed = { ...base, reviewInbox: { 4: { ...request, updated: 'two' } } };
  assert.deepEqual(diffSnapshots('/r', added, changed).map((e) => e.title), ['#4 changed']);
  assert.deepEqual(diffSnapshots('/r', changed, changed), []);
  assert.deepEqual(diffSnapshots('/r', changed, { ...base, reviewInbox: null }), []);
  const first = { ...base, reviewUpdates: { 4: { ...request, revision: 'one' } } };
  const updated = { ...base, reviewUpdates: { 4: { ...request, revision: 'two' } } };
  assert.deepEqual(diffSnapshots('/r', first, updated).map((e) => e.title), ['#4 changed']);
  assert.equal(diffSnapshots('/r', { ...added, reviewUpdates: first.reviewUpdates }, { ...changed, reviewUpdates: updated.reviewUpdates }).length, 1);
});

test('stale PR alerts use last detected activity and do not repeat until activity changes', () => {
  const now = Date.parse('2025-01-10T00:00:00Z');
  const pr = { number: 1, ref: '#1', title: 'Review', activity: '2025-01-07T00:00:00Z', activitySource: 'host update time' };
  const snapshot = { forge: 'github', reviewUpdates: { 1: pr }, reviewInbox: {} };
  const first = staleReviewEvents('/r', snapshot, new Map(), 3, now);
  assert.equal(first.events.length, 1);
  assert.equal(staleReviewEvents('/r', snapshot, first.alerts, 3, now).events.length, 0);
  const updated = { ...snapshot, reviewUpdates: { 1: { ...pr, activity: '2025-01-09T00:00:00Z' } } };
  const fresh = staleReviewEvents('/r', updated, first.alerts, 3, now);
  assert.equal(fresh.events.length, 0);
  assert.equal(staleReviewEvents('/r', updated, fresh.alerts, 3, now + 3 * 86400000).events.length, 1);
  assert.equal(staleReviewEvents('/r', { forge: 'azure', reviewUpdates: {}, reviewInbox: { 1: { ...pr, updated: pr.activity } } }, new Map(), 3, now).events.length, 0);
});

test('background check: fetches, notices new upstream commits and stale stacks', async () => {
  resetNotifications();
  const r = await makeRepo({});
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-review-clone-'));
  try {
    await r.g('checkout', '-q', 'main');
    assert.equal((await notifyAppMethods.notifyCheck({ paths: [r.dir] })).found, 0);
    // notifyCheck uses the recent list; call checkAll directly with explicit paths.
    assert.deepEqual(await checkAll({ paths: [r.dir], fetch: true }), []);

    await git(os.tmpdir(), ['clone', '-q', r.remote, clone]);
    await git(clone, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'from elsewhere']);
    await git(clone, ['push', '-q', 'origin', 'main']);
    await r.commit('base.txt', 'base 2\n', 'main 2'); // b1 (stacked on main) now needs a sync
    await git(r.dir, ['reset', '-q', '--hard', 'HEAD~1']);
    await r.g('commit', '-q', '--allow-empty', '-m', 'local main 2');

    const found = await checkAll({ paths: [r.dir], fetch: true });
    assert.deepEqual(found.map((e) => e.kind).sort(), ['behind', 'stack']);
    assert.equal(found.find((e) => e.kind === 'behind').branch, 'main');
    assert.equal(found.find((e) => e.kind === 'stack').branch, 'b1');

    const list = await notifyAppMethods.notifications({});
    assert.equal(list.unread, 2);
    assert.equal(list.events[0].repo, path.resolve(r.dir));
    assert.equal((await notifyAppMethods.notifications({ markRead: true })).unread, 0);
    assert.deepEqual(await checkAll({ paths: [r.dir], fetch: true }), [], 'not reported twice');
  } finally {
    r.cleanup();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

test('notification settings are validated and saved', async () => {
  assert.deepEqual(await notifyAppMethods.notifySettings({}), { enabled: true, intervalMin: 10, fetch: true, staleDays: 3 });
  assert.deepEqual(await notifyAppMethods.notifySettings({ intervalMin: 3, enabled: false }), { enabled: false, intervalMin: 3, fetch: true, staleDays: 3 });
  await assert.rejects(notifyAppMethods.notifySettings({ intervalMin: 0 }), /between 1 and 1440/);
  await assert.rejects(notifyAppMethods.notifySettings({ staleDays: 0 }), /between 1 and 3650/);
  assert.equal((await notifyAppMethods.notifications({})).settings.intervalMin, 3);
});
