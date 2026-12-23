// Code hosting (GitHub / GitLab / Azure DevOps): pull requests for stacked branches and their reviews.
//
// The repository is detected from its remote URL. Per-repo overrides (git config --local):
//   gitstuff.forge.type   github | gitlab | azure
//   gitstuff.forge.api    API base URL, e.g. https://github.example.com/api/v3,
//                         or for Azure DevOps the organisation/collection URL (https://dev.azure.com/org)
//   gitstuff.forge.repo   owner/repo (GitHub), group/subgroup/project (GitLab), project/repo (Azure DevOps)
//   gitstuff.forge.remote remote to use (default: origin)
// Tokens: saved in ~/.gitstuff.json per host, or GITHUB_TOKEN / GH_TOKEN / GITLAB_TOKEN /
// AZURE_DEVOPS_TOKEN / AZURE_DEVOPS_EXT_PAT. Tokens never leave the server: the UI only learns
// whether one is configured.

import { git, gitOut, safeRef } from './git.js';
import { loadStore, saveStore } from './store.js';
import { readStackConfig, childrenOf, pushBranch, effectiveBase, stackMethods } from './stack.js';
import { repoMethods } from './repo.js';
import { appMethods } from './app.js';
import os from 'node:os';

const MARK_START = '<!-- gitstuff-stack -->';
const MARK_END = '<!-- /gitstuff-stack -->';

async function cfg(cwd, key) {
  const r = await git(cwd, ['config', '--get', key], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function parseRemoteUrl(url) {
  if (!url) return null;
  let m = url.match(/^[\w.-]+@([^:/]+):(.+?)(?:\.git)?\/?$/); // git@host:owner/repo.git
  if (m) return { host: m[1].toLowerCase(), path: m[2] };
  m = url.match(/^(?:ssh|git|https?):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/);
  if (m) return { host: m[1].toLowerCase(), path: m[2] };
  return null;
}

const enc = encodeURIComponent;
const dec = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Azure DevOps remotes:
 *   https://dev.azure.com/{org}/{project}/_git/{repo}        (project may be omitted when it equals repo)
 *   https://{org}.visualstudio.com/[DefaultCollection/]{project}/_git/{repo}
 *   git@ssh.dev.azure.com:v3/{org}/{project}/{repo}           {org}@vs-ssh.visualstudio.com:v3/{org}/{project}/{repo}
 *   https://server/{collection...}/{project}/_git/{repo}      (Azure DevOps Server)
 */
export function parseAzure(parsed) {
  if (!parsed) return null;
  const { host } = parsed;
  const segs = parsed.path.split('/').filter(Boolean).map(dec);
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
    if (segs[0] !== 'v3' || segs.length < 4) return null;
    const [, org, project, repo] = segs;
    return host === 'ssh.dev.azure.com'
      ? { apiUrl: `https://dev.azure.com/${enc(org)}`, tokenHost: 'dev.azure.com', project, repo }
      : { apiUrl: `https://${org}.visualstudio.com`, tokenHost: `${org}.visualstudio.com`, project, repo };
  }
  const gi = segs.indexOf('_git');
  if (gi === -1 || gi + 1 >= segs.length) return null;
  const repo = segs[gi + 1];
  if (host === 'dev.azure.com') {
    if (gi < 1) return null;
    return { apiUrl: `https://dev.azure.com/${enc(segs[0])}`, tokenHost: host, project: gi >= 2 ? segs[gi - 1] : repo, repo };
  }
  if (host.endsWith('.visualstudio.com')) {
    const coll = segs[0] === 'DefaultCollection' ? '/DefaultCollection' : '';
    const hasProject = gi >= 1 && !(gi === 1 && coll);
    return { apiUrl: `https://${host}${coll}`, tokenHost: host, project: hasProject ? segs[gi - 1] : repo, repo };
  }
  // Azure DevOps Server: everything before the project is the collection path.
  const prefix = segs.slice(0, gi >= 2 ? gi - 1 : gi);
  return { apiUrl: `https://${host}/${prefix.map(enc).join('/')}`.replace(/\/$/, ''), tokenHost: host, project: gi >= 2 ? segs[gi - 1] : repo, repo };
}

const ENV_TOKENS = {
  github: () => process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  gitlab: () => process.env.GITLAB_TOKEN,
  azure: () => process.env.AZURE_DEVOPS_TOKEN || process.env.AZURE_DEVOPS_EXT_PAT,
};

export const FORGE_LABEL = { github: 'GitHub', gitlab: 'GitLab', azure: 'Azure DevOps' };

/** Work out which forge/repo this repository lives on. Never throws: returns { error } instead. */
export async function detectForge(cwd) {
  const remote = (await cfg(cwd, 'gitstuff.forge.remote')) || 'origin';
  const url = await cfg(cwd, `remote.${remote}.url`);
  const parsed = parseRemoteUrl(url);
  const store = await loadStore();
  let type = await cfg(cwd, 'gitstuff.forge.type');
  let apiUrl = await cfg(cwd, 'gitstuff.forge.api');
  const repoOverride = await cfg(cwd, 'gitstuff.forge.repo');
  const azure = parseAzure(parsed);
  if (!type && azure) type = 'azure';

  if (type === 'azure') {
    const [project, repoName] = repoOverride ? repoOverride.split('/').map(dec) : [azure?.project, azure?.repo];
    apiUrl = (apiUrl || azure?.apiUrl || '').replace(/\/+$/, '');
    if (!apiUrl || !project || !repoName) return { error: `Could not work out the Azure DevOps organisation/project from the ${remote} remote. Set gitstuff.forge.api and gitstuff.forge.repo.`, remote };
    const host = azure?.tokenHost || new URL(apiUrl).host;
    const saved = store.forges?.[host] || {};
    if (saved.apiUrl && !(await cfg(cwd, 'gitstuff.forge.api'))) apiUrl = saved.apiUrl.replace(/\/+$/, '');
    return {
      type, host, repo: `${project}/${repoName}`, project, repoName, apiUrl, remote,
      token: saved.token || ENV_TOKENS.azure() || null,
      webUrl: `${apiUrl}/${enc(project)}/_git/${enc(repoName)}`,
    };
  }

  const repo = repoOverride || parsed?.path || null;
  const host = parsed?.host || (apiUrl ? new URL(apiUrl).host : null);
  if (!host || !repo) return { error: `No ${remote} remote on GitHub, GitLab or Azure DevOps was found`, remote };
  const saved = store.forges?.[host] || {};
  type ||= saved.type || (host.includes('gitlab') ? 'gitlab' : host.includes('github') ? 'github' : null);
  if (!type) return { error: `Don't know whether ${host} is GitHub, GitLab or Azure DevOps. Set it under Settings → Code hosting.`, host, remote };
  apiUrl ||= saved.apiUrl || (type === 'github' ? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`) : `https://${host}/api/v4`);
  const token = saved.token || ENV_TOKENS[type]?.() || null;
  const webUrl = `https://${host}/${repo}`;
  return { type, host, repo, apiUrl: apiUrl.replace(/\/+$/, ''), token, webUrl, remote };
}

function publicInfo(f) {
  const { token, ...rest } = f;
  return { ...rest, hasToken: !!token };
}

// ----- HTTP clients ---------------------------------------------------------------------

export function networkFailure(err) {
  const codes = new Set();
  const seen = new Set();
  function collect(e) {
    if (!e || seen.has(e)) return;
    seen.add(e);
    if (typeof e.code === 'string') codes.add(e.code);
    if (e.name === 'TimeoutError') codes.add('ETIMEDOUT');
    collect(e.cause);
    for (const child of e.errors || []) collect(child);
  }
  collect(err);
  const all = [...codes];
  const has = (pattern) => all.some((code) => pattern.test(code));
  const hint = has(/CERT|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED/)
    ? 'TLS certificate verification failed. Ask your network administrator about the trusted certificate chain.'
    : has(/ENOTFOUND|EAI_AGAIN/)
      ? 'DNS lookup failed. Check your VPN and DNS settings.'
      : has(/ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ECONNRESET/)
        ? 'The connection failed. Check VPN routing, firewall rules and proxy requirements.'
        : 'Check VPN, DNS, firewall and proxy settings.';
  return { codes: all, hint };
}

async function request(f, method, pathOrUrl, body, { text: asText = false } = {}) {
  if (!f.token) throw new Error(`No access token for ${f.host}. Add one under Settings → Code hosting.`);
  const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : f.apiUrl + pathOrUrl;
  const headers = { 'User-Agent': 'gitstuff', 'Content-Type': 'application/json', Accept: 'application/json' };
  if (f.type === 'github') {
    headers.Authorization = `Bearer ${f.token}`;
    headers.Accept = 'application/vnd.github+json';
    headers['X-GitHub-Api-Version'] = '2022-11-28';
  } else if (f.type === 'azure') {
    headers.Authorization = `Basic ${Buffer.from(`:${f.token}`).toString('base64')}`;
  } else headers['PRIVATE-TOKEN'] = f.token;
  let res;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    const failure = networkFailure(err);
    throw new Error(`Could not reach ${f.apiUrl}: ${failure.codes.join(', ') || err.cause?.message || err.message}. ${failure.hint}`);
  }
  const label = FORGE_LABEL[f.type];
  // Azure DevOps answers a bad/expired token with a sign-in page instead of an error status.
  if (f.type === 'azure' && (res.status === 203 || /text\/html/.test(res.headers.get('content-type') || ''))) {
    throw new Error('Azure DevOps did not accept the access token (it returned a sign-in page). Check that the token is valid and has the Code (Read & write) scope.');
  }
  if (res.ok && asText) {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const decoder = new TextDecoder();
    let result = '';
    let size = 0;
    const limit = 256 * 1024;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - size;
      result += decoder.decode(value.subarray(0, remaining), { stream: true });
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return result + '\n\n[Log truncated at 256 KiB]';
      }
    }
    return result + decoder.decode();
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = json?.errors?.map?.((e) => e.message || e.code).filter(Boolean).join('; ');
    const msg = json?.message || json?.error || text.slice(0, 200);
    throw new Error(`${label} ${res.status}: ${[].concat(msg).join(' ')}${detail ? ` (${detail})` : ''}`);
  }
  return json;
}

