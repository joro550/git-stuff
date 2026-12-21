// Code hosting (GitHub / GitLab): pull requests for stacked branches.
//
// The repository is detected from its remote URL. Per-repo overrides (git config --local):
//   gitstuff.forge.type   github | gitlab
//   gitstuff.forge.api    API base URL, e.g. https://github.example.com/api/v3
//   gitstuff.forge.repo   owner/repo (GitHub) or group/subgroup/project (GitLab)
//   gitstuff.forge.remote remote to use (default: origin)
// Tokens: saved in ~/.gitstuff.json per host, or GITHUB_TOKEN / GH_TOKEN / GITLAB_TOKEN.
// Tokens never leave the server: the UI only learns whether one is configured.

import { git, gitOut, safeRef } from './git.js';
import { loadStore, saveStore } from './store.js';
import { readStackConfig, childrenOf, pushBranch, effectiveBase, stackMethods } from './stack.js';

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

/** Work out which forge/repo this repository lives on. Never throws: returns { error } instead. */
export async function detectForge(cwd) {
  const remote = (await cfg(cwd, 'gitstuff.forge.remote')) || 'origin';
  const url = await cfg(cwd, `remote.${remote}.url`);
  const parsed = parseRemoteUrl(url);
  const store = await loadStore();
  let type = await cfg(cwd, 'gitstuff.forge.type');
  let apiUrl = await cfg(cwd, 'gitstuff.forge.api');
  const repo = (await cfg(cwd, 'gitstuff.forge.repo')) || parsed?.path || null;
  let host = parsed?.host || (apiUrl ? new URL(apiUrl).host : null);
  if (!host || !repo) return { error: `No ${remote} remote on GitHub or GitLab was found`, remote };
  const saved = store.forges?.[host] || {};
  type ||= saved.type || (host.includes('gitlab') ? 'gitlab' : host.includes('github') ? 'github' : null);
  if (!type) return { error: `Don't know whether ${host} is GitHub or GitLab. Set it under Settings → Code hosting.`, host, remote };
  apiUrl ||= saved.apiUrl || (type === 'github' ? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`) : `https://${host}/api/v4`);
  const token = saved.token
    || (type === 'github' ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN : process.env.GITLAB_TOKEN)
    || null;
  const webUrl = `https://${host}/${repo}`;
  return { type, host, repo, apiUrl: apiUrl.replace(/\/+$/, ''), token, webUrl, remote };
}

function publicInfo(f) {
  const { token, ...rest } = f;
  return { ...rest, hasToken: !!token };
}

// ----- HTTP clients ---------------------------------------------------------------------

async function request(f, method, path, body) {
  if (!f.token) throw new Error(`No access token for ${f.host}. Add one under Settings → Code hosting.`);
  const headers = { 'User-Agent': 'gitstuff', 'Content-Type': 'application/json' };
  if (f.type === 'github') {
    headers.Authorization = `Bearer ${f.token}`;
    headers.Accept = 'application/vnd.github+json';
    headers['X-GitHub-Api-Version'] = '2022-11-28';
  } else headers['PRIVATE-TOKEN'] = f.token;
  let res;
  try {
    res = await fetch(f.apiUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    throw new Error(`Could not reach ${f.apiUrl}: ${err.cause?.message || err.message}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = json?.errors?.map?.((e) => e.message || e.code).filter(Boolean).join('; ');
    const msg = json?.message || json?.error || text.slice(0, 200);
    throw new Error(`${f.type === 'github' ? 'GitHub' : 'GitLab'} ${res.status}: ${[].concat(msg).join(' ')}${detail ? ` (${detail})` : ''}`);
  }
  return json;
}

const project = (f) => `/projects/${encodeURIComponent(f.repo)}`;

function summarizeGitHubChecks(runs, status) {
  const all = [...(runs?.check_runs || []).map((r) => (r.status !== 'completed' ? 'pending' : ['failure', 'cancelled', 'timed_out', 'action_required'].includes(r.conclusion) ? 'failure' : 'success'))];
  if (status?.total_count) all.push(status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure');
  if (!all.length) return null;
  return all.includes('failure') ? 'failure' : all.includes('pending') ? 'pending' : 'success';
}

const GITLAB_PIPELINE = { success: 'success', failed: 'failure', canceled: 'failure', running: 'pending', pending: 'pending', created: 'pending', preparing: 'pending', waiting_for_resource: 'pending', scheduled: 'pending', manual: 'pending' };

const providers = {
  github: {
    async list(f) {
      const prs = await request(f, 'GET', `/repos/${f.repo}/pulls?state=all&per_page=100&sort=updated&direction=desc`);
      return prs
        .filter((p) => !p.head.repo || p.head.repo.full_name.toLowerCase() === f.repo.toLowerCase())
        .map((p) => ({
          number: p.number,
          ref: `#${p.number}`,
          url: p.html_url,
          title: p.title,
          body: p.body || '',
          state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
          head: p.head.ref,
          base: p.base.ref,
          sha: p.head.sha,
        }));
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
    whoami: (f) => request(f, 'GET', '/user').then((u) => u.login),
  },
  gitlab: {
    async list(f) {
      const mrs = await request(f, 'GET', `${project(f)}/merge_requests?state=all&per_page=100&order_by=updated_at`);
      return mrs.map((m) => ({
        number: m.iid,
        ref: `!${m.iid}`,
        url: m.web_url,
        title: m.title,
        body: m.description || '',
        state: m.state === 'merged' ? 'merged' : m.state === 'opened' ? (m.draft || m.work_in_progress ? 'draft' : 'open') : 'closed',
        head: m.source_branch,
        base: m.target_branch,
        sha: m.sha,
      }));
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
    whoami: (f) => request(f, 'GET', '/user').then((u) => u.username),
  },
};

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

// ----- RPC methods ------------------------------------------------------------------------------

export const forgeMethods = {
  async forgeInfo(cwd) {
    return publicInfo(await detectForge(cwd));
  },

  async forgeTest(cwd) {
    const f = await detectForge(cwd);
    if (f.error) throw new Error(f.error);
    const user = await providers[f.type].whoami(f);
    return { user, ...publicInfo(f) };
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
    await Promise.all(branches.map(async (b) => {
      const pr = found[remoteNames[b]];
      if (!pr) return;
      const { body, ...rest } = pr;
      result[b] = rest;
      if (pr.state === 'open' || pr.state === 'draft') Object.assign(result[b], await providers[f.type].details(f, pr).catch(() => ({})));
    }));
    return { forge: publicInfo(f), prs: result };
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
      env: { github: !!(process.env.GITHUB_TOKEN || process.env.GH_TOKEN), gitlab: !!process.env.GITLAB_TOKEN },
    };
  },

  async forgeSave(p) {
    const host = String(p.host || '').trim().toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw new Error('Enter a host name like github.com');
    if (p.type && !['github', 'gitlab'].includes(p.type)) throw new Error('Type must be github or gitlab');
    const store = await loadStore();
    store.forges ||= {};
    const cur = store.forges[host] || {};
    store.forges[host] = {
      type: p.type || cur.type || (host.includes('gitlab') ? 'gitlab' : 'github'),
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
