import { api, act } from './api.js';
import { state, on, emit } from './state.js';
import { h, clear, toast, contextMenu, modal, debounce, shortPath, badge, errorBox } from './ui.js';
import { loadRefs, checkout, createBranch, quickPull, quickPush, pushWithOptions, createTag } from './actions.js';

import welcome from './views/welcome.js';
import changes from './views/changes.js';
import history from './views/history.js';
import branches from './views/branches.js';
import worktrees from './views/worktrees.js';
import stashes from './views/stashes.js';
import tags from './views/tags.js';
import remotes from './views/remotes.js';
import files from './views/files.js';
import fileHistory from './views/filehistory.js';
import search from './views/search.js';
import compare from './views/compare.js';
import reflog from './views/reflog.js';
import insights from './views/insights.js';
import consoleView from './views/console.js';
import activity from './views/activity.js';
import settings from './views/settings.js';

const VIEWS = { welcome, changes, history, branches, worktrees, stashes, tags, remotes, files, filehistory: fileHistory, search, compare, reflog, insights, console: consoleView, activity, settings };

const NAV = [
  { group: 'Workspace', items: [
    ['changes', 'Changes', '✎', 'Stage, commit, resolve conflicts'],
    ['history', 'History', '⎇', 'Commit graph and details'],
    ['files', 'Files', '▤', 'Browse files at any revision, blame'],
    ['filehistory', 'File History', '▶', 'Play back how a file changed over time'],
    ['search', 'Search', '⌕', 'git grep across the code'],
  ] },
  { group: 'References', items: [
    ['branches', 'Branches', '⑂', 'Local & remote branches'],
    ['worktrees', 'Worktrees', '⧉', 'Multiple checkouts of the repo'],
    ['stashes', 'Stashes', '⊟', 'Shelved changes'],
    ['tags', 'Tags', '⚑', 'Release tags'],
    ['remotes', 'Remotes', '☁', 'Remote repositories'],
  ] },
  { group: 'Tools', items: [
    ['compare', 'Compare', '⇄', 'Diff two branches / commits'],
    ['reflog', 'Reflog', '↺', 'Recover lost commits'],
    ['insights', 'Insights', '▦', 'Contributors, activity, hotspots'],
    ['console', 'Console', '>_', 'Run any git command'],
    ['activity', 'Activity', '≡', 'Log of commands run by gitstuff'],
    ['settings', 'Settings', '⚙', 'Identity & git config'],
  ] },
];

const $ = (id) => document.getElementById(id);
let current = { id: null, params: {}, instance: null };

// ----- routing ---------------------------------------------------------------

function parseHash() {
  const raw = location.hash.slice(1);
  if (raw.startsWith('repo=')) return { repo: decodeURIComponent(raw.slice(5)) };
  const [p, q] = raw.replace(/^\//, '').split('?');
  return { view: p || null, params: Object.fromEntries(new URLSearchParams(q || '')) };
}

export function navigate(view, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
  const hash = `#/${view}${q ? '?' + q : ''}`;
  if (location.hash === hash) mountView(view, params);
  else location.hash = hash;
}

function mountView(id, params = {}) {
  if (!state.repo && id !== 'welcome') id = 'welcome';
  if (!VIEWS[id]) id = state.repo ? 'changes' : 'welcome';
  current.instance?.destroy?.();
  const el = clear($('view'));
  el.className = `view view-${id}`;
  document.body.classList.toggle('no-repo', !state.repo);
  current = { id, params, instance: null };
  try {
    current.instance = VIEWS[id].mount(el, params, { navigate, openRepo }) || null;
  } catch (err) {
    console.error(err);
    el.append(errorBox(`Failed to render view: ${err.message}`));
  }
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('menu-active', n.dataset.view === id));
  if (id !== 'welcome') localStorage.setItem('lastView', id);
}

window.addEventListener('hashchange', () => {
  const r = parseHash();
  if (r.repo) return openRepo(r.repo);
  mountView(r.view, r.params);
});

// ----- repo lifecycle --------------------------------------------------------