function githubGraphqlUrl(f) {
  if (f.apiUrl === 'https://api.github.com') return 'https://api.github.com/graphql';
  if (/\/api\/v3$/.test(f.apiUrl)) return f.apiUrl.replace(/\/api\/v3$/, '/api/graphql');
  return `${f.apiUrl}/graphql`;
}

async function graphql(f, query, variables) {
  const r = await request(f, 'POST', githubGraphqlUrl(f), { query, variables });
  if (r?.errors?.length) throw new Error(`GitHub: ${r.errors.map((e) => e.message).join('; ')}`);
  return r.data;
}

/** Azure DevOps repository-scoped API path (api-version appended). */
const az = (f, rest, version = '7.1') => `/${enc(f.project)}/_apis/git/repositories/${enc(f.repoName)}${rest}${rest.includes('?') ? '&' : '?'}api-version=${version}`;

/** Azure DevOps descriptions are limited to 4000 characters: shorten the text, keep the stack map. */
function clipAzure(body) {
  if (!body || body.length <= 4000) return body;
  const i = body.indexOf(MARK_START);
  if (i === -1) return body.slice(0, 3999) + '…';
  const tail = body.slice(i);
  if (tail.length > 3900) return body.slice(0, 3999) + '…';
  return body.slice(0, 4000 - tail.length - 3).trimEnd() + '…\n\n' + tail;
}

const AZ_POLICY = { approved: 'success', rejected: 'failure', broken: 'failure', running: 'pending', queued: 'pending' };
const AZ_STATUS = { succeeded: 'success', failed: 'failure', error: 'failure', pending: 'pending' };
const worst = (states) => (states.includes('failure') ? 'failure' : states.includes('pending') ? 'pending' : states.length ? 'success' : null);

const project = (f) => `/projects/${encodeURIComponent(f.repo)}`;

function summarizeGitHubChecks(runs, status) {
  const all = [...(runs?.check_runs || []).map((r) => (r.status !== 'completed' ? 'pending' : ['failure', 'cancelled', 'timed_out', 'action_required'].includes(r.conclusion) ? 'failure' : 'success'))];
  if (status?.total_count) all.push(status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure');
  if (!all.length) return null;
  return all.includes('failure') ? 'failure' : all.includes('pending') ? 'pending' : 'success';
}

const GITLAB_PIPELINE = { success: 'success', failed: 'failure', canceled: 'failure', running: 'pending', pending: 'pending', created: 'pending', preparing: 'pending', waiting_for_resource: 'pending', scheduled: 'pending', manual: 'pending' };

function githubPr(f, p) {
  return {
    number: p.number, ref: `#${p.number}`, url: p.html_url, title: p.title, body: p.body || '',
    state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
    head: p.head.ref, base: p.base.ref, baseSha: p.base.sha || null, sha: p.head.sha,
    author: p.user?.login || null, updated: p.updated_at || null,
    fork: !!p.head.repo && p.head.repo.full_name.toLowerCase() !== f.repo.toLowerCase(),
  };
}

function gitlabPr(m) {
  return {
    number: m.iid, ref: `!${m.iid}`, url: m.web_url, title: m.title, body: m.description || '',
    state: m.state === 'merged' ? 'merged' : m.state === 'opened' ? (m.draft || m.work_in_progress ? 'draft' : 'open') : 'closed',
    head: m.source_branch, base: m.target_branch, baseSha: m.diff_refs?.start_sha || null, sha: m.sha,
    fork: !!m.source_project_id && !!m.target_project_id && m.source_project_id !== m.target_project_id,
    author: m.author?.username || m.author?.name || null, updated: m.updated_at || null,
  };
}

function azurePr(f, p) {
  const strip = (ref) => String(ref || '').replace(/^refs\/heads\//, '');
  return {
    number: p.pullRequestId, ref: `!${p.pullRequestId}`, url: `${f.webUrl}/pullrequest/${p.pullRequestId}`,
    title: p.title, body: p.description || '',
    state: p.status === 'completed' ? 'merged' : p.status === 'abandoned' ? 'closed' : p.isDraft ? 'draft' : 'open',
    head: strip(p.sourceRefName), base: strip(p.targetRefName),
    baseSha: p.lastMergeTargetCommit?.commitId || null, sha: p.lastMergeSourceCommit?.commitId || null,
    author: p.createdBy?.displayName || p.createdBy?.uniqueName || null, updated: p.creationDate || null,
    projectId: p.repository?.project?.id || null, votes: (p.reviewers || []).map((x) => x.vote),
  };
}

const providers = {
  github: {
    async list(f) {
      const prs = await request(f, 'GET', `/repos/${f.repo}/pulls?state=all&per_page=100&sort=updated&direction=desc`);
      return prs
        .filter((p) => !p.head.repo || p.head.repo.full_name.toLowerCase() === f.repo.toLowerCase())
        .map((p) => githubPr(f, p));
    },
    async details(f, pr) {
      const [runs, status, reviews] = await Promise.all([
        request(f, 'GET', `/repos/${f.repo}/commits/${pr.sha}/check-runs?per_page=100`).catch(() => null),
        request(f, 'GET', `/repos/${f.repo}/commits/${pr.sha}/status`).catch(() => null),
        request(f, 'GET', `/repos/${f.repo}/pulls/${pr.number}/reviews?per_page=100`).catch(() => []),
      ]);
      const latest = {};
      for (const r of reviews || []) if (r.state !== 'COMMENTED' && r.user) latest[r.user.login] = r.state;
      const states = Object.values(latest);
      return {
        checks: summarizeGitHubChecks(runs, status),
        review: states.includes('CHANGES_REQUESTED') ? 'changes_requested' : states.includes('APPROVED') ? 'approved' : null,
      };
    },
    create: (f, { head, base, title, body, draft }) => request(f, 'POST', `/repos/${f.repo}/pulls`, { head, base, title, body, draft: !!draft }).then((p) => ({ number: p.number, ref: `#${p.number}`, url: p.html_url })),
    update: (f, number, { base, body }) => request(f, 'PATCH', `/repos/${f.repo}/pulls/${number}`, { ...(base ? { base } : {}), ...(body != null ? { body } : {}) }),
    approve: (f, number) => request(f, 'POST', `/repos/${f.repo}/pulls/${number}/reviews`, { event: 'APPROVE' }),
    merge: (f, number, method, sha) => request(f, 'PUT', `/repos/${f.repo}/pulls/${number}/merge`, { merge_method: method || 'merge', sha }),
    whoami: (f) => request(f, 'GET', '/user').then((u) => u.login),
  },
  gitlab: {
    async list(f) {
      const mrs = await request(f, 'GET', `${project(f)}/merge_requests?state=all&per_page=100&order_by=updated_at`);
      return mrs.map(gitlabPr);
    },
    async details(f, pr) {
      const [mr, approvals] = await Promise.all([
        request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`).catch(() => null),
        request(f, 'GET', `${project(f)}/merge_requests/${pr.number}/approvals`).catch(() => null),
      ]);
      return {
        checks: mr?.head_pipeline ? GITLAB_PIPELINE[mr.head_pipeline.status] || null : null,
        review: approvals?.approved ? 'approved' : null,
      };
    },
    create: (f, { head, base, title, body, draft }) => request(f, 'POST', `${project(f)}/merge_requests`, {
      source_branch: head, target_branch: base, title: draft ? `Draft: ${title}` : title, description: body,
    }).then((m) => ({ number: m.iid, ref: `!${m.iid}`, url: m.web_url })),
    update: (f, number, { base, body }) => request(f, 'PUT', `${project(f)}/merge_requests/${number}`, { ...(base ? { target_branch: base } : {}), ...(body != null ? { description: body } : {}) }),
    approve: (f, number) => request(f, 'POST', `${project(f)}/merge_requests/${number}/approve`),
    merge: (f, number, method, sha) => request(f, 'PUT', `${project(f)}/merge_requests/${number}/merge`, {
      squash: method === 'squash', sha,
    }),
    whoami: (f) => request(f, 'GET', '/user').then((u) => u.username),

    async threads(f, pr) {
      const ds = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}/discussions?per_page=100`);
      return ds.map((d) => {
        const notes = (d.notes || []).filter((n) => !n.system);
        if (!notes.length) return null;
        const pos = notes[0].position;
        const resolvable = notes.some((n) => n.resolvable);
        return {
          id: d.id,
          path: pos ? pos.new_path || pos.old_path : null,
          line: pos ? pos.new_line ?? pos.old_line ?? null : null,
          side: pos && pos.new_line == null && pos.old_line != null ? 'old' : 'new',
          outdated: false,
          resolvable,
          resolved: resolvable && notes.filter((n) => n.resolvable).every((n) => n.resolved),
          url: `${pr.url}#note_${notes[0].id}`,
          comments: notes.map((n) => ({ id: n.id, author: n.author?.username || n.author?.name, body: n.body, date: n.created_at })),
        };
      }).filter(Boolean);
    },
    reply: (f, pr, t, body) => request(f, 'POST', `${project(f)}/merge_requests/${pr.number}/discussions/${enc(t.id)}/notes`, { body }),
    resolve: (f, pr, t, resolved) => request(f, 'PUT', `${project(f)}/merge_requests/${pr.number}/discussions/${enc(t.id)}?resolved=${resolved}`),
    comment: (f, pr, body) => request(f, 'POST', `${project(f)}/merge_requests/${pr.number}/notes`, { body }),
  },

  azure: {
    async list(f) {
      const r = await request(f, 'GET', az(f, '/pullrequests?searchCriteria.status=all&$top=200'));
      return (r?.value || []).map((p) => azurePr(f, p));
    },
    async details(f, pr) {
      const artifact = enc(`vstfs:///CodeReview/CodeReviewId/${pr.projectId}/${pr.number}`);
      const [policies, statuses] = await Promise.all([
        pr.projectId ? request(f, 'GET', `/${enc(f.project)}/_apis/policy/evaluations?artifactId=${artifact}&api-version=7.1-preview.1`).catch(() => null) : null,
        request(f, 'GET', az(f, `/pullRequests/${pr.number}/statuses`)).catch(() => null),
      ]);
      const states = [
        ...(policies?.value || []).filter((e) => ['Build', 'Status'].includes(e.configuration?.type?.displayName)).map((e) => AZ_POLICY[e.status]).filter(Boolean),
        ...(statuses?.value || []).map((s) => AZ_STATUS[s.state]).filter(Boolean),
      ];
      const votes = pr.votes || [];
      return {
        checks: worst(states),
        review: votes.some((v) => v < 0) ? 'changes_requested' : votes.some((v) => v > 0) ? 'approved' : null,
      };
    },
    create: (f, { head, base, title, body, draft }) => request(f, 'POST', az(f, '/pullrequests'), {
      sourceRefName: `refs/heads/${head}`, targetRefName: `refs/heads/${base}`, title, description: clipAzure(body), isDraft: !!draft,
    }).then((p) => ({ number: p.pullRequestId, ref: `!${p.pullRequestId}`, url: `${f.webUrl}/pullrequest/${p.pullRequestId}` })),
    update: (f, number, { base, body }) => request(f, 'PATCH', az(f, `/pullrequests/${number}`), {
      ...(base ? { targetRefName: `refs/heads/${base}` } : {}), ...(body != null ? { description: clipAzure(body) } : {}),
    }),
    approve: async (f, number) => {
      const identity = await request(f, 'GET', '/_apis/connectionData?api-version=7.1-preview');
      const id = identity?.authenticatedUser?.id;
      if (!id) throw new Error('Could not determine your Azure DevOps identity');
      return request(f, 'PUT', az(f, `/pullRequests/${number}/reviewers/${enc(id)}`), { vote: 10 });
    },
    merge: (f, number, _method, sha) => request(f, 'PATCH', az(f, `/pullRequests/${number}`), { status: 'completed', lastMergeSourceCommit: { commitId: sha } }),
    whoami: (f) => request(f, 'GET', '/_apis/connectionData?api-version=7.1-preview').then((d) => d?.authenticatedUser?.providerDisplayName || d?.authenticatedUser?.customDisplayName || 'unknown user'),

    async threads(f, pr) {
      const r = await request(f, 'GET', az(f, `/pullRequests/${pr.number}/threads`));
      const OPEN = ['active', 'pending'];
      const DONE = ['fixed', 'wontFix', 'closed', 'byDesign'];
      return (r?.value || []).map((t) => {
        if (t.isDeleted) return null;
        const comments = (t.comments || []).filter((c) => !c.isDeleted && c.commentType !== 'system');
        if (!comments.length) return null;
        const ctx = t.threadContext;
        const right = ctx?.rightFileStart?.line;
        const left = ctx?.leftFileStart?.line;
        const resolvable = OPEN.includes(t.status) || DONE.includes(t.status);
        return {
          id: t.id,
          path: ctx?.filePath ? ctx.filePath.replace(/^\//, '') : null,
          line: right ?? left ?? null,
          side: right == null && left != null ? 'old' : 'new',
          outdated: false,
          resolvable,
          resolved: DONE.includes(t.status),
          url: `${pr.url}?discussionId=${t.id}`,
          firstComment: comments[0].id,
          comments: comments.map((c) => ({ id: c.id, author: c.author?.displayName, body: c.content, date: c.publishedDate })),
        };
      }).filter(Boolean);
    },
    reply: (f, pr, t, body) => request(f, 'POST', az(f, `/pullRequests/${pr.number}/threads/${t.id}/comments`), { content: body, parentCommentId: t.firstComment || 1, commentType: 1 }),
    resolve: (f, pr, t, resolved) => request(f, 'PATCH', az(f, `/pullRequests/${pr.number}/threads/${t.id}`), { status: resolved ? 'fixed' : 'active' }),
    comment: (f, pr, body) => request(f, 'POST', az(f, `/pullRequests/${pr.number}/threads`), { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 'active' }),
  },
};

// GitHub review threads need GraphQL (the REST API does not expose resolution state).
const GH_THREADS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine diffSide
    comments(first:100){nodes{databaseId body author{login} createdAt url}}}}}}}`;

Object.assign(providers.github, {
  async inbox(f) {
    const q = enc(`repo:${f.repo} is:pr is:open review-requested:@me`);
    const result = await request(f, 'GET', `/search/issues?q=${q}&per_page=100&sort=updated&order=desc`);
    return {
      prs: (result.items || []).map((p) => ({ number: p.number, ref: `#${p.number}`, title: p.title, url: p.html_url, author: p.user?.login || null, updated: p.updated_at || null, state: p.draft ? 'draft' : 'open' })),
      truncated: result.total_count > (result.items || []).length || !!result.incomplete_results,
    };
  },
  async threads(f, pr) {
    const [owner, name] = f.repo.split('/');
    const [data, issueComments] = await Promise.all([
      graphql(f, GH_THREADS, { owner, name, number: pr.number }),
      request(f, 'GET', `/repos/${f.repo}/issues/${pr.number}/comments?per_page=100`).catch(() => []),
    ]);
    const threads = (data?.repository?.pullRequest?.reviewThreads?.nodes || []).map((t) => ({
      id: t.id,
      path: t.path,
      line: t.line ?? t.originalLine ?? null,
      side: t.diffSide === 'LEFT' ? 'old' : 'new',
      outdated: !!t.isOutdated,
      resolvable: true,
      resolved: !!t.isResolved,
      url: t.comments.nodes[0]?.url || pr.url,
      firstComment: t.comments.nodes[0]?.databaseId,
      comments: t.comments.nodes.map((c) => ({ id: c.databaseId, author: c.author?.login, body: c.body, date: c.createdAt, url: c.url })),
    }));
    if (issueComments?.length) {
      threads.push({
        id: 'conversation',
        path: null,
        line: null,
        side: 'new',
        outdated: false,
        resolvable: false,
        resolved: false,
        url: pr.url,
        comments: issueComments.map((c) => ({ id: c.id, author: c.user?.login, body: c.body, date: c.created_at, url: c.html_url })),
      });
    }
    return threads;
  },
  reply: (f, pr, t, body) => (t.id === 'conversation'
    ? request(f, 'POST', `/repos/${f.repo}/issues/${pr.number}/comments`, { body })
    : request(f, 'POST', `/repos/${f.repo}/pulls/${pr.number}/comments/${t.firstComment}/replies`, { body })),
  resolve: (f, _pr, t, resolved) => graphql(f, `mutation($id:ID!){${resolved ? 'resolveReviewThread' : 'unresolveReviewThread'}(input:{threadId:$id}){thread{isResolved}}}`, { id: t.id }),
  comment: (f, pr, body) => request(f, 'POST', `/repos/${f.repo}/issues/${pr.number}/comments`, { body }),
});

