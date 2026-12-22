// Pure formatting helpers.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function debounce(fn, ms = 250) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function relTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 0) return d.toLocaleDateString();
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  if (s < 86400 * 365) return `${Math.floor(s / 86400 / 30)}mo ago`;
  return `${(s / 86400 / 365).toFixed(1)}y ago`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function shortPath(p, max = 60) {
  if (!p || p.length <= max) return p;
  return '…' + p.slice(p.length - max + 1);
}

export function splitPath(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

export function avatarColor(str) {
  let hash = 0;
  for (const c of str || '') hash = (hash * 31 + c.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 55% 45%)`;
}

export function initials(name) {
  return (name || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
}

export function linkify(text) {
  return esc(text).replace(/(https?:\/\/[^\s<>"']+)/g, '<a class="link link-primary" href="$1" target="_blank" rel="noopener">$1</a>');
}

export function fmtBytes(n) {
  if (n == null || Number.isNaN(+n)) return '';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let v = +n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i ? `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}` : `${v} bytes`;
}

/**
 * A diff of a Git LFS pointer file (git diffs the small pointer, not the real content).
 * Returns { oldSize, newSize, oldOid, newOid } or null.
 */
export function lfsDiffInfo(diff) {
  if (!diff || !/^[ +-]version https:\/\/git-lfs\.github\.com\/spec\/v1$/m.test(diff)) return null;
  const pick = (sign, key) => diff.match(new RegExp(`^[${sign} ]${key} (\\S+)$`, 'm'))?.[1] ?? null;
  return { oldOid: pick('-', 'oid'), newOid: pick('+', 'oid'), oldSize: pick('-', 'size'), newSize: pick('+', 'size') };
}

export function statusLabel(s) {
  return { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked', '!': 'Ignored' }[s] || s;
}