export async function openRepo(path, { view, params } = {}) {
  try {
    const r = await api('openRepo', { path }, { repo: null });
    state.repo = r.path;
    localStorage.setItem('lastRepo', r.path);
    document.title = `${r.name} — gitstuff`;
    await Promise.all([refreshOverview(), loadRefs()]);
    renderSidebar();
    const target = view || localStorage.getItem('lastView') || 'changes';
    navigate(target === 'welcome' ? 'changes' : target, view ? params : {});
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

export function closeRepo() {
  state.repo = null;
  state.overview = null;
  localStorage.removeItem('lastRepo');
  document.title = 'gitstuff';
  renderTopbar();
  renderBanner();
  navigate('welcome');
}

async function refreshOverview() {
  if (!state.repo) return;
  try {
    state.overview = await api('overview');
  } catch (err) {
    // Repo might have been deleted/moved.
    toast(err.message, 'error');
    return;
  }
  renderTopbar();
  renderBanner();
  updateCounts();
  emit('overview', state.overview);
}

const refreshAll = debounce(async ({ refs = true } = {}) => {
  if (!state.repo) return;
  await Promise.all([refreshOverview(), refs ? loadRefs() : null]);
  current.instance?.refresh?.();
}, 120);

on('changed', () => refreshAll());
window.addEventListener('focus', () => refreshAll());
setInterval(() => {
  if (document.visibilityState === 'visible' && state.repo && !document.body.classList.contains('busy')) refreshOverview();
}, 15000);

// ----- sidebar ---------------------------------------------------------------

function renderSidebar() {
  const el = clear($('sidebar'));
  el.append(
    h('div', { class: 'px-4 pt-4 pb-2 text-base font-bold cursor-pointer', onclick: () => navigate(state.repo ? 'changes' : 'welcome') }, h('span', { class: 'text-primary' }, '◆'), ' gitstuff'),
    h('ul', { class: 'menu menu-sm w-full flex-nowrap' },
      NAV.map((g) => [
        h('li', { class: 'menu-title mt-1' }, g.group),
        g.items.map(([id, label, icon, title]) => h('li', null, h('a', {
          class: `nav-item ${current.id === id ? 'menu-active' : ''}`,
          href: `#/${id}`,
          title,
          dataset: { view: id },
        }, h('span', { class: 'w-5 text-center font-mono text-xs opacity-80' }, icon), h('span', { class: 'flex-1' }, label), h('span', { class: 'badge badge-xs badge-ghost hidden', id: `count-${id}` })))),
      ])),
    h('div', { class: 'mt-auto p-4' },
      h('button', { class: 'btn btn-ghost btn-xs w-full justify-between', onclick: openPalette, title: 'Command palette' }, 'Commands', h('span', null, h('kbd', { class: 'kbd kbd-xs' }, 'Ctrl'), ' ', h('kbd', { class: 'kbd kbd-xs' }, 'K')))),
  );
  updateCounts();
}

function updateCounts() {
  const ov = state.overview;
  if (!ov) return;
  const s = ov.status;
  const set = (id, n, cls = '') => {
    const c = $(`count-${id}`);
    if (!c) return;
    c.textContent = n ? String(n) : '';
    c.className = `badge badge-xs ${cls || 'badge-ghost'} ${n ? '' : 'hidden'}`;
  };
  const changesCount = s.staged.length + s.unstaged.length + s.untracked.length + s.conflicted.length;
  set('changes', changesCount, s.conflicted.length ? 'badge-error' : 'badge-primary');
  set('stashes', ov.stashCount);
  set('branches', state.refs.filter((r) => r.type === 'branch').length);
}

// ----- top bar ---------------------------------------------------------------

function renderTopbar() {
  const el = clear($('topbar'));
  if (!state.repo || !state.overview) return;
  const ov = state.overview;
  const b = ov.status.branch;
  const branchLabel = b.detached ? `detached @ ${(b.oid || '').slice(0, 7)}` : b.head;

  const tbBtn = (label, value, attrs) => h('button', { class: 'btn btn-ghost h-auto py-1 flex-col items-start gap-0 font-normal max-w-72', ...attrs },
    h('span', { class: 'text-[10px] uppercase tracking-wider opacity-50' }, label),
    h('span', { class: 'font-semibold truncate max-w-64 flex items-center gap-1' }, value, ' ▾'));
  const repoBtn = tbBtn('Repository', [ov.name, ov.isWorktree ? badge('worktree', 'remote', { title: 'Linked worktree' }) : null], { title: ov.top, onclick: (e) => repoMenu(e) });
  const branchBtn = tbBtn('Branch', branchLabel || '—', { title: 'Switch branch (Ctrl+B)', onclick: () => branchSwitcher() });

  const sync = b.upstream ? h('span', { class: 'flex items-center gap-1.5 text-xs', title: `Upstream: ${b.upstream}` },
    b.ahead ? h('span', { class: 'font-semibold text-success' }, `↑${b.ahead}`) : null,
    b.behind ? h('span', { class: 'font-semibold text-warning' }, `↓${b.behind}`) : null,
    !b.ahead && !b.behind ? h('span', { class: 'opacity-60' }, '✓ in sync') : null,
    h('span', { class: 'opacity-50' }, b.upstream)) : (b.head ? h('span', { class: 'text-xs opacity-50' }, 'no upstream') : null);

  const pullMode = localStorage.getItem('pref:pullMode') || 'default';
  const count = (n, cls) => (n ? h('span', { class: `badge badge-xs ${cls}` }, n) : null);
  el.append(
    repoBtn,
    branchBtn,
    sync,
    h('div', { class: 'flex-1' }),
    h('button', { class: 'btn btn-sm', title: 'Fetch all remotes and prune', onclick: () => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' }) }, '⇣ Fetch'),
    h('div', { class: 'join' },
      h('button', { class: 'btn btn-sm join-item', title: `Pull (${pullMode})`, onclick: () => quickPull() }, '↓ Pull', count(b.behind, 'badge-warning')),
      h('button', { class: 'btn btn-sm join-item px-2', onclick: (e) => contextMenu(e, [
        { header: 'Pull strategy' },
        ...[['default', 'Use git config default'], ['merge', 'Merge'], ['rebase', 'Rebase'], ['ff', 'Fast-forward only']].map(([v, l]) => ({
          label: `${pullMode === v ? '● ' : '○ '}${l}`,
          onClick: () => { localStorage.setItem('pref:pullMode', v); renderTopbar(); },
        })),
        '-',
        { label: 'Pull with rebase now', onClick: () => quickPull('rebase') },
        { label: 'Pull with merge now', onClick: () => quickPull('merge') },
      ]) }, '▾')),
    h('div', { class: 'join' },
      h('button', { class: 'btn btn-sm join-item', title: 'Push', onclick: () => quickPush() }, '↑ Push', count(b.ahead, 'badge-primary')),
      h('button', { class: 'btn btn-sm join-item px-2', onclick: (e) => contextMenu(e, [
        { label: 'Push…', hint: 'options', onClick: pushWithOptions },
        { label: 'Force push (with lease)', danger: true, onClick: () => act('push', { force: 'lease' }, { success: 'Force-pushed', label: 'Pushing' }) },
        { label: 'Push all tags', onClick: () => act('pushTags', {}, { success: 'Tags pushed' }) },
      ]) }, '▾')),
    h('button', { class: 'btn btn-sm', title: 'Stash changes', onclick: () => navigate('stashes', { new: '1' }) }, '⊟ Stash'),
    h('button', { class: 'btn btn-ghost btn-sm btn-square', title: 'Refresh (R)', onclick: () => refreshAll() }, '⟳'),
    h('button', { class: 'btn btn-ghost btn-sm btn-square', title: 'Theme', onclick: themeMenu }, '◐'),
  );
}

async function repoMenu(e) {
  const target = e.currentTarget;
  const evt = { preventDefault() {}, stopPropagation() {}, currentTarget: target, clientX: e.clientX, clientY: e.clientY, type: 'click' };
  const [recent, wts] = await Promise.all([
    api('recentRepos', {}, { repo: null }).catch(() => ({ recent: [] })),
    api('worktrees').catch(() => ({ worktrees: [] })),
  ]);
  const others = wts.worktrees.filter((w) => !w.current && !w.prunable);
  contextMenu(evt, [
    { header: state.overview.top },
    { label: 'Reveal in file explorer', onClick: () => act('reveal', { path: '.' }, { refresh: false }) },
    { label: 'Copy path', onClick: () => navigator.clipboard.writeText(state.overview.top) },
    others.length ? '-' : null,
    others.length ? { header: 'Worktrees' } : null,
    ...others.map((w) => ({ label: `⧉ ${w.branch || 'detached'}`, hint: shortPath(w.path, 40), onClick: () => openRepo(w.path) })),
    '-',
    { header: 'Recent' },
    ...recent.recent.filter((r) => r.path !== state.repo && r.exists).slice(0, 8).map((r) => ({ label: r.name, hint: shortPath(r.path, 40), onClick: () => openRepo(r.path) })),
    '-',
    { label: 'Open another repository…', onClick: closeRepo },
  ]);
}

/**
 * Filterable list dialog with keyboard navigation (used by the branch switcher and command palette).
 * items: [{ label, hint, badge: node, run }]
 */
function pickerDialog({ title, placeholder, items, filter, onEmptyEnter, emptyText, actions = [] }) {
  let close = () => {};
  const input = h('input', { class: 'input w-full', placeholder, autofocus: true });
  const list = h('ul', { class: 'menu menu-sm w-full flex-nowrap max-h-[50vh] overflow-auto p-0 mt-2' });
  let idx = 0;
  let filtered = items;
  const run = (it) => {
    close();
    it.run();
  };
  const render = () => {
    filtered = filter(input.value.trim());
    idx = Math.min(idx, Math.max(0, filtered.length - 1));
    clear(list);
    filtered.slice(0, 200).forEach((it, i) => list.append(h('li', null, h('a', {
      class: `flex gap-2 ${i === idx ? 'menu-active' : ''}`,
      onclick: () => run(it),
    }, it.badge || null, h('span', { class: 'flex-1 truncate' }, it.label), it.hint ? h('span', { class: 'text-xs opacity-50' }, it.hint) : null))));
    if (!filtered.length) list.append(h('li', { class: 'p-3 text-sm opacity-60' }, emptyText?.(input.value) || 'No match'));
    list.querySelector('.menu-active')?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => { idx = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { idx = Math.min(idx + 1, filtered.length - 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { idx = Math.max(idx - 1, 0); render(); e.preventDefault(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (onEmptyEnter && input.value.trim() && (e.ctrlKey || !filtered.length)) { close(); onEmptyEnter(input.value.trim()); }
      else if (filtered[idx]) run(filtered[idx]);
    }
  });
  render();
  modal({ title, className: 'gs-picker', body: h('div', null, input, list), actions, onOpen: (c) => (close = c) });
}

/** Quick branch switcher dialog with filter and keyboard navigation. */
export async function branchSwitcher() {
  if (document.querySelector('.gs-picker')) return;
  await loadRefs();
  const head = state.overview?.status.branch.head;
  const items = state.refs.filter((r) => r.type !== 'tag').map((r) => ({
    label: r.name,
    badge: r.type === 'remote' ? badge('remote', 'remote') : r.name === head ? badge('current', 'head') : badge('local', 'branch'),
    run: () => (r.type === 'remote' ? act('checkoutRemote', { remoteBranch: r.name }, { success: `Checked out ${r.name}` }) : checkout(r.name)),
  }));
  pickerDialog({
    title: 'Switch branch',
    placeholder: 'Filter branches… (Enter to switch, Ctrl+Enter to create)',
    items,
    filter: (q) => items.filter((it) => it.label.toLowerCase().includes(q.toLowerCase())),
    emptyText: (q) => `No match — press Enter to create a branch named "${q}"`,
    onEmptyEnter: (name) => act('createBranch', { name, checkout: true }, { success: `Created ${name}` }),
    actions: [{ label: 'New branch…', onClick: () => { setTimeout(() => createBranch(), 0); } }],
  });
}

// ----- banner for in-progress operations -------------------------------------

function renderBanner() {
  const el = clear($('banner'));
  const ov = state.overview;
  if (!ov) return;
  const { op, detail } = ov.state;
  const conflicts = ov.status.conflicted.length;
  const ctl = (action, label, cls = '') => h('button', { class: `btn btn-sm ${cls}`, onclick: () => act('opControl', { op, action }, { success: `${op} ${action}` }) }, label);
  const banner = (kind, text, ...buttons) => h('div', { role: 'alert', class: `alert alert-${kind} alert-soft rounded-none border-x-0 border-t-0 py-2` },
    h('span', { class: 'flex-1' }, text), h('div', { class: 'flex gap-2' }, buttons));

  if (op) {
    let text;
    if (op === 'rebase') text = `Rebase in progress${detail?.step ? ` (${detail.step}/${detail.total})` : ''}${detail?.headName ? ` on ${detail.headName}` : ''}${detail?.onto ? ` onto ${detail.onto.slice(0, 7)}` : ''}.`;
    else if (op === 'merge') text = `Merge in progress${detail?.message ? `: ${detail.message.split('\n')[0]}` : ''}.`;
    else if (op === 'cherry-pick') text = `Cherry-pick of ${detail?.head?.slice(0, 7)} in progress.`;
    else if (op === 'revert') text = `Revert of ${detail?.head?.slice(0, 7)} in progress.`;
    else text = `${op} in progress.`;
    el.append(banner(conflicts ? 'error' : 'warning',
      [text, ' ', conflicts ? h('b', null, `${conflicts} conflicted file${conflicts > 1 ? 's' : ''} — resolve, then continue.`) : 'No conflicts left — you can continue.'],
      conflicts ? h('button', { class: 'btn btn-sm', onclick: () => navigate('changes') }, 'Resolve conflicts') : null,
      ctl('continue', 'Continue', 'btn-primary'),
      op !== 'merge' ? ctl('skip', 'Skip') : null,
      ctl('abort', 'Abort', 'btn-error'),
    ));
  } else if (ov.status.branch.detached && ov.status.branch.oid) {
    el.append(banner('info', `HEAD is detached at ${ov.status.branch.oid.slice(0, 7)}. Commits made here are not on any branch.`,
      h('button', { class: 'btn btn-sm', onclick: () => createBranch('HEAD') }, 'Create branch here')));
  }
  if (ov.state.bisecting) {
    const run = (cmd) => act('run', { command: `bisect ${cmd}` }, { showOutput: true, success: `bisect ${cmd}` });
    el.append(banner('info', 'Bisect in progress — test this commit and mark it.',
      h('button', { class: 'btn btn-sm btn-success', onclick: () => run('good') }, 'Good'),
      h('button', { class: 'btn btn-sm btn-warning', onclick: () => run('bad') }, 'Bad'),
      h('button', { class: 'btn btn-sm', onclick: () => run('skip') }, 'Skip'),
      h('button', { class: 'btn btn-sm btn-error', onclick: () => run('reset') }, 'End bisect')));
  }
}

// ----- command palette -------------------------------------------------------

function paletteItems() {
  const items = [];
  for (const g of NAV) for (const [id, label, , title] of g.items) items.push({ label: `Go to ${label}`, hint: title, run: () => navigate(id) });
  const cmds = [
    ['Fetch all', () => act('fetch', { all: true, prune: true }, { success: 'Fetched', label: 'Fetching' })],
    ['Pull', () => quickPull()],
    ['Pull (rebase)', () => quickPull('rebase')],
    ['Push', () => quickPush()],
    ['Push…', pushWithOptions],
    ['Force push (with lease)', () => act('push', { force: 'lease' }, { success: 'Force-pushed' })],
    ['Switch branch…', branchSwitcher],
    ['New branch…', () => createBranch()],
    ['New tag at HEAD…', () => createTag('HEAD')],
    ['Stash all changes', () => act('stashSave', { untracked: true }, { success: 'Stashed' })],
    ['Pop latest stash', () => act('stashApply', { ref: 'stash@{0}', pop: true }, { success: 'Stash popped' })],
    ['Stage all', () => act('stageAll', {}, { success: 'Staged all' })],
    ['Unstage all', () => act('unstageAll', {}, { success: 'Unstaged all' })],
    ['Undo last commit (keep changes)', () => act('undoLastCommit', {}, { success: 'Last commit undone; changes are staged' })],
    ['Add worktree…', () => navigate('worktrees', { new: '1' })],
    ['Reveal repository in file explorer', () => act('reveal', { path: '.' }, { refresh: false })],
    ['Open another repository…', closeRepo],
  ];
  for (const [label, run] of cmds) items.push({ label, run });
  for (const r of state.refs.filter((x) => x.type === 'branch')) items.push({ label: `Checkout ${r.name}`, hint: 'branch', run: () => checkout(r.name) });
  for (const r of state.refs.filter((x) => x.type === 'branch')) items.push({ label: `History of ${r.name}`, hint: 'branch', run: () => navigate('history', { ref: r.name }) });
  return items;
}

function fuzzy(q, s) {
  q = q.toLowerCase();
  s = s.toLowerCase();
  if (s.includes(q)) return 2;
  let i = 0;
  for (const c of s) if (c === q[i]) i++;
  return i === q.length ? 1 : 0;
}

export function openPalette() {
  if (!state.repo || document.querySelector('.gs-picker')) return;
  const all = paletteItems();
  pickerDialog({
    title: 'Command palette',
    placeholder: 'Type a command, view or branch…',
    items: all,
    filter: (q) => (q ? all.map((it) => ({ it, s: fuzzy(q, it.label) })).filter((x) => x.s).sort((a, b) => b.s - a.s).map((x) => x.it) : all),
  });
}

// ----- keyboard & theme ------------------------------------------------------

document.addEventListener('keydown', (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openPalette();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b' && state.repo) {
    e.preventDefault();
    branchSwitcher();
  } else if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && state.repo && !document.querySelector('.modal')) {
    if (e.key === 'r') refreshAll();
    else if (/^[1-9]$/.test(e.key)) {
      const flat = NAV.flatMap((g) => g.items);
      const item = flat[+e.key - 1];
      if (item) navigate(item[0]);
    }
  }
});

// Must match the themes enabled in styles/app.css.
const THEMES = ['dark', 'light', 'dim', 'night', 'nord', 'dracula', 'sunset', 'business', 'synthwave', 'coffee', 'corporate', 'emerald', 'winter', 'cupcake'];

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
}

function themeMenu(e) {
  const cur = document.documentElement.dataset.theme;
  contextMenu(e, [
    { header: 'Theme' },
    ...THEMES.map((t) => ({
      label: `${t === cur ? '●' : '○'} ${t[0].toUpperCase()}${t.slice(1)}`,
      onClick: () => {
        localStorage.setItem('theme', t);
        applyTheme(t);
      },
    })),
  ]);
}

// ----- boot ------------------------------------------------------------------

async function boot() {
  const savedTheme = localStorage.getItem('theme');
  applyTheme(THEMES.includes(savedTheme) ? savedTheme : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  renderSidebar();
  let info = {};
  try {
    info = await api('bootstrap', {}, { repo: null });
    state.platform = info.platform;
  } catch (err) {
    toast(err.message, 'error');
  }
  const r = parseHash();
  const candidate = r.repo || localStorage.getItem('lastRepo') || info.initialRepo;
  if (candidate) {
    if (r.repo) window.history.replaceState(null, '', location.pathname);
    const view = r.view && r.view !== 'welcome' ? r.view : undefined;
    if (await openRepo(candidate, { view, params: r.params })) return;
  }
  mountView('welcome');
}

boot();