async function statusRequests(entries) {
  const results = await Promise.allSettled(entries.map(([, run]) => run()));
  const data = {};
  const warnings = [];
  results.forEach((result, i) => {
    const name = entries[i][0];
    if (result.status === 'fulfilled') data[name] = result.value;
    else warnings.push(`${name}: ${result.reason.message}`);
  });
  return { data, warnings };
}

Object.assign(providers.github, {
  requestChanges: (f, pr, body) => request(f, 'POST', `/repos/${f.repo}/pulls/${pr.number}/reviews`, { event: 'REQUEST_CHANGES', body, commit_id: pr.sha }),
  inline: (f, pr, p) => request(f, 'POST', `/repos/${f.repo}/pulls/${pr.number}/comments`, {
    body: p.body, commit_id: pr.sha, path: p.path, line: p.line, side: p.side === 'old' ? 'LEFT' : 'RIGHT',
  }),
  async status(f, pr) {
    const { data, warnings } = await statusRequests([
      ['Pull request', () => request(f, 'GET', `/repos/${f.repo}/pulls/${pr.number}`)],
      ['Check runs', () => request(f, 'GET', `/repos/${f.repo}/commits/${pr.sha}/check-runs?per_page=100`)],
      ['Commit statuses', () => request(f, 'GET', `/repos/${f.repo}/commits/${pr.sha}/status?per_page=100`)],
      ['Required checks', () => request(f, 'GET', `/repos/${f.repo}/branches/${enc(pr.base)}/protection/required_status_checks`)],
    ]);
    const required = data['Required checks'] ? new Set([
      ...(data['Required checks'].contexts || []),
      ...(data['Required checks'].checks || []).map((c) => c.context),
    ]) : null;
    const checks = [
      ...(data['Check runs']?.check_runs || []).map((run) => ({
        name: run.name, status: run.status === 'completed' ? run.conclusion : run.status,
        url: run.html_url || run.details_url || null, required: required ? required.has(run.name) : null,
        details: [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean),
      })),
      ...(data['Commit statuses']?.statuses || []).map((status) => ({
        name: status.context, status: status.state, url: status.target_url || null,
        required: required ? required.has(status.context) : null,
      })),
    ];
    const state = data['Pull request']?.mergeable_state;
    const blockers = [];
    if (data['Pull request']?.mergeable === false) blockers.push('The pull request has merge conflicts.');
    if (state && !['clean', 'unstable'].includes(state)) blockers.push(`Merge status: ${state}.`);
    return { checks, blockers, warnings };
  },
});

