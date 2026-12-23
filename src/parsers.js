// Pure parsing helpers for git plumbing output. Kept side-effect free so they are easy to test.

export const FS = '\x1f'; // field separator
export const RS = '\x1e'; // record separator

export const LOG_FIELDS = ['%H', '%h', '%P', '%an', '%ae', '%aI', '%cn', '%ce', '%cI', '%D', '%s'];
export const LOG_FORMAT = RS + LOG_FIELDS.join('%x1f');

export function parseLogRecord(rec) {
  const [sha, short, parents, author, email, date, committer, committerEmail, committerDate, decor, subject] = rec.split(FS);
  return {
    sha,
    short,
    parents: parents ? parents.split(' ') : [],
    author,
    email,
    date,
    committer,
    committerEmail,
    committerDate,
    refs: parseDecorations(decor || ''),
    subject: subject ?? '',
  };
}

export function parseLog(out) {
  return out
    .split(RS)
    .map((r) => r.replace(/^\n+|\n+$/g, ''))
    .filter(Boolean)
    .map((r) => parseLogRecord(r.split('\n')[0]));
}

/** Parse %D output (ideally produced with --decorate=full). */
export function parseDecorations(decor) {
  if (!decor.trim()) return [];
  const refs = [];
  for (let part of decor.split(', ')) {
    part = part.trim();
    if (!part) continue;
    let head = false;
    if (part.startsWith('HEAD -> ')) {
      head = true;
      part = part.slice(8);
    }
    if (part === 'HEAD') {
      refs.push({ type: 'head', name: 'HEAD' });
      continue;
    }
    if (part.startsWith('tag: ')) {
      refs.push({ type: 'tag', name: part.slice(5).replace(/^refs\/tags\//, '') });
      continue;
    }
    if (part.startsWith('refs/heads/')) refs.push({ type: 'branch', name: part.slice(11), head });
    else if (part.startsWith('refs/remotes/')) refs.push({ type: 'remote', name: part.slice(13) });
    else if (part.startsWith('refs/tags/')) refs.push({ type: 'tag', name: part.slice(10) });
    else if (part === 'refs/stash') refs.push({ type: 'stash', name: 'stash' });
    else refs.push({ type: head ? 'branch' : 'other', name: part, head });
  }
  return refs;
}

const CONFLICT_KINDS = {
  DD: 'both deleted',
  AU: 'added by us',
  UD: 'deleted by them',
  UA: 'added by them',
  DU: 'deleted by us',
  AA: 'both added',
  UU: 'both modified',
};

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseStatus(out) {
  const res = {
    branch: { head: null, oid: null, detached: false, upstream: null, ahead: 0, behind: 0 },
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    ignored: [],
  };
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    const t = line[0];
    if (t === '#') {
      const m = line.match(/^# (\S+) ?(.*)$/);
      if (!m) continue;
      const [, key, val] = m;
      if (key === 'branch.oid') res.branch.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') {
        if (val === '(detached)') res.branch.detached = true;
        else res.branch.head = val;
      } else if (key === 'branch.upstream') res.branch.upstream = val;
      else if (key === 'branch.ab') {
        const ab = val.match(/\+(\d+) -(\d+)/);
        if (ab) {
          res.branch.ahead = +ab[1];
          res.branch.behind = +ab[2];
        }
      }
    } else if (t === '1' || t === '2') {
      const f = line.split(' ');
      const xy = f[1];
      const sub = f[2] !== 'N...';
      let path;
      let orig;
      if (t === '1') path = f.slice(8).join(' ');
      else {
        path = f.slice(9).join(' ');
        orig = parts[++i];
      }
      if (xy[0] !== '.') res.staged.push({ path, orig, status: xy[0], submodule: sub });
      if (xy[1] !== '.') res.unstaged.push({ path, status: xy[1], submodule: sub });
    } else if (t === 'u') {
      const f = line.split(' ');
      const xy = f[1];
      res.conflicted.push({ path: f.slice(10).join(' '), status: xy, kind: CONFLICT_KINDS[xy] || xy });
    } else if (t === '?') {
      res.untracked.push({ path: line.slice(2), status: '?' });
    } else if (t === '!') {
      res.ignored.push({ path: line.slice(2), status: '!' });
    }
  }
  return res;
}

/** Parse upstream:track like "[ahead 1, behind 2]" / "[gone]". */
export function parseTrack(track) {
  const r = { ahead: 0, behind: 0, gone: false };
  if (!track) return r;
  if (track.includes('gone')) r.gone = true;
  const a = track.match(/ahead (\d+)/);
  const b = track.match(/behind (\d+)/);
  if (a) r.ahead = +a[1];
  if (b) r.behind = +b[1];
  return r;
}

export const BRANCH_FIELDS = [
  '%(refname)',
  '%(refname:short)',
  '%(objectname)',
  '%(objectname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
  '%(committerdate:iso-strict)',
  '%(authorname)',
  '%(contents:subject)',
  '%(worktreepath)',
  '%(symref)',
];

export function parseBranches(out, { aheadBehind = false } = {}) {
  const local = [];
  const remote = [];
  const remoteHeads = {};
  for (const line of out.split('\n')) {
    if (!line) continue;
    const f = line.split(FS);
    const [ref, short, sha, shortSha, upstream, track, head, date, author, subject, worktree, symref] = f;
    if (ref.startsWith('refs/remotes/')) {
      const rest = ref.slice(13);
      const slash = rest.indexOf('/');
      const remoteName = slash === -1 ? rest : rest.slice(0, slash);
      const branch = slash === -1 ? '' : rest.slice(slash + 1);
      if (symref || branch === 'HEAD') {
        if (symref) remoteHeads[remoteName] = symref.replace(/^refs\/remotes\//, '');
        continue;
      }
      remote.push({ name: rest, remote: remoteName, branch, sha, shortSha, date, author, subject });
      continue;
    }
    const b = {
      name: short,
      ref,
      sha,
      shortSha,
      upstream: upstream || null,
      ...parseTrack(track),
      current: head === '*',
      date,
      author,
      subject,
      worktree: worktree || null,
    };
    if (aheadBehind && f[12]) {
      const [ah, bh] = f[12].split(' ').map(Number);
      b.vsHead = { ahead: ah, behind: bh };
    }
    local.push(b);
  }
  return { local, remote, remoteHeads };
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktrees(out) {
  const list = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (!line.trim()) {
      if (cur) list.push(cur);
      cur = null;
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp === -1 ? line : line.slice(0, sp);
    const val = sp === -1 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      if (cur) list.push(cur);
      cur = { path: val, head: null, branch: null, detached: false, bare: false, locked: null, prunable: null };
    } else if (!cur) continue;
    else if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') cur.locked = val || 'locked';
    else if (key === 'prunable') cur.prunable = val || 'prunable';
  }
  if (cur) list.push(cur);
  return list;
}

/** Parse `git blame --porcelain`. */
export function parseBlame(out) {
  const commits = {};
  const lines = [];
  const rows = out.split('\n');
  let cur = null;
  for (const row of rows) {
    if (row.startsWith('\t')) {
      if (cur) lines.push({ sha: cur.sha, line: cur.final, origLine: cur.orig, filename: cur.filename || commits[cur.sha].filename, text: row.slice(1) });
      continue;
    }
    const m = row.match(/^([0-9a-f]{40,64}) (\d+) (\d+)(?: (\d+))?$/);
    if (m) {
      cur = { sha: m[1], orig: +m[2], final: +m[3] };
      if (!commits[m[1]]) commits[m[1]] = { sha: m[1] };
      continue;
    }
    if (!cur) continue;
    const sp = row.indexOf(' ');
    const key = sp === -1 ? row : row.slice(0, sp);
    const val = sp === -1 ? '' : row.slice(sp + 1);
    const c = commits[cur.sha];
    if (key === 'author') c.author = val;
    else if (key === 'author-mail') c.email = val.replace(/^<|>$/g, '');
    else if (key === 'author-time') c.time = +val;
    else if (key === 'summary') c.summary = val;
    else if (key === 'previous') {
      const [psha, ...p] = val.split(' ');
      c.previous = { sha: psha, path: p.join(' ') };
    } else if (key === 'filename') { c.filename = val; cur.filename = val; }
    else if (key === 'boundary') c.boundary = true;
  }
  return { commits, lines };
}

/** Parse `--name-status -z` output. */
export function parseNameStatusZ(out) {
  const files = [];
  const t = out.split('\0');
  for (let i = 0; i < t.length; i++) {
    const s = t[i];
    if (!s) continue;
    const code = s[0];
    if (code === 'R' || code === 'C') {
      files.push({ status: code, score: +s.slice(1) || null, oldPath: t[++i], path: t[++i] });
    } else {
      files.push({ status: code, path: t[++i] });
    }
  }
  return files;
}

/** Parse `--numstat -z` output into a map keyed by (new) path. */
export function parseNumstatZ(out) {
  const map = {};
  const t = out.split('\0');
  for (let i = 0; i < t.length; i++) {
    const s = t[i];
    if (!s) continue;
    const m = s.match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let path = m[3];
    if (path === '') {
      // rename: next two tokens are old and new paths
      i++;
      path = t[++i];
    }
    map[path] = { added: m[1] === '-' ? null : +m[1], deleted: m[2] === '-' ? null : +m[2], binary: m[1] === '-' };
  }
  return map;
}

/** Parse `git ls-tree -z -l`. */
export function parseLsTree(out) {
  const entries = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const m = rec.match(/^(\d+) (\w+) ([0-9a-f]+)\s+(-|\d+)\t(.*)$/s);
    if (!m) continue;
    entries.push({ mode: m[1], type: m[2], sha: m[3], size: m[4] === '-' ? null : +m[4], name: m[5] });
  }
  entries.sort((a, b) => {
    const da = a.type === 'tree' ? 0 : 1;
    const db = b.type === 'tree' ? 0 : 1;
    return da - db || a.name.localeCompare(b.name);
  });
  return entries;
}

export function parseRemotes(out) {
  const map = {};
  for (const line of out.split('\n')) {
    const m = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
    if (!m) continue;
    map[m[1]] ||= { name: m[1], fetchUrl: '', pushUrl: '' };
    map[m[1]][m[3] === 'fetch' ? 'fetchUrl' : 'pushUrl'] = m[2];
  }
  return Object.values(map);
}

/** Parse file history produced with LOG_FORMAT + --name-status. */
export function parseFileHistory(out) {
  const res = [];
  for (const rec of out.split(RS)) {
    if (!rec.trim()) continue;
    const lines = rec.split('\n');
    const c = parseLogRecord(lines[0]);
    const st = lines.slice(1).find((l) => l.includes('\t'));
    if (st) {
      const parts = st.split('\t');
      c.fileStatus = parts[0][0];
      c.path = parts[parts.length - 1];
      if (parts.length > 2) c.oldPath = parts[1];
    }
    res.push(c);
  }
  return res;
}

/** Parse `git config --list --show-scope -z`. */
export function parseConfigZ(out) {
  const entries = [];
  const t = out.split('\0');
  for (let i = 0; i + 1 < t.length; i += 2) {
    const scope = t[i];
    const kv = t[i + 1];
    const nl = kv.indexOf('\n');
    entries.push({ scope, key: nl === -1 ? kv : kv.slice(0, nl), value: nl === -1 ? '' : kv.slice(nl + 1) });
  }
  return entries;
}
