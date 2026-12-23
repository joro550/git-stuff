// Pull requests for stacks, against a fake GitHub / GitLab API (no network access needed).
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
const { parseRemoteUrl, networkFailure } = await import('../src/forge.js');
const { forgeAppMethods } = await import('../src/forge.js');

// ----- fake API ---------------------------------------------------------------------------

const fake = { prs: [], azPrs: [], seen: [], calls: [], authOk: true, denyRequired: false, hideList: false, denyActivity: false };
let api;
let apiUrl;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handleGitHub(req, res, url, body) {
  if (req.headers.authorization !== 'Bearer gh-test-token') return json(res, 401, { message: 'Bad credentials' });
  const p = url.pathname;
  let mm;
  if (p === '/user') return json(res, 200, { login: 'ada' });
  if (p === '/graphql') return json(res, 200, { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
  if (/\/issues\/\d+\/comments$/.test(p) && req.method === 'GET') return json(res, 200, []);
  if (/\/issues\/\d+\/comments$/.test(p) && req.method === 'POST') return json(res, 201, {});
  if (p === '/search/issues') {
    assert.match(url.searchParams.get('q'), /review-requested:@me/);
    return json(res, 200, { total_count: fake.prs.length, items: fake.prs.map((pr) => ({ number: pr.number, title: pr.title, html_url: pr.html_url })) });
  }
  if (p === '/repos/acme/app/pulls' && req.method === 'GET') return json(res, 200, fake.prs);
  if (p === '/repos/acme/app/releases' && req.method === 'POST') return json(res, 201, { html_url: 'https://github.test/release' });
  if (p === '/repos/acme/app/pulls' && req.method === 'POST') {
    if (fake.prs.some((x) => x.head.ref === body.head && x.state === 'open')) return json(res, 422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] });
    const n = fake.prs.length + 1;
    const pr = { number: n, html_url: `https://github.test/acme/app/pull/${n}`, title: body.title, body: body.body, draft: body.draft, state: 'open', merged_at: null, head: { ref: body.head, sha: `sha${n}`, repo: { full_name: 'acme/app' } }, base: { ref: body.base, sha: 'base-sha' } };
    fake.prs.unshift(pr);
    return json(res, 201, pr);
  }
  if ((mm = p.match(/^\/repos\/acme\/app\/pulls\/(\d+)$/)) && req.method === 'GET') {
    const pr = fake.prs.find((x) => x.number === +mm[1]);
    return pr ? json(res, 200, { ...pr, mergeable: true, mergeable_state: 'clean' }) : json(res, 404, { message: 'Not Found' });
  }
  if ((mm = p.match(/^\/repos\/acme\/app\/pulls\/(\d+)$/)) && req.method === 'PATCH') {
    const pr = fake.prs.find((x) => x.number === +mm[1]);
    if (body.base) pr.base.ref = body.base;
    if (body.body != null) pr.body = body.body;
    return json(res, 200, pr);
  }
  if ((mm = p.match(/^\/repos\/acme\/app\/pulls\/(\d+)\/reviews$/)) && req.method === 'POST') {
    return json(res, 200, { state: body.event });
  }
  if (/\/pulls\/\d+\/requested_reviewers$/.test(p)) {
    if (req.method === 'GET') return json(res, 200, { users: [{ login: 'bob' }] });
    return json(res, 200, {});
  }
  if (/\/pulls\/\d+\/comments$/.test(p) && req.method === 'POST') return json(res, 201, {});
  if (/\/branches\/.*\/protection\/required_status_checks$/.test(p)) {
    return fake.denyRequired ? json(res, 403, { message: 'Forbidden' }) : json(res, 200, { contexts: ['build'] });
  }
  if ((mm = p.match(/^\/repos\/acme\/app\/pulls\/(\d+)\/merge$/)) && req.method === 'PUT') {
    const pr = fake.prs.find((x) => x.number === +mm[1]);
    pr.state = 'closed';
    pr.merged_at = new Date().toISOString();
    return json(res, 200, { merged: true, merge_method: body.merge_method });
  }
  if (/\/check-runs$/.test(p)) return json(res, 200, { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', output: { summary: 'Build output' } }, { name: 'test', status: 'in_progress', conclusion: null }] });
  if (/\/status$/.test(p)) return json(res, 200, { total_count: 0, state: 'pending' });
  if (/\/reviews$/.test(p)) return json(res, 200, [{ user: { login: 'bob' }, state: 'COMMENTED' }, { user: { login: 'bob' }, state: 'APPROVED' }]);
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

function handleGitLab(req, res, url, body) {
  if (req.headers['private-token'] !== 'gl-test-token') return json(res, 401, { message: '401 Unauthorized' });
  const p = decodeURIComponent(url.pathname);
  let mm;
  if (p === '/user') return json(res, 200, { username: 'ada' });
  if (p === '/api/graphql' && req.method === 'POST') return json(res, 200, { data: { mergeRequestRequestChanges: { errors: [] } } });
  if (p === '/projects/group/sub/app/merge_requests' && req.method === 'GET') return json(res, 200, fake.hideList && url.searchParams.get('state') === 'all' ? [] : fake.prs);
  if (p === '/projects/group/sub/app/releases' && req.method === 'POST') return json(res, 201, { _links: { self: 'https://gitlab.test/release' } });
  if (p === '/projects/group/sub/app/merge_requests' && req.method === 'POST') {
    const iid = fake.prs.length + 1;
    const mr = { iid, web_url: `https://gitlab.test/group/sub/app/-/merge_requests/${iid}`, title: body.title, description: body.description, state: 'opened', draft: body.title.startsWith('Draft:'), source_branch: body.source_branch, target_branch: body.target_branch, sha: `sha${iid}` };
    fake.prs.unshift(mr);
    return json(res, 201, mr);
  }
  if ((mm = p.match(/^\/projects\/group\/sub\/app\/merge_requests\/(\d+)\/approve$/)) && req.method === 'POST') {
    return json(res, 201, { approved: true });
  }
  if ((mm = p.match(/^\/projects\/group\/sub\/app\/merge_requests\/(\d+)\/merge$/)) && req.method === 'PUT') {
    const mr = fake.prs.find((x) => x.iid === +mm[1]);
    mr.state = 'merged';
    return json(res, 200, mr);
  }
  if (/\/merge_requests\/\d+\/(discussions|notes)$/.test(p) && req.method === 'POST') return json(res, 201, {});
  if (p === '/projects/group/sub/app/pipelines/12/jobs') return json(res, 200, [{ id: 33, name: 'compile', status: 'failed' }]);
  if (p === '/projects/group/sub/app/jobs/33/trace') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(fake.jobLog || 'GitLab job log'); }
  if ((mm = p.match(/^\/projects\/group\/sub\/app\/merge_requests\/(\d+)$/))) {
    const mr = fake.prs.find((x) => x.iid === +mm[1]);
    if (req.method === 'PUT') {
      if (body.target_branch) mr.target_branch = body.target_branch;
      if (body.description != null) mr.description = body.description;
      if (body.reviewer_ids) mr.reviewers = body.reviewer_ids.map((id) => ({ id, username: `user${id}` }));
      if (p.endsWith('/merge')) {
        mr.state = 'merged';
        return json(res, 200, mr);
      }
    }
    if (req.method === 'POST' && p.endsWith('/approve')) return json(res, 201, { approved: true });
    return json(res, 200, { ...mr, diff_refs: { base_sha: 'merge-base', start_sha: 'base-sha', head_sha: mr.sha }, head_pipeline: mr.head_pipeline || { status: 'failed' } });
  }
  if (/\/approvals$/.test(p)) return json(res, 200, { approved: false, user_has_approved: false });
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

function handleAzure(req, res, url, body) {
  if (req.headers.authorization !== `Basic ${Buffer.from(':az-test-token').toString('base64')}`) return json(res, 401, { message: 'Bad credentials' });
  const p = decodeURIComponent(url.pathname);
  if (p === '/org/_apis/connectionData') return json(res, 200, { authenticatedUser: { id: 'user-id' } });
  if (/\/_apis\/git\/repositories\/app\/refs$/i.test(p) && req.method === 'POST') return json(res, 200, { value: [{ success: true }] });
  if (p === '/org/My Project/_apis/policy/evaluations') return json(res, 200, { value: [{ status: 'rejected', context: { buildId: 7 }, configuration: { isBlocking: true, type: { displayName: 'Build' } } }] });
  if (p === '/org/My Project/_apis/build/builds/7/timeline') return json(res, 200, { records: [{ type: 'Job', name: 'Compile', result: 'failed', log: { id: 9 }, issues: [{ type: 'error', message: 'Compilation failed' }] }] });
  if (p === '/org/My Project/_apis/build/builds/7/logs/9') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('Azure job log'); }
  if (/\/pullrequests$/i.test(p) && req.method === 'GET') return json(res, 200, { value: fake.hideList && url.searchParams.get('searchCriteria.status') === 'all' ? [] : fake.azPrs });
  if (/\/pullrequests\/1$/i.test(p) && req.method === 'GET') return json(res, 200, { ...fake.azPrs[0], mergeStatus: 'conflicts' });
  if (/\/pullrequests\/1\/statuses$/i.test(p)) return json(res, 200, { value: [{ state: 'failed', context: { name: 'CI' }, targetUrl: 'https://example.test/ci' }] });
  if (/\/pullrequests\/1\/iterations$/i.test(p) && req.method === 'GET') return fake.denyActivity ? json(res, 403, { message: 'Forbidden' }) : json(res, 200, { value: [{ createdDate: '2025-01-03T00:00:00Z' }] });
  if (/\/pullrequests\/1\/threads$/i.test(p) && req.method === 'GET') return json(res, 200, { value: [{ comments: [{ lastUpdatedDate: '2025-01-05T00:00:00Z' }] }] });
  if (/\/pullrequests\/1\/threads$/i.test(p) && req.method === 'POST') return json(res, 200, {});
  if (/\/pullrequests\/1\/reviewers$/i.test(p) && req.method === 'GET') return json(res, 200, { value: [{ id: '00000000-0000-0000-0000-000000000001', displayName: 'Bob' }] });
  if (/\/pullrequests\/1\/reviewers\/00000000-0000-0000-0000-000000000001$/i.test(p) && ['PUT', 'DELETE'].includes(req.method)) return json(res, 200, {});
  if (/\/pullrequests\/1\/reviewers\/user-id$/i.test(p) && req.method === 'PUT') return json(res, 200, { vote: body.vote });
  return json(res, 404, { message: `Not Found: ${req.method} ${p}` });
}

before(async () => {
  api = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : {};
      fake.seen.push(`${req.method} ${url.pathname}`);
      fake.calls.push({ method: req.method, path: url.pathname, body });
      if (url.pathname.startsWith('/gh')) return handleGitHub(req, res, new URL(req.url.slice(3), 'http://x'), body);
      if (url.pathname.startsWith('/gl/api/v4')) return handleGitLab(req, res, new URL(req.url.slice('/gl/api/v4'.length), 'http://x'), body);
      if (url.pathname.startsWith('/gl')) return handleGitLab(req, res, new URL(req.url.slice(3), 'http://x'), body);
      if (url.pathname.startsWith('/az')) return handleAzure(req, res, new URL(req.url.slice(3), 'http://x'), body);
      json(res, 404, {});
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});

after(() => {
  api.close();
  fs.rmSync(home, { recursive: true, force: true });
});

// ----- repo helpers -----------------------------------------------------------------------

async function makeRepo(type) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-forge-'));
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-forge-remote-'));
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
  await g('config', 'gitstuff.forge.type', type);
  await g('config', 'gitstuff.forge.api', `${apiUrl}/${type === 'github' ? 'gh' : 'gl/api/v4'}`);
  await g('config', 'gitstuff.forge.repo', type === 'github' ? 'acme/app' : 'group/sub/app');
  await commit('base.txt', 'base\n', 'main 1');
  await g('push', '-q', '-u', 'origin', 'main');
  await m.createBranch(dir, { name: 'b1', checkout: true });
  await g('config', 'branch.b1.gitstuff-parent', 'main');
  await commit('one.txt', 'one\n', 'Add the one feature\n\nLonger explanation.');
  await m.createBranch(dir, { name: 'b2', checkout: true });
  await g('config', 'branch.b2.gitstuff-parent', 'b1');
  await commit('two.txt', 'two\n', 'b2 part A');
  await commit('two.txt', 'two!\n', 'b2 part B');
  return { dir, remote, g, commit, cleanup: () => [dir, remote].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}

// ----- tests ---------------------------------------------------------------------------------

test('remote URL parsing', () => {
  assert.deepEqual(parseRemoteUrl('git@github.com:acme/app.git'), { host: 'github.com', path: 'acme/app' });
  assert.deepEqual(parseRemoteUrl('https://user@gitlab.example.com/group/sub/app.git'), { host: 'gitlab.example.com', path: 'group/sub/app' });
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com:22/acme/app'), { host: 'github.com', path: 'acme/app' });
  assert.equal(parseRemoteUrl('C:\\repos\\app'), null);
});

test('network diagnostics classify nested connection and certificate failures', () => {
  const connect = networkFailure({ cause: { code: 'ETIMEDOUT', errors: [{ code: 'ECONNREFUSED' }] } });
  assert.deepEqual(connect.codes, ['ETIMEDOUT', 'ECONNREFUSED']);
  assert.match(connect.hint, /VPN.*firewall.*proxy/);
  assert.match(networkFailure({ cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }).hint, /certificate/);
  assert.match(networkFailure({ cause: { code: 'ENOTFOUND' } }).hint, /DNS/);
});

test('GitHub: submit opens one PR per stacked branch targeting its parent, then lands a merged one', async () => {
  fake.prs = [];
  const r = await makeRepo('github');
  try {
    const info = await m.forgeInfo(r.dir);
    assert.equal(info.type, 'github');
    assert.equal(info.hasToken, true);
    assert.equal(info.token, undefined, 'token is never sent to the browser');
    assert.equal((await m.forgeTest(r.dir)).user, 'ada');

    const res = await m.stackSubmit(r.dir, { branch: 'main' });
    assert.deepEqual(Object.keys(res.prs), ['b1', 'b2']);
    const [pr2, pr1] = fake.prs;
    assert.equal(pr1.head.ref, 'b1');
    assert.equal(pr1.base.ref, 'main');
    assert.equal(pr1.title, 'Add the one feature');
    assert.match(pr1.body, /^Longer explanation\./);
    assert.equal(pr2.base.ref, 'b1', 'second PR targets the first branch');
    assert.equal(pr2.title, 'B2');
    assert.match(pr2.body, /- b2 part A\n- b2 part B/);
    for (const pr of [pr1, pr2]) {
      assert.match(pr.body, /<!-- gitstuff-stack -->[\s\S]*#1 `b1`[\s\S]*#2 `b2`[\s\S]*<!-- \/gitstuff-stack -->/);
    }
    assert.match(pr2.body, /\*\*#2 `b2`\*\* 👈 this PR/);
    assert.equal((await git(r.remote, ['-c', 'safe.bareRepository=all', 'rev-parse', 'b2'])).stdout.trim(), await r.g('rev-parse', 'b2'), 'branches were pushed');

    const status = await m.stackPRs(r.dir);
    assert.equal(status.prs.b1.ref, '#1');
    assert.equal(status.prs.b1.checks, 'pending');
    assert.equal(status.prs.b1.review, 'approved');

    // Submitting again updates in place (no duplicate PRs, stack section not duplicated).
    await m.stackSubmit(r.dir, { branch: 'main' });
    assert.equal(fake.prs.length, 2);
    assert.equal(pr1.body.split('<!-- gitstuff-stack -->').length, 2);

    // b1 gets squash-merged on the server.
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-forge-clone-'));
    const c = async (...a) => (await git(clone, a)).stdout.trim();
    await git(os.tmpdir(), ['clone', '-q', r.remote, clone]);
    await c('config', 'user.name', 'T');
    await c('config', 'user.email', 't@t');
    await c('merge', '-q', '--squash', 'origin/b1');
    await c('commit', '-q', '-m', 'Add the one feature (#1)');
    await c('push', '-q', 'origin', 'main');
    fs.rmSync(clone, { recursive: true, force: true });
    pr1.state = 'closed';
    pr1.merged_at = new Date().toISOString();
    assert.equal((await m.stackPRs(r.dir)).prs.b1.state, 'merged');

    const landed = await m.stackLand(r.dir, { branch: 'b1' });
    assert.equal(pr2.base.ref, 'main', 'PR above was retargeted before anything else');
    assert.ok(!landed.stopped, landed.output);
    assert.equal((await git(r.dir, ['rev-parse', '-q', '--verify', 'refs/heads/b1'], { allowFail: true })).code, 1);
    assert.equal(await r.g('config', 'branch.b2.gitstuff-parent'), 'main');
    assert.deepEqual((await r.g('log', '--format=%s', 'main..b2')).split('\n'), ['b2 part B', 'b2 part A']);
    assert.equal(await r.g('log', '-1', '--format=%s', 'main'), 'Add the one feature (#1)', 'main was updated from the remote');
  } finally {
    r.cleanup();
  }
});

test('GitLab: merge requests with nested group paths, draft titles and pipeline status', async () => {
  fake.prs = [];
  const r = await makeRepo('gitlab');
  try {
    await m.stackSubmit(r.dir, { branch: 'main', draft: true });
    const [mr2, mr1] = fake.prs;
    assert.equal(mr1.source_branch, 'b1');
    assert.equal(mr1.target_branch, 'main');
    assert.equal(mr2.target_branch, 'b1');
    assert.match(mr1.title, /^Draft: /);
    assert.match(mr2.description, /\*\*!2 `b2`\*\* 👈 this MR/);
    const status = await m.stackPRs(r.dir);
    assert.equal(status.prs.b2.state, 'draft');
    assert.equal(status.prs.b2.checks, 'failure');
  } finally {
    r.cleanup();
  }
});

test('approve and complete a pull request from the interface RPC', async () => {
  fake.prs = [];
  const r = await makeRepo('github');
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    await m.prCreate(r.dir, { branch: 'b1', base: 'main', title: 'Review me', body: 'Please approve', push: false });
    const pr = fake.prs[0];
    assert.equal((await m.prApprove(r.dir, { number: pr.number })).approved, true);
    assert.equal(fake.seen.includes('POST /gh/repos/acme/app/pulls/1/reviews'), true);
    assert.equal((await m.prMerge(r.dir, { number: pr.number, method: 'squash' })).merged, true);
    assert.equal(pr.merged_at !== null, true);
  } finally {
    r.cleanup();
  }
});

test('review operations expose checks, preserve diff identity and reject stale actions', async () => {
  fake.prs = [];
  fake.calls = [];
  const r = await makeRepo('github');
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    await m.prCreate(r.dir, { branch: 'b1', base: 'main', title: 'Review me', push: false });
    const pr = fake.prs[0];
    const params = { number: pr.number, sha: pr.head.sha };
    assert.equal((await m.prReviewers(r.dir, params)).reviewers[0].id, 'bob');
    await m.prSetReviewer(r.dir, { ...params, action: 'add', id: 'alice' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith('/requested_reviewers') && c.method === 'POST').body, { reviewers: ['alice'] });
    await assert.rejects(m.prSetReviewer(r.dir, { ...params, sha: 'stale', action: 'remove', id: 'bob' }), /changed/);
    const status = await m.prStatus(r.dir, params);
    assert.equal(status.sha, pr.head.sha);
    assert.deepEqual(status.blockers, []);
    assert.deepEqual(status.warnings, []);
    assert.deepEqual(status.checks.map((c) => [c.name, c.status, c.required]), [['build', 'success', true], ['test', 'in_progress', false]]);
    assert.deepEqual(status.checks[0].details, ['Build output']);
    fake.denyRequired = true;
    assert.match((await m.prStatus(r.dir, params)).warnings[0], /Required checks.*403/);
    fake.denyRequired = false;
    await m.prRequestChanges(r.dir, { ...params, body: 'Please fix this' });
    assert.equal(fake.calls.findLast((c) => c.path.endsWith('/reviews')).body.event, 'REQUEST_CHANGES');
    await m.prComment(r.dir, { number: pr.number, body: 'General feedback' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith('/issues/1/comments') && c.method === 'POST').body, { body: 'General feedback' });
    await assert.rejects(m.prComment(r.dir, { number: pr.number, body: '   ' }), /Write a comment/);
    await m.prInlineComment(r.dir, { ...params, baseSha: 'base-sha', path: 'one.txt', oldPath: 'one.txt', side: 'new', line: 3, oldLine: null, newLine: 3, body: 'A comment' });
    const comment = fake.calls.findLast((c) => c.path.endsWith('/comments')).body;
    assert.deepEqual(comment, { body: 'A comment', commit_id: pr.head.sha, path: 'one.txt', line: 3, side: 'RIGHT' });
    await assert.rejects(m.prInlineComment(r.dir, { ...params, sha: 'old', baseSha: 'base-sha', path: 'one.txt', oldPath: 'one.txt', side: 'new', line: 3, newLine: 3, body: 'A comment' }), /changed/);
    await assert.rejects(m.prMerge(r.dir, { ...params, sha: 'old' }), /changed/);
    const inbox = await m.prInbox(r.dir);
    assert.equal(inbox.prs[0].number, pr.number);
    assert.equal(inbox.truncated, false);
  } finally {
    fake.denyRequired = false;
    r.cleanup();
  }
});

test('review uses the current remote PR head when the local branch is stale', async () => {
  fake.prs = [];
  const r = await makeRepo('github');
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    await m.prCreate(r.dir, { branch: 'b1', base: 'main', title: 'Review me', push: false });
    const pr = fake.prs[0];
    pr.base.sha = await r.g('rev-parse', 'main');
    pr.head.sha = await r.g('rev-parse', 'b2');
    await r.g('push', '-q', 'origin', 'b2:refs/heads/b1');

    const result = await m.prThreads(r.dir, { number: pr.number });
    assert.equal(result.local, 'b1');
    assert.equal(result.diffHead, 'origin/b1');
    assert.equal(result.diffHeadSha, pr.head.sha);
    assert.equal(result.headMatches, true);
    assert.equal(result.baseMatches, true);

    pr.head.sha = 'unavailable-head';
    const unavailable = await m.prThreads(r.dir, { number: pr.number });
    assert.equal(unavailable.diffHead, 'b1');
    assert.equal(unavailable.headMatches, false);
  } finally {
    r.cleanup();
  }
});

test('Docker PR resolution fetches the exact head and rejects a stale selection', async () => {
  fake.prs = [];
  const r = await makeRepo('github');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstuff-pr-docker-'));
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    const clone = path.join(temp, 'clone');
    await git(temp, ['clone', '-q', '--branch', 'b1', r.remote, clone]);
    await git(clone, ['config', 'user.name', 'T']);
    await git(clone, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(clone, 'new.txt'), 'new remote commit');
    await git(clone, ['add', '.']);
    await git(clone, ['commit', '-qm', 'remote']);
    const sha = (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim();
    await git(clone, ['push', '-q', 'origin', 'b1']);
    fake.prs = [{
      number: 1, title: 'Run me', state: 'open', html_url: 'https://github.test/pr/1',
      head: { ref: 'b1', sha, repo: { full_name: 'acme/app' } },
      base: { ref: 'main', sha: await r.g('rev-parse', 'main') },
    }];
    const result = await m.prDockerHead(r.dir, { number: 1, sha });
    assert.equal(result.sha, sha);
    assert.equal(result.baseSha, fake.prs[0].base.sha);
    assert.equal(await r.g('rev-parse', 'refs/remotes/origin/b1'), sha);
    await assert.rejects(m.prDockerHead(r.dir, { number: 1, sha: 'stale' }), /changed/);
  } finally {
    r.cleanup();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('PR verification resolves GitLab base metadata when list results omit it', async () => {
  const r = await makeRepo('gitlab');
  try {
    const sha = await r.g('rev-parse', 'b1');
    fake.prs = [{ iid: 1, title: 'Verify', state: 'opened', web_url: 'https://gitlab.test/mr/1',
      source_branch: 'b1', target_branch: 'main', sha }];
    const result = await m.prDockerHead(r.dir, { number: 1, sha, includeBase: true });
    assert.equal(result.sha, sha);
    assert.equal(result.baseSha, 'base-sha');
    assert.equal(result.forge.type, 'gitlab');
  } finally { r.cleanup(); }
});

test('release notes and confirmed publishing use the exact target across providers', async () => {
  for (const type of ['github', 'gitlab', 'azure']) {
    fake.calls = [];
    fake.prs = [];
    fake.azPrs = [];
    const r = await makeRepo(type === 'azure' ? 'github' : type);
    try {
      if (type === 'azure') {
        await r.g('config', 'gitstuff.forge.type', 'azure');
        await r.g('config', 'gitstuff.forge.api', `${apiUrl}/az/org`);
        await r.g('config', 'gitstuff.forge.repo', 'My Project/app');
      }
      const sha = await r.g('rev-parse', 'b1');
      if (type === 'github') fake.prs = [{ number: 2, title: 'Feature', merged_at: '2026-01-01', merge_commit_sha: sha, html_url: 'https://github.test/pr/2' }];
      else if (type === 'gitlab') fake.prs = [{ iid: 2, title: 'Feature', merge_commit_sha: sha, web_url: 'https://gitlab.test/mr/2' }];
      else fake.azPrs = [{ pullRequestId: 2, title: 'Feature', lastMergeCommit: { commitId: sha } }];
      const generated = await m.releaseNotes(r.dir, { from: 'main', to: 'b1' });
      assert.equal(generated.toSha, sha);
      assert.equal(generated.count, 1);
      assert.match(generated.notes, /Feature/);
      const tag = `release-${type}`;
      const published = await m.publishRelease(r.dir, { tag, title: 'Release', sha, notes: generated.notes });
      assert.equal(published.type, type);
      if (type === 'azure') {
        const update = fake.calls.findLast((c) => c.path.endsWith('/refs') && c.method === 'POST');
        assert.equal(update.body[0].newObjectId, sha);
      } else {
        const remote = (await git(r.remote, ['--git-dir', r.remote, 'rev-parse', `refs/tags/${tag}`])).stdout.trim();
        assert.equal(remote, sha);
        await assert.rejects(m.publishRelease(r.dir, { tag, title: 'Release', sha, notes: '' }), /already exists/);
      }
    } finally {
      r.cleanup();
    }
  }
});

test('GitLab review requests and inline discussions use current diff refs', async () => {
  fake.prs = [];
  fake.calls = [];
  const r = await makeRepo('gitlab');
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    await m.prCreate(r.dir, { branch: 'b1', base: 'main', title: 'Review me', push: false });
    const mr = fake.prs[0];
    const params = { number: mr.iid, sha: mr.sha };
    mr.head_pipeline = { id: 12, status: 'failed' };
    const job = (await m.prStatus(r.dir, params)).checks.find((c) => c.name === 'compile');
    assert.equal((await m.prCheckLog(r.dir, { ...params, source: job.source })).text, 'GitLab job log');
    fake.jobLog = 'x'.repeat(256 * 1024 + 1);
    assert.match((await m.prCheckLog(r.dir, { ...params, source: job.source })).text, /\[Log truncated at 256 KiB\]$/);
    fake.jobLog = null;
    await assert.rejects(m.prCheckLog(r.dir, { ...params, source: { type: 'gitlab', project: 'group/sub/app', job: 34 } }), /no longer available/);
    mr.reviewers = [{ id: 2, username: 'bob' }];
    await m.prSetReviewer(r.dir, { ...params, action: 'add', id: '3' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith(`/merge_requests/${mr.iid}`) && c.method === 'PUT').body.reviewer_ids, [2, 3]);
    assert.equal((await m.prReviewers(r.dir, params)).reviewers.length, 2);
    await m.prRequestChanges(r.dir, { ...params, body: 'Please fix this' });
    assert.ok(fake.calls.some((c) => c.path === '/gl/api/graphql' && c.body.query.includes('mergeRequestRequestChanges')));
    await m.prComment(r.dir, { number: mr.iid, body: 'General feedback' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith('/notes') && c.method === 'POST').body, { body: 'General feedback' });
    await m.prInlineComment(r.dir, { ...params, baseSha: 'base-sha', path: 'one.txt', oldPath: 'old.txt', side: 'old', line: 2, oldLine: 2, newLine: null, body: 'A comment' });
    const position = fake.calls.findLast((c) => c.path.endsWith('/discussions')).body.position;
    assert.deepEqual(position, { position_type: 'text', base_sha: 'merge-base', start_sha: 'base-sha', head_sha: mr.sha, old_path: 'old.txt', new_path: 'one.txt', old_line: 2 });
    await assert.rejects(m.prInlineComment(r.dir, { ...params, baseSha: 'stale', path: 'one.txt', oldPath: 'one.txt', side: 'new', line: 1, newLine: 1, body: 'A comment' }), /changed/);
    assert.equal((await m.prInbox(r.dir)).prs[0].number, mr.iid);
    fake.hideList = true;
    assert.equal((await m.prStatus(r.dir, params)).sha, mr.sha);
  } finally {
    fake.hideList = false;
    fake.jobLog = null;
    r.cleanup();
  }
});

test('GitHub fork pull requests open from their pull ref without using a same-named local branch', async () => {
  fake.prs = [];
  const r = await makeRepo('github');
  try {
    await r.g('push', '-q', '-u', 'origin', 'b1');
    await m.prCreate(r.dir, { branch: 'b1', base: 'main', title: 'Fork review', push: false });
    const pr = fake.prs[0];
    pr.head.sha = await r.g('rev-parse', 'b1');
    pr.base.sha = await r.g('rev-parse', 'main');
    pr.head.repo.full_name = 'other/fork';
    await git(r.remote, [`--git-dir=${r.remote}`, 'update-ref', 'refs/pull/1/head', pr.head.sha]);
    const result = await m.prThreads(r.dir, { number: 1 });
    assert.equal(result.pr.fork, true);
    assert.equal(result.local, null);
    assert.equal(result.diffHeadSha, pr.head.sha);
    assert.equal(result.baseMatches, true);
    assert.match(result.diffHead, /gitstuff-pr\/1$/);
  } finally {
    r.cleanup();
  }
});

test('Azure review operations use votes, line contexts, policies and reviewer identity', async () => {
  fake.calls = [];
  fake.azPrs = [{ pullRequestId: 1, title: 'Review me', status: 'active', creationDate: '2025-01-01T00:00:00Z', sourceRefName: 'refs/heads/b1', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'head-sha' }, lastMergeTargetCommit: { commitId: 'base-sha' }, repository: { project: { id: 'project-id' } }, reviewers: [{ id: 'user-id', vote: 0 }] }];
  const r = await makeRepo('github');
  try {
    await r.g('config', 'gitstuff.forge.type', 'azure');
    await r.g('config', 'gitstuff.forge.api', `${apiUrl}/az/org`);
    await r.g('config', 'gitstuff.forge.repo', 'My Project/app');
    const params = { number: 1, sha: 'head-sha' };
    const reviewer = '00000000-0000-0000-0000-000000000001';
    assert.equal((await m.prReviewers(r.dir, params)).reviewers[0].id, reviewer);
    await m.prSetReviewer(r.dir, { ...params, action: 'remove', id: reviewer });
    assert.ok(fake.calls.some((c) => c.method === 'DELETE' && c.path.endsWith(`/reviewers/${reviewer}`)));
    const status = await m.prStatus(r.dir, params);
    assert.ok(status.blockers.some((b) => b.includes('Build: rejected')));
    assert.ok(status.blockers.some((b) => b.includes('conflicts')));
    assert.ok(status.checks.some((c) => c.name === 'CI' && c.status === 'failed'));
    assert.ok(status.checks.some((c) => c.name === '7: Compile' && c.details.includes('Compilation failed')));
    const job = status.checks.find((c) => c.name === '7: Compile');
    assert.equal((await m.prCheckLog(r.dir, { ...params, source: job.source })).text, 'Azure job log');
    await m.prRequestChanges(r.dir, { ...params, body: 'Please fix' });
    assert.equal(fake.calls.findLast((c) => c.path.endsWith('/reviewers/user-id')).body.vote, -5);
    await m.prComment(r.dir, { number: 1, body: 'General feedback' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith('/threads') && c.method === 'POST').body.comments[0], { parentCommentId: 0, content: 'General feedback', commentType: 1 });
    await m.prInlineComment(r.dir, { ...params, baseSha: 'base-sha', path: 'one.txt', oldPath: 'one.txt', side: 'new', line: 4, oldLine: null, newLine: 4, body: 'A comment' });
    assert.deepEqual(fake.calls.findLast((c) => c.path.endsWith('/threads')).body.threadContext, { filePath: '/one.txt', rightFileStart: { line: 4, offset: 1 }, rightFileEnd: { line: 4, offset: 1 } });
    assert.equal((await m.prInbox(r.dir)).prs[0].number, 1);
    assert.equal((await m.prUpdates(r.dir)).prs[0].activity, '2025-01-05T00:00:00.000Z');
    fake.denyActivity = true;
    const unavailable = await m.prUpdates(r.dir);
    assert.equal(unavailable.prs[0].activity, null);
    assert.match(unavailable.warnings[0], /403/);
    fake.denyActivity = false;
    fake.azPrs[0].reviewers[0].vote = 10;
    assert.equal((await m.prInbox(r.dir)).prs.length, 0);
    fake.hideList = true;
    assert.equal((await m.prStatus(r.dir, params)).sha, 'head-sha');
  } finally {
    fake.hideList = false;
    fake.denyActivity = false;
    r.cleanup();
  }
});

test('missing token / bad token are reported, not thrown, by stackPRs', async () => {
  const r = await makeRepo('github');
  const saved = process.env.GITHUB_TOKEN;
  try {
    delete process.env.GITHUB_TOKEN;
    const s = await m.stackPRs(r.dir);
    assert.equal(s.forge.hasToken, false);
    process.env.GITHUB_TOKEN = 'wrong';
    const bad = await m.stackPRs(r.dir);
    assert.match(bad.forge.error, /401: Bad credentials/);
  } finally {
    process.env.GITHUB_TOKEN = saved;
    r.cleanup();
  }
});

test('saved tokens are stored per host and never returned', async () => {
  await forgeAppMethods.forgeSave({ host: 'gitlab.example.com', type: 'gitlab', token: 'secret' });
  const { hosts } = await forgeAppMethods.forgeHosts();
  assert.deepEqual(hosts, [{ host: 'gitlab.example.com', type: 'gitlab', apiUrl: null, hasToken: true }]);
  assert.ok(!JSON.stringify(hosts).includes('secret'));
  await assert.rejects(forgeAppMethods.forgeSave({ host: 'https://bad host' }), /host name/);
  await forgeAppMethods.forgeRemove({ host: 'gitlab.example.com' });
  assert.deepEqual((await forgeAppMethods.forgeHosts()).hosts, []);
});