Object.assign(providers.gitlab, {
  async inbox(f) {
    const user = await providers.gitlab.whoami(f);
    const items = await request(f, 'GET', `${project(f)}/merge_requests?state=opened&scope=all&reviewer_username=${enc(user)}&per_page=100`);
    const approvals = [];
    for (let i = 0; i < items.length; i += 8) {
      approvals.push(...await Promise.all(items.slice(i, i + 8).map((p) => request(f, 'GET', `${project(f)}/merge_requests/${p.iid}/approvals`))));
    }
    if (approvals.some((a) => typeof a?.user_has_approved !== 'boolean')) throw new Error('GitLab did not report whether you have approved each merge request.');
    return {
      prs: items.filter((_, i) => !approvals[i].user_has_approved).map((p) => ({ number: p.iid, ref: `!${p.iid}`, title: p.title, url: p.web_url, author: p.author?.username || null, updated: p.updated_at || null, state: p.draft || p.work_in_progress ? 'draft' : 'open' })),
      truncated: items.length === 100,
    };
  },
  async requestChanges(f, pr, body) {
    if (!/\/api\/v4$/.test(f.apiUrl)) throw new Error('GitLab request changes requires an API URL ending in /api/v4');
    await providers.gitlab.comment(f, pr, body);
    try {
      const result = await request(f, 'POST', f.apiUrl.replace(/\/api\/v4$/, '/api/graphql'), {
        query: 'mutation($path:ID!,$iid:String!){mergeRequestRequestChanges(input:{projectPath:$path,iid:$iid}){errors}}',
        variables: { path: f.repo, iid: String(pr.number) },
      });
      const errors = [...(result?.errors || []).map((e) => e.message), ...(result?.data?.mergeRequestRequestChanges?.errors || [])];
      if (errors.length || !result?.data?.mergeRequestRequestChanges) throw new Error(errors.join('; ') || 'No mutation result');
    } catch (err) {
      throw new Error(`Comment posted, but requesting changes failed: ${err.message}`);
    }
  },
  async inline(f, pr, p) {
    const mr = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`);
    const refs = mr?.diff_refs;
    if (!refs?.base_sha || !refs?.start_sha || refs.head_sha !== pr.sha || refs.start_sha !== p.baseSha) throw new Error('The merge request diff has changed or is not ready. Reload and try again.');
    return request(f, 'POST', `${project(f)}/merge_requests/${pr.number}/discussions`, {
      body: p.body,
      position: {
        position_type: 'text', base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: refs.head_sha,
        old_path: p.oldPath, new_path: p.path,
        ...(p.oldLine ? { old_line: p.oldLine } : {}), ...(p.newLine ? { new_line: p.newLine } : {}),
      },
    });
  },
  async status(f, pr) {
    const { data, warnings } = await statusRequests([
      ['Merge request', () => request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`)],
      ['Approvals', () => request(f, 'GET', `${project(f)}/merge_requests/${pr.number}/approvals`)],
    ]);
    const mr = data['Merge request'];
    const checks = [];
    if (mr?.head_pipeline?.id) {
      const pipelineProject = mr.head_pipeline.project_id || f.repo;
      try {
        const jobs = await request(f, 'GET', `/projects/${enc(pipelineProject)}/pipelines/${mr.head_pipeline.id}/jobs?per_page=100`);
        checks.push(...jobs.map((j) => ({ name: j.name, status: j.status, url: j.web_url || null, required: j.allow_failure == null ? null : !j.allow_failure,
          ...(Number.isSafeInteger(j.id) ? { source: { type: 'gitlab', project: String(pipelineProject), job: j.id } } : {}) })));
      } catch (err) {
        warnings.push(`Pipeline jobs: ${err.message}`);
      }
    } else if (mr?.head_pipeline) {
      checks.push({ name: 'Pipeline', status: mr.head_pipeline.status, url: mr.head_pipeline.web_url || null, required: null });
    }
    const blockers = [];
    if (mr?.detailed_merge_status && mr.detailed_merge_status !== 'mergeable') blockers.push(`Merge status: ${mr.detailed_merge_status}.`);
    if (data.Approvals?.approvals_left > 0) blockers.push(`${data.Approvals.approvals_left} required approval(s) remaining.`);
    return { checks, blockers, warnings };
  },
});

Object.assign(providers.azure, {
  async lastActivity(f, pr) {
    const [iterations, threads] = await Promise.all([
      request(f, 'GET', az(f, `/pullRequests/${pr.number}/iterations`)),
      request(f, 'GET', az(f, `/pullRequests/${pr.number}/threads`)),
    ]);
    const dates = [
      pr.updated,
      ...(iterations?.value || []).map((item) => item.createdDate),
      ...(threads?.value || []).flatMap((thread) => [
        thread.publishedDate, thread.lastUpdatedDate,
        ...(thread.comments || []).flatMap((comment) => [comment.publishedDate, comment.lastUpdatedDate]),
      ]),
    ].map((value) => Date.parse(value)).filter(Number.isFinite);
    if (!dates.length) throw new Error('No activity timestamps were returned');
    return new Date(Math.max(...dates)).toISOString();
  },
  async inbox(f) {
    const identity = await request(f, 'GET', '/_apis/connectionData?api-version=7.1-preview');
    const id = identity?.authenticatedUser?.id;
    if (!id) throw new Error('Could not determine your Azure DevOps identity');
    const result = await request(f, 'GET', az(f, `/pullrequests?searchCriteria.status=active&searchCriteria.reviewerId=${enc(id)}&$top=200`));
    const items = result?.value || [];
    return {
      prs: items.filter((p) => (p.reviewers || []).some((r) => String(r.id).toLowerCase() === String(id).toLowerCase() && r.vote === 0)).map((p) => ({
        number: p.pullRequestId, ref: `!${p.pullRequestId}`, title: p.title,
        url: `${f.webUrl}/pullrequest/${p.pullRequestId}`, author: p.createdBy?.displayName || null, updated: p.creationDate || null,
        state: p.isDraft ? 'draft' : 'open',
        revision: JSON.stringify([p.lastMergeSourceCommit?.commitId, p.lastMergeTargetCommit?.commitId, p.title, p.description, p.isDraft, p.reviewers]),
      })),
      truncated: items.length === 200,
    };
  },
  async requestChanges(f, pr, body) {
    const identity = await request(f, 'GET', '/_apis/connectionData?api-version=7.1-preview');
    const id = identity?.authenticatedUser?.id;
    if (!id) throw new Error('Could not determine your Azure DevOps identity');
    await providers.azure.comment(f, pr, body);
    try {
      await request(f, 'PUT', az(f, `/pullRequests/${pr.number}/reviewers/${enc(id)}`), { vote: -5 });
    } catch (err) {
      throw new Error(`Comment posted, but requesting changes failed: ${err.message}`);
    }
  },
  inline: (f, pr, p) => {
    const side = p.side === 'old' ? 'left' : 'right';
    const point = { line: p.line, offset: 1 };
    return request(f, 'POST', az(f, `/pullRequests/${pr.number}/threads`), {
      comments: [{ parentCommentId: 0, content: p.body, commentType: 1 }],
      status: 'active',
      threadContext: { filePath: `/${p.side === 'old' ? p.oldPath : p.path}`, [`${side}FileStart`]: point, [`${side}FileEnd`]: point },
    });
  },
  async status(f, pr) {
    const artifact = enc(`vstfs:///CodeReview/CodeReviewId/${pr.projectId}/${pr.number}`);
    const entries = [
      ['Pull request', () => request(f, 'GET', az(f, `/pullRequests/${pr.number}`))],
      ['Statuses', () => request(f, 'GET', az(f, `/pullRequests/${pr.number}/statuses`))],
    ];
    if (pr.projectId) entries.push(['Policies', () => request(f, 'GET', `/${enc(f.project)}/_apis/policy/evaluations?artifactId=${artifact}&api-version=7.1-preview.1`)]);
    const { data, warnings } = await statusRequests(entries);
    if (!pr.projectId) warnings.push('Policies: project ID is unavailable.');
    const checks = [
      ...(data.Policies?.value || []).map((p) => ({
        name: p.configuration?.settings?.displayName || p.configuration?.type?.displayName || 'Policy',
        status: p.status, url: p._links?.web?.href || null, required: p.configuration?.isBlocking ?? null,
      })),
      ...(data.Statuses?.value || []).map((s) => ({
        name: [s.context?.genre, s.context?.name].filter(Boolean).join(' / ') || 'Status',
        status: s.state, url: s.targetUrl || null, required: null,
      })),
    ];
    const builds = [...new Set((data.Policies?.value || []).map((p) => Number(p.context?.buildId)).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (builds.length > 10) warnings.push('Build jobs: only the first 10 builds are shown.');
    const timelines = await statusRequests(builds.slice(0, 10).map((id) => [
      `Build ${id} jobs`, () => request(f, 'GET', `/${enc(f.project)}/_apis/build/builds/${id}/timeline?api-version=7.1`),
    ]));
    warnings.push(...timelines.warnings);
    for (const id of builds.slice(0, 10)) {
      for (const record of timelines.data[`Build ${id} jobs`]?.records || []) {
        if (!['job', 'task'].includes(String(record.type || '').toLowerCase())) continue;
        checks.push({
          name: `${id}: ${record.name}`, status: record.result || record.state,
          url: `${f.apiUrl}/${enc(f.project)}/_build/results?buildId=${id}&view=logs`,
          required: null, details: (record.issues || []).filter((issue) => issue.type === 'error').map((issue) => issue.message).filter(Boolean),
          ...(Number.isSafeInteger(record.log?.id) ? { source: { type: 'azure', build: id, log: record.log.id } } : {}),
        });
      }
    }
    const blockers = checks.filter((c) => c.required && c.status !== 'approved').map((c) => `${c.name}: ${c.status}`);
    const state = data['Pull request']?.mergeStatus;
    if (state && state !== 'succeeded') blockers.push(`Merge status: ${state}.`);
    return { checks, blockers, warnings };
  },
});

// ----- helpers ------------------------------------------------------------------------------

/** Branch name on the remote (honours a differently named upstream). */
async function remoteName(cwd, branch) {
  const merge = await cfg(cwd, `branch.${branch}.merge`);
  return merge ? merge.replace(/^refs\/heads\//, '') : branch;
}

/** Pick the PR for each branch: an open one if any, else the most recently updated. */
function byBranch(prs, branches) {
  const out = {};
  for (const b of branches) {
    const mine = prs.filter((p) => p.head === b);
    out[b] = mine.find((p) => p.state === 'open' || p.state === 'draft') || mine[0] || null;
  }
  return out;
}

function findNode(nodes, name) {
  for (const n of nodes) {
    if (n.name === name) return n;
    const c = findNode(n.children || [], name);
    if (c) return c;
  }
  return null;
}

function preorder(node) {
  return [node, ...(node.children || []).flatMap(preorder)];
}

/** Markdown overview of the stack, inserted into every PR description. */
function stackSection(f, root, prOf, current) {
  const lines = [MARK_START, `**Stack** (kept up to date by gitstuff)`, ''];
  const walk = (n, depth) => {
    const pr = prOf[n.name];
    const label = pr ? `${pr.ref} \`${n.name}\`` : `\`${n.name}\``;
    lines.push(`${'  '.repeat(depth)}- ${n.name === current ? `**${label}** 👈 this ${f.type === 'gitlab' ? 'MR' : 'PR'}` : label}`);
    for (const c of n.children || []) walk(c, depth + 1);
  };
  walk(root, 0);
  lines.push('', MARK_END);
  return lines.join('\n');
}

function withSection(body, section) {
  const start = body.indexOf(MARK_START);
  const end = body.indexOf(MARK_END);
  if (start !== -1 && end > start) return body.slice(0, start) + section + body.slice(end + MARK_END.length);
  return `${body.trim()}${body.trim() ? '\n\n' : ''}${section}`;
}

async function ownCommits(cwd, branch, parent) {
  const { bases } = await readStackConfig(cwd);
  const base = await effectiveBase(cwd, `refs/heads/${branch}`, `refs/heads/${parent}`, bases[branch]);
  const out = await gitOut(cwd, ['log', '--reverse', '--format=%s%x1f%b%x1e', `${base}..refs/heads/${branch}`]);
  return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [subject, body] = r.split('\x1f');
    return { subject, body: (body || '').trim() };
  });
}

function humanize(branch) {
  const s = branch.replace(/^[\w-]+\//, '').replace(/[-_]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

async function connectedForge(cwd) {
  const f = await detectForge(cwd);
  if (f.error) throw new Error(f.error);
  if (!f.token) throw new Error(`No access token for ${f.host}. Add one under Settings → Code hosting.`);
  return f;
}

/**
 * The PR given by number, or the one opened from local `branch` (open/draft preferred).
 * p: { number } | { branch }. Throws with a readable message otherwise.
 */
async function prFor(cwd, p) {
  const f = await connectedForge(cwd);
  const prs = await providers[f.type].list(f);
  const word = f.type === 'gitlab' ? 'merge request' : 'pull request';
  if (p.number != null && p.number !== '') {
    let pr = prs.find((x) => String(x.number) === String(p.number));
    if (!pr && /^\d+$/.test(String(p.number))) {
      const number = enc(String(p.number));
      if (f.type === 'github') pr = githubPr(f, await request(f, 'GET', `/repos/${f.repo}/pulls/${number}`));
      else if (f.type === 'gitlab') pr = gitlabPr(await request(f, 'GET', `${project(f)}/merge_requests/${number}`));
      else if (f.type === 'azure') pr = azurePr(f, await request(f, 'GET', az(f, `/pullRequests/${number}`)));
    }
    if (!pr) throw new Error(`${word[0].toUpperCase()}${word.slice(1)} ${p.number} was not found`);
    return { f, pr };
  }
  const branch = safeRef(p.branch, 'branch');
  const head = await remoteName(cwd, branch);
  const pr = byBranch(prs, [head])[head];
  if (!pr) throw new Error(`No ${word} found for ${branch}`);
  return { f, pr };
}

/** Local branches that track `remote`/`head` (or are simply called `head`). */
async function localBranchesFor(cwd, remote) {
  const out = await gitOut(cwd, ['for-each-ref', '--format=%(refname:short)%1f%(upstream)', 'refs/heads']);
  const map = {}; // remote branch name -> local branch
  for (const line of out.split('\n').filter(Boolean)) {
    const [local, upstream] = line.split('\x1f');
    const prefix = `refs/remotes/${remote}/`;
    if (upstream?.startsWith(prefix)) map[upstream.slice(prefix.length)] ??= local;
  }
  for (const line of out.split('\n').filter(Boolean)) {
    const local = line.split('\x1f')[0];
    map[local] ??= local;
  }
  return map;
}

const refSha = async (cwd, ref) => (await git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true })).stdout.trim() || null;

/** Make sure refs/remotes/<remote>/<name> exists and is at `sha` (when known); fetch it if not. */
async function ensureRemoteBranch(cwd, remote, name, sha) {
  const ref = `refs/remotes/${remote}/${name}`;
  let cur = await refSha(cwd, ref);
  if (!cur || (sha && cur !== sha)) {
    await git(cwd, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${name}:${ref}`], { allowFail: true, timeout: 120000, env: { GIT_TERMINAL_PROMPT: '0' } });
    cur = await refSha(cwd, ref);
  }
  return cur ? `${remote}/${name}` : null;
}

async function ensureForgePull(cwd, remote, pr, type) {
  const ref = `refs/remotes/${remote}/gitstuff-pr/${pr.number}`;
  let sha = await refSha(cwd, ref);
  if (!sha || sha !== pr.sha) {
    const source = type === 'github' ? `refs/pull/${pr.number}/head` : `refs/merge-requests/${pr.number}/head`;
    const result = await git(cwd, ['fetch', '--quiet', '--no-tags', remote, `+${source}:${ref}`], { allowFail: true, timeout: 120000, env: { GIT_TERMINAL_PROMPT: '0' } });
    if (result.code !== 0) throw new Error(`Could not fetch ${pr.ref} from ${remote}: ${result.stderr.trim()}`);
    sha = await refSha(cwd, ref);
  }
  if (!sha || sha !== pr.sha) throw new Error(`The fetched ${pr.ref} does not match the current pull request head. Reload and try again.`);
  return ref;
}

/** Branches on `remote` (names without the remote prefix), and its default branch if known. */
async function remoteBranches(cwd, remote) {
  const out = await gitOut(cwd, ['for-each-ref', '--format=%(refname)%1f%(symref)', `refs/remotes/${remote}`]);
  const prefix = `refs/remotes/${remote}/`;
  let def = null;
  const names = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, symref] = line.split('\x1f');
    const name = ref.slice(prefix.length);
    if (name === 'HEAD') def = symref ? symref.slice(prefix.length) : null;
    else names.push(name);
  }
  def ||= ['main', 'master', 'develop', 'trunk'].find((n) => names.includes(n)) || null;
  return { names, def };
}

/** Title and description suggested from the commits that the PR would contain. */
function describeCommits(branch, commits) {
  if (commits.length === 1) return { title: commits[0].subject, body: commits[0].body };
  return { title: humanize(branch), body: commits.map((c) => `- ${c.subject}`).join('\n') };
}

async function commitsBetween(cwd, base, head) {
  const r = await git(cwd, ['log', '--reverse', '--max-count=200', '--format=%h%x1f%s%x1f%b%x1e', `${base}..${head}`, '--'], { allowFail: true });
  if (r.code !== 0) return null;
  return r.stdout.split('\x1e').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [short, subject, body] = x.split('\x1f');
    return { short, subject, body: (body || '').trim() };
  });
}

async function threadFor(cwd, p, threadId) {
  const { f, pr } = await prFor(cwd, p);
  const thread = (await providers[f.type].threads(f, pr)).find((t) => String(t.id) === String(threadId));
  if (!thread) throw new Error('That conversation no longer exists');
  return { f, pr, thread };
}

// ----- RPC methods ------------------------------------------------------------------------------

export const forgeMethods = {
  async prDockerHead(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (!pr.sha || !/^[a-f0-9]{40,64}$/i.test(pr.sha)) throw new Error('The pull request head commit is unavailable');
    if (p.sha !== pr.sha) throw new Error('The pull request head changed. Reload the pull request before running it.');
    if (p.includeBase && f.type === 'gitlab' && !pr.baseSha) {
      const mr = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`);
      if (mr?.sha !== pr.sha) throw new Error('The pull request head changed. Reload the pull request before running it.');
      pr.baseSha = mr?.diff_refs?.start_sha || null;
    }
    let local = await refSha(cwd, pr.sha);
    if (!local) {
      const ref = pr.fork
        ? await ensureForgePull(cwd, f.remote, pr, f.type)
        : await ensureRemoteBranch(cwd, f.remote, pr.head, pr.sha);
      local = ref && await refSha(cwd, ref);
    }
    if (local !== pr.sha) throw new Error(`Could not fetch the exact head of ${pr.ref}. Fetch it and reload the pull request.`);
    const identity = { type: f.type, apiUrl: f.apiUrl, repo: f.repo, project: f.project || null };
    return { sha: pr.sha, ref: pr.ref, baseSha: pr.baseSha || null, ...(p.includeBase ? { forge: identity } : {}) };
  },
  async forgeInfo(cwd) {
    return publicInfo(await detectForge(cwd));
  },

  async forgeTest(cwd) {
    const f = await detectForge(cwd);
    if (f.error) throw new Error(f.error);
    const user = await providers[f.type].whoami(f);
    return { user, ...publicInfo(f) };
  },

  async forgeDiagnostics(cwd) {
    const f = await detectForge(cwd);
    if (f.error) throw new Error(f.error);
    const url = new URL(f.apiUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported API URL protocol');
    const proxyConfigured = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'].some((key) => !!process.env[key]);
    const possibleVpn = Object.keys(os.networkInterfaces()).some((name) => /vpn|wireguard|tailscale|tunnel|tun\d|tap/i.test(name));
    try {
      const response = await fetch(url.origin, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
      return { reachable: true, status: response.status, proxyConfigured, possibleVpn };
    } catch (err) {
      return { reachable: false, ...networkFailure(err), proxyConfigured, possibleVpn };
    }
  },

  /** PRs for every stacked branch (and stack roots). Returns { forge, prs } and never throws for config problems. */
  async stackPRs(cwd) {
    const f = await detectForge(cwd);
    if (f.error || !f.token) return { forge: publicInfo(f), prs: {} };
    const { parents } = await readStackConfig(cwd);
    const branches = [...new Set([...Object.keys(parents), ...Object.values(parents)])];
    const remoteNames = Object.fromEntries(await Promise.all(branches.map(async (b) => [b, await remoteName(cwd, b)])));
    let prs;
    try {
      prs = await providers[f.type].list(f);
    } catch (err) {
      return { forge: { ...publicInfo(f), error: err.message }, prs: {} };
    }
    const found = byBranch(prs, Object.values(remoteNames));
    const result = {};
    const api = providers[f.type];
    await Promise.all(branches.map(async (b) => {
      const pr = found[remoteNames[b]];
      if (!pr) return;
      const { body, votes, projectId, ...rest } = pr;
      result[b] = rest;
      if (pr.state === 'open' || pr.state === 'draft') {
        const [details, threads] = await Promise.all([
          api.details(f, pr).catch(() => ({})),
          api.threads ? api.threads(f, pr).catch(() => null) : null,
        ]);
        Object.assign(result[b], details);
        if (threads) result[b].unresolved = threads.filter((t) => t.resolvable && !t.resolved).length;
      }
    }));
    return { forge: publicInfo(f), prs: result };
  },

  /**
   * Open pull requests of the repository (for the Review screen), newest activity first.
   * Returns { forge, prs } and never throws for configuration problems.
   */
  async prList(cwd) {
    const f = await detectForge(cwd);
    if (f.error || !f.token) return { forge: publicInfo(f), prs: [] };
    const api = providers[f.type];
    let all;
    try {
      all = await api.list(f);
    } catch (err) {
      return { forge: { ...publicInfo(f), error: err.message }, prs: [] };
    }
    const locals = await localBranchesFor(cwd, f.remote);
    const open = all.filter((p) => p.state === 'open' || p.state === 'draft');
    // Unresolved-comment counts cost one request per PR: only for a reasonable number of them.
    const counts = open.length <= 30 && api.threads
      ? await Promise.all(open.map((p) => api.threads(f, p).then((ts) => ts.filter((t) => t.resolvable && !t.resolved).length, () => null)))
      : open.map(() => null);
    const prs = open.map((p, i) => {
      const { body, votes, projectId, ...rest } = p;
      return { ...rest, local: locals[p.head] || null, unresolved: counts[i] };
    });
    return { forge: publicInfo(f), prs };
  },

  /**
   * Review threads of a PR, plus what to diff locally. p: { number } or { branch }
   * Prefer a local branch at the PR head, otherwise use the matching remote branch if available.
   */
  async prThreads(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    const [threads, locals] = await Promise.all([providers[f.type].threads(f, pr), localBranchesFor(cwd, f.remote)]);
    const local = pr.fork ? null : p.branch && p.number == null ? safeRef(p.branch, 'branch') : locals[pr.head] || null;
    const localSha = local ? await refSha(cwd, `refs/heads/${local}`) : null;
    const remoteHead = pr.fork ? await ensureForgePull(cwd, f.remote, pr, f.type) : await ensureRemoteBranch(cwd, f.remote, pr.head, localSha === pr.sha ? null : pr.sha);
    const remoteSha = remoteHead ? await refSha(cwd, remoteHead) : null;
    const diffHead = localSha && (!pr.sha || localSha === pr.sha) ? local
      : remoteSha && remoteSha === pr.sha ? remoteHead : localSha ? local : remoteHead;
    if (!diffHead) throw new Error(`Could not get the branch ${pr.head} from ${f.remote}. Fetch it and try again.`);
    if (f.type === 'gitlab' && !pr.baseSha) {
      const mr = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`);
      pr.baseSha = mr?.diff_refs?.start_sha || null;
    }
    const diffBase = (await ensureRemoteBranch(cwd, f.remote, pr.base, pr.baseSha)) || pr.base;
    const headSha = await refSha(cwd, diffHead);
    const baseSha = await refSha(cwd, diffBase);
    const { body, votes, projectId, ...prInfo } = pr;
    return {
      forge: publicInfo(f),
      pr: { ...prInfo, body },
      threads,
      local: localSha ? local : null,
      localSha,
      diffBase,
      diffHead,
      diffHeadSha: headSha,
      baseMatches: !!pr.baseSha && pr.baseSha === baseSha,
      headMatches: !pr.sha || !headSha || pr.sha === headSha,
    };
  },

  async prStatus(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (!pr.sha) throw new Error('The pull request head commit is unavailable');
    return { ...(await providers[f.type].status(f, pr)), sha: pr.sha, state: pr.state };
  },

  async prCheckLog(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (!pr.sha || pr.sha !== p.sha) throw new Error('The pull request changed. Reload before opening logs.');
    const status = await providers[f.type].status(f, pr);
    const source = status.checks.find((check) => check.source && JSON.stringify(check.source) === JSON.stringify(p.source))?.source;
    if (!source) throw new Error('The requested job log is no longer available for this pull request');
    const url = source.type === 'gitlab'
      ? `/projects/${enc(source.project)}/jobs/${source.job}/trace`
      : `/${enc(f.project)}/_apis/build/builds/${source.build}/logs/${source.log}?api-version=7.1`;
    return { text: await request(f, 'GET', url, undefined, { text: true }) };
  },

  async releaseNotes(cwd, p) {
    const f = await connectedForge(cwd);
    const from = safeRef(p.from, 'previous revision');
    const to = safeRef(p.to, 'target revision');
    const [fromSha, toSha] = await Promise.all([refSha(cwd, from), refSha(cwd, to)]);
    if (!fromSha || !toSha) throw new Error('Both release revisions must exist locally');
    const range = await git(cwd, ['merge-base', '--is-ancestor', fromSha, toSha], { allowFail: true });
    if (range.code !== 0) throw new Error('The previous revision must be an ancestor of the target revision');
    let rows;
    let truncated;
    if (f.type === 'github') {
      const prs = await request(f, 'GET', `/repos/${f.repo}/pulls?state=closed&per_page=100&sort=updated&direction=desc`);
      rows = prs.filter((pr) => pr.merged_at).map((pr) => ({ sha: pr.merge_commit_sha, title: pr.title, ref: `#${pr.number}`, url: pr.html_url }));
      truncated = prs.length >= 100;
    } else if (f.type === 'gitlab') {
      const prs = await request(f, 'GET', `${project(f)}/merge_requests?state=merged&per_page=100&order_by=updated_at`);
      rows = prs.map((pr) => ({ sha: pr.merge_commit_sha || pr.squash_commit_sha, title: pr.title, ref: `!${pr.iid}`, url: pr.web_url }));
      truncated = prs.length >= 100;
    } else {
      const result = await request(f, 'GET', az(f, '/pullRequests?searchCriteria.status=completed&$top=200'));
      const prs = result?.value || [];
      rows = prs.map((pr) => ({ sha: pr.lastMergeCommit?.commitId, title: pr.title, ref: `!${pr.pullRequestId}`, url: `${f.webUrl}/pullrequest/${pr.pullRequestId}` }));
      truncated = prs.length >= 200;
    }
    const included = [];
    const warnings = [];
    if (truncated) warnings.push('Only the first page of merged requests was checked; notes may be incomplete.');
    for (let i = 0; i < rows.length; i += 4) {
      const batch = await Promise.all(rows.slice(i, i + 4).map(async (row) => {
        if (!/^[a-f0-9]{40,64}$/i.test(row.sha || '')) return { row, missing: true };
        const [inTarget, inPrevious] = await Promise.all([
          git(cwd, ['merge-base', '--is-ancestor', row.sha, toSha], { allowFail: true }),
          git(cwd, ['merge-base', '--is-ancestor', row.sha, fromSha], { allowFail: true }),
        ]);
        if (inTarget.code > 1 || inPrevious.code > 1) return { row, missing: true };
        return { row, included: inTarget.code === 0 && inPrevious.code === 1 };
      }));
      for (const result of batch) {
        if (result.included) included.push(result.row);
        if (result.missing) warnings.push(`${result.row.ref}: merge commit unavailable locally or from the provider.`);
      }
    }
    const notes = included.map((pr) => `- ${pr.title.replace(/[\r\n]+/g, ' ')} (${pr.ref})${pr.url ? ` ${pr.url}` : ''}`).join('\n');
    return { type: f.type, fromSha, toSha, notes, warnings, count: included.length };
  },

  async publishRelease(cwd, p) {
    const f = await connectedForge(cwd);
    const tag = typeof p.tag === 'string' ? p.tag.trim() : '';
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    const notes = typeof p.notes === 'string' ? p.notes : '';
    if (!tag || !title || !/^[a-f0-9]{40,64}$/i.test(p.sha || '')) throw new Error('A tag, title and exact target commit are required');
    if (f.type === 'azure' && p.sha.length !== 40) throw new Error('Azure DevOps requires a SHA-1 target commit');
    const valid = await git(cwd, ['check-ref-format', `refs/tags/${tag}`], { allowFail: true });
    if (valid.code !== 0) throw new Error('Invalid tag name');
    if (await refSha(cwd, p.sha) !== p.sha.toLowerCase()) throw new Error('The target commit is unavailable locally');
    const remote = await git(cwd, ['ls-remote', '--exit-code', '--tags', f.remote, `refs/tags/${tag}`], { allowFail: true, timeout: 120000, env: { GIT_TERMINAL_PROMPT: '0' } });
    if (remote.code === 0) throw new Error('That tag already exists on the remote');
    if (remote.code !== 2) throw new Error(`Could not check the remote tag: ${remote.stderr.trim()}`);
    if (f.type !== 'azure') {
      await git(cwd, ['push', f.remote, `${p.sha}:refs/tags/${tag}`], { timeout: 120000, env: { GIT_TERMINAL_PROMPT: '0' } });
      try {
        const release = f.type === 'github'
          ? await request(f, 'POST', `/repos/${f.repo}/releases`, { tag_name: tag, target_commitish: p.sha, name: title, body: notes })
          : await request(f, 'POST', `${project(f)}/releases`, { tag_name: tag, ref: p.sha, name: title, description: notes });
        return { type: f.type, url: f.type === 'github' ? release?.html_url || null : release?._links?.self || null };
      } catch (err) {
        throw new Error(`Tag ${tag} was pushed, but publishing the release failed: ${err.message}`);
      }
    }
    const result = await request(f, 'POST', az(f, '/refs'), [{ name: `refs/tags/${tag}`, oldObjectId: '0000000000000000000000000000000000000000', newObjectId: p.sha }]);
    const update = result?.value?.[0];
    if (!update?.success) throw new Error(`Azure DevOps did not create the tag: ${update?.customMessage || update?.updateStatus || 'unknown error'}`);
    return { type: f.type, url: null };
  },

  async prReviewers(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (f.type === 'github') {
      const r = await request(f, 'GET', `/repos/${f.repo}/pulls/${pr.number}/requested_reviewers`);
      return { reviewers: (r?.users || []).map((u) => ({ id: u.login, name: u.login })), type: f.type };
    }
    if (f.type === 'gitlab') {
      const mr = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`);
      return { reviewers: (mr?.reviewers || []).map((u) => ({ id: String(u.id), name: u.username || u.name })), type: f.type };
    }
    const r = await request(f, 'GET', az(f, `/pullRequests/${pr.number}/reviewers`));
    return { reviewers: (r?.value || []).map((u) => ({ id: u.id, name: u.displayName || u.uniqueName || u.id })), type: f.type };
  },

  async prSetReviewer(cwd, p) {
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id || id.length > 200 || !['add', 'remove'].includes(p.action)) throw new Error('Invalid reviewer or action');
    const { f, pr } = await prFor(cwd, p);
    if (pr.state !== 'open' && pr.state !== 'draft') throw new Error('Only open pull requests can be updated');
    if (!pr.sha || pr.sha !== p.sha) throw new Error('The pull request changed. Reload before updating reviewers.');
    if (f.type === 'github') {
      if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Enter a GitHub username');
      await request(f, p.action === 'add' ? 'POST' : 'DELETE', `/repos/${f.repo}/pulls/${pr.number}/requested_reviewers`, { reviewers: [id] });
    } else if (f.type === 'gitlab') {
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('Enter a numeric GitLab user ID');
      const mr = await request(f, 'GET', `${project(f)}/merge_requests/${pr.number}`);
      const ids = (mr.reviewers || []).map((u) => u.id).filter((n) => n !== Number(id));
      if (p.action === 'add') ids.push(Number(id));
      await request(f, 'PUT', `${project(f)}/merge_requests/${pr.number}`, { reviewer_ids: ids });
    } else {
      if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error('Enter an Azure DevOps identity ID');
      await request(f, p.action === 'add' ? 'PUT' : 'DELETE', az(f, `/pullRequests/${pr.number}/reviewers/${enc(id)}`), p.action === 'add' ? { id } : undefined);
    }
    return true;
  },

  async prInbox(cwd) {
    const f = await connectedForge(cwd);
    return { forge: publicInfo(f), ...(await providers[f.type].inbox(f)) };
  },

  async prUpdates(cwd) {
    const f = await connectedForge(cwd);
    const all = await providers[f.type].list(f);
    const items = all.filter((pr) => ['open', 'draft'].includes(pr.state));
    const activity = new Map();
    const warnings = [];
    if (f.type === 'azure') {
      for (let i = 0; i < items.length; i += 4) {
        await Promise.all(items.slice(i, i + 4).map(async (pr) => {
          try {
            activity.set(pr.number, await providers.azure.lastActivity(f, pr));
          } catch (err) {
            warnings.push(`${pr.ref} activity: ${err.message}`);
          }
        }));
      }
    }
    return {
      prs: items.map((pr) => ({
        number: pr.number, ref: pr.ref, title: pr.title, url: pr.url,
        revision: JSON.stringify([pr.sha, pr.baseSha, pr.title, pr.body, pr.state, pr.updated, pr.votes]),
        activity: f.type === 'azure' ? activity.get(pr.number) || null : pr.updated,
        activitySource: f.type === 'azure' ? 'creation, pushes and comments; some other changes may be missing' : 'host update time',
      })),
      warnings,
      truncated: all.length >= (f.type === 'azure' ? 200 : 100),
    };
  },

  async prRequestChanges(cwd, p) {
    const body = String(p.body || '').trim();
    if (!body) throw new Error('Explain what needs to change');
    const { f, pr } = await prFor(cwd, p);
    if (pr.state !== 'open') throw new Error('Only open pull requests can receive a change request');
    if (!pr.sha || pr.sha !== p.sha) throw new Error('The pull request changed. Reload before submitting your review.');
    await providers[f.type].requestChanges(f, pr, body);
    return true;
  },

  async prInlineComment(cwd, p) {
    const body = String(p.body || '').trim();
    if (!body) throw new Error('Write a comment first');
    if (typeof p.path !== 'string' || !p.path || typeof p.oldPath !== 'string' || !p.oldPath) throw new Error('Missing file path');
    if (!['old', 'new'].includes(p.side) || !Number.isSafeInteger(p.line) || p.line < 1) throw new Error('Invalid diff line');
    for (const n of [p.oldLine, p.newLine]) if (n != null && (!Number.isSafeInteger(n) || n < 1)) throw new Error('Invalid diff line');
    if ((p.side === 'old' ? p.oldLine : p.newLine) !== p.line) throw new Error('Diff line and side do not match');
    const { f, pr } = await prFor(cwd, p);
    if (!['open', 'draft'].includes(pr.state)) throw new Error('Only open pull requests can be commented on');
    if (!pr.sha || pr.sha !== p.sha) throw new Error('The pull request changed. Reload before commenting.');
    if (!p.baseSha || (f.type !== 'gitlab' && (!pr.baseSha || pr.baseSha !== p.baseSha))) throw new Error('The target branch changed or is unavailable. Reload before commenting.');
    await providers[f.type].inline(f, pr, { ...p, body });
    return true;
  },

  /**
   * What a new pull request for local `branch` would look like: suggested target, title and
   * description (from its commits), whether it is pushed, and any PR that already exists for it.
   * p: { branch, base? }
   */
  async prDraft(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const f = await connectedForge(cwd);
    if (!(await refSha(cwd, `refs/heads/${branch}`))) throw new Error(`There is no local branch ${branch}`);
    const head = await remoteName(cwd, branch);
    const [{ names, def }, { parents }, prs] = await Promise.all([remoteBranches(cwd, f.remote), readStackConfig(cwd), providers[f.type].list(f)]);
    // Stacked branches target their parent; everything else the remote's default branch.
    const parentHead = parents[branch] ? await remoteName(cwd, parents[branch]) : null;
    const base = p.base ? safeRef(p.base, 'target branch') : parentHead && names.includes(parentHead) ? parentHead : def;
    const existing = prs.find((x) => x.head === head && (x.state === 'open' || x.state === 'draft')) || null;
    const commits = base ? await commitsBetween(cwd, names.includes(base) ? `refs/remotes/${f.remote}/${base}` : base, `refs/heads/${branch}`) : null;
    const remoteSha = await refSha(cwd, `refs/remotes/${f.remote}/${head}`);
    const localSha = await refSha(cwd, `refs/heads/${branch}`);
    return {
      forge: publicInfo(f),
      branch,
      head,
      base,
      bases: names.filter((n) => n !== head),
      commits: commits || [],
      ...describeCommits(branch, commits || []),
      pushed: !!remoteSha,
      upToDate: remoteSha === localSha,
      existing: existing ? { number: existing.number, ref: existing.ref, url: existing.url, title: existing.title } : null,
    };
  },

  /**
   * Push local `branch` (a normal push, never forced) and open a pull request for it.
   * p: { branch, base, title, body, draft, push = true }
   */
  async prCreate(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const base = safeRef(p.base, 'target branch');
    const title = String(p.title || '').trim();
    if (!title) throw new Error('Enter a title');
    const f = await connectedForge(cwd);
    const api = providers[f.type];
    const head = await remoteName(cwd, branch);
    if (head === base) throw new Error('The branch and the target branch are the same');
    const existing = (await api.list(f)).find((x) => x.head === head && (x.state === 'open' || x.state === 'draft'));
    if (existing) throw new Error(`${branch} already has an open ${f.type === 'gitlab' ? 'merge request' : 'pull request'}: ${existing.ref} ${existing.title}`);
    let output = '';
    if (p.push !== false) {
      const upstream = await cfg(cwd, `branch.${branch}.merge`);
      const remote = (await cfg(cwd, `branch.${branch}.remote`)) || f.remote;
      const args = upstream ? ['push', remote, `${branch}:${head}`] : ['push', '--set-upstream', f.remote, `${branch}:${branch}`];
      const r = await git(cwd, args, { allowFail: true, timeout: 5 * 60 * 1000, env: { GIT_TERMINAL_PROMPT: '0' } });
      output = (r.stdout + r.stderr).trim();
      if (r.code !== 0) {
        const hint = /rejected|non-fast-forward|fetch first/.test(output) ? ' The remote branch has commits you do not have: pull (or sync the stack) first.' : '';
        throw new Error(`Could not push ${branch}.${hint}\n${output}`);
      }
    } else if (!(await refSha(cwd, `refs/remotes/${f.remote}/${head}`))) {
      throw new Error(`${branch} is not on ${f.remote} yet; push it first`);
    }
    const created = await api.create(f, { head, base, title, body: String(p.body || ''), draft: !!p.draft });
    return { ...created, output };
  },

  /** p: { number | branch, threadId, body } */
  async prReply(cwd, p) {
    const body = String(p.body || '').trim();
    if (!body) throw new Error('Write a reply first');
    const { f, pr, thread } = await threadFor(cwd, p, p.threadId);
    await providers[f.type].reply(f, pr, thread, body);
    return true;
  },

  /** p: { number | branch, threadId, resolved } */
  async prResolve(cwd, p) {
    const { f, pr, thread } = await threadFor(cwd, p, p.threadId);
    if (!thread.resolvable) throw new Error('This conversation cannot be resolved');
    await providers[f.type].resolve(f, pr, thread, p.resolved !== false);
    return true;
  },

  /** General comment on the PR. p: { number | branch, body } */
  async prComment(cwd, p) {
    const body = String(p.body || '').trim();
    if (!body) throw new Error('Write a comment first');
    const { f, pr } = await prFor(cwd, p);
    await providers[f.type].comment(f, pr, body);
    return true;
  },

  /** Approve a PR/MR as the configured user. p: { number | branch } */
  async prApprove(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (!['open', 'draft'].includes(pr.state)) throw new Error('Only open pull requests can be approved');
    await providers[f.type].approve(f, pr.number);
    return { approved: true, ref: pr.ref };
  },

  /** Complete/merge a PR/MR. p: { number | branch, method? } */
  async prMerge(cwd, p) {
    const { f, pr } = await prFor(cwd, p);
    if (!['open', 'draft'].includes(pr.state)) throw new Error('Only open pull requests can be completed');
    if (!pr.sha) throw new Error('The pull request head commit is unavailable');
    if (p.sha && p.sha !== pr.sha) throw new Error('The pull request has changed. Reload and review it before completing.');
    const method = ['merge', 'squash', 'rebase'].includes(p.method) ? p.method : 'merge';
    const result = await providers[f.type].merge(f, pr.number, method, pr.sha);
    if (f.type === 'github' && result?.merged !== true) throw new Error(result?.message || 'GitHub did not confirm the merge.');
    if (f.type === 'azure' && result?.mergeFailureMessage) throw new Error(`Azure DevOps could not complete the pull request: ${result.mergeFailureMessage}`);
    const merged = f.type === 'github' || (f.type === 'gitlab' ? result?.state === 'merged' : result?.status === 'completed' && result?.mergeStatus === 'succeeded');
    return { merged, pending: !merged, ref: pr.ref };
  },

  /**
   * Push every branch stacked on `branch` (and `branch` itself if it is stacked) and open or update
   * one PR per branch, each targeting its parent branch. p: { branch, draft }
   */
  async stackSubmit(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const f = await detectForge(cwd);
    if (f.error) throw new Error(f.error);
    const api = providers[f.type];
    const { stacks } = await stackMethods.stacks(cwd);
    const top = stacks.find((s) => findNode([s], branch));
    const node = top && findNode([top], branch);
    if (!node) throw new Error(`${branch} is not part of a stack`);
    const order = preorder(node).filter((n) => n.parent && !n.parentMissing);
    if (!order.length) throw new Error(`Nothing is stacked on ${branch} yet`);

    const existing = byBranch(await api.list(f), await Promise.all(order.map((n) => remoteName(cwd, n.name))));
    const prOf = {};
    const log = [];
    for (const n of order) {
      const head = await remoteName(cwd, n.name);
      const pushed = await pushBranch(cwd, n.name);
      if (pushed.skipped || pushed.ok === false) {
        log.push(`${n.name}: push failed${pushed.output ? `\n${pushed.output}` : ` (${pushed.skipped})`}`);
        continue;
      }
      const base = await remoteName(cwd, n.parent);
      const open = existing[head] && ['open', 'draft'].includes(existing[head].state) ? existing[head] : null;
      if (open) {
        prOf[n.name] = { ...open };
        if (open.base !== base) {
          await api.update(f, open.number, { base });
          log.push(`${n.name}: ${open.ref} now targets ${base}`);
        } else log.push(`${n.name}: ${open.ref} pushed`);
      } else {
        const commits = await ownCommits(cwd, n.name, n.parent);
        const title = commits.length === 1 ? commits[0].subject : commits.length ? `${humanize(n.name)}` : humanize(n.name);
        const body = commits.length === 1 ? commits[0].body : commits.map((c) => `- ${c.subject}`).join('\n');
        const created = await api.create(f, { head, base, title, body, draft: p.draft });
        prOf[n.name] = { ...created, body };
        log.push(`${n.name}: opened ${created.ref} → ${base}`);
      }
    }
    // Every PR gets an up-to-date map of the whole stack.
    const stackRoot = top;
    for (const n of order) {
      const pr = prOf[n.name];
      if (!pr) continue;
      const next = withSection(pr.body || '', stackSection(f, stackRoot, prOf, n.name));
      if (next !== pr.body) await api.update(f, pr.number, { body: next });
    }
    return { output: log.join('\n'), prs: Object.fromEntries(Object.entries(prOf).map(([b, x]) => [b, { number: x.number, ref: x.ref, url: x.url }])) };
  },

  /**
   * After `branch`'s PR was merged: point the PRs above it at its parent, take it out of the stack,
   * delete it locally and sync the rest of the stack onto the updated parent.
   * p: { branch, strategy, push }
   */
  async stackLand(cwd, p) {
    const branch = safeRef(p.branch, 'branch');
    const { parents } = await readStackConfig(cwd);
    const parent = parents[branch];
    if (!parent) throw new Error(`${branch} is not stacked on anything`);
    const log = [];
    const f = await detectForge(cwd);
    if (!f.error && f.token) {
      const api = providers[f.type];
      const children = childrenOf(parents, branch);
      const heads = await Promise.all(children.map((c) => remoteName(cwd, c)));
      const prs = byBranch(await api.list(f), heads);
      const base = await remoteName(cwd, parent);
      for (const [i, c] of children.entries()) {
        const pr = prs[heads[i]];
        if (pr && ['open', 'draft'].includes(pr.state) && pr.base !== base) {
          await api.update(f, pr.number, { base });
          log.push(`${c}: ${pr.ref} now targets ${base}`);
        }
      }
    }
    const head = (await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true })).stdout.trim();
    if (head === branch) {
      const r = await git(cwd, ['switch', parent], { allowFail: true });
      if (r.code !== 0) throw new Error(`Could not leave ${branch}: ${r.stderr.trim()}`);
    }
    await stackMethods.stackRemove(cwd, { branch, dropCommits: true });
    await git(cwd, ['branch', '-D', branch]);
    log.push(`${branch}: removed from the stack and deleted locally`);
    const sync = await stackMethods.stackSync(cwd, { branch: parent, includeSelf: false, updateRoot: true, strategy: p.strategy, push: p.push });
    return { ...sync, output: [log.join('\n'), sync.output].filter(Boolean).join('\n') };
  },
};

// App-level (no repository needed): manage saved tokens.
export const forgeAppMethods = {
  async forgeHosts() {
    const store = await loadStore();
    return {
      hosts: Object.entries(store.forges || {}).map(([host, v]) => ({ host, type: v.type, apiUrl: v.apiUrl || null, hasToken: !!v.token })),
      env: {
        github: !!(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
        gitlab: !!process.env.GITLAB_TOKEN,
        azure: !!(process.env.AZURE_DEVOPS_TOKEN || process.env.AZURE_DEVOPS_EXT_PAT),
      },
    };
  },

  async forgeSave(p) {
    const host = String(p.host || '').trim().toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw new Error('Enter a host name like github.com');
    if (p.type && !['github', 'gitlab', 'azure'].includes(p.type)) throw new Error('Type must be github, gitlab or azure');
    const store = await loadStore();
    store.forges ||= {};
    const cur = store.forges[host] || {};
    const guess = host.includes('gitlab') ? 'gitlab' : host === 'dev.azure.com' || host.endsWith('.visualstudio.com') ? 'azure' : 'github';
    store.forges[host] = {
      type: p.type || cur.type || guess,
      ...(p.apiUrl ? { apiUrl: String(p.apiUrl).trim() } : cur.apiUrl ? { apiUrl: cur.apiUrl } : {}),
      ...(p.token ? { token: String(p.token).trim() } : cur.token ? { token: cur.token } : {}),
    };
    await saveStore(store);
    return true;
  },

  async forgeRemove(p) {
    const store = await loadStore();
    if (store.forges) delete store.forges[String(p.host || '').toLowerCase()];
    await saveStore(store);
    return true;
  },
};

Object.assign(repoMethods, forgeMethods);
Object.assign(appMethods, forgeAppMethods);
