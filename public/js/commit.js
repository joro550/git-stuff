import { api, act } from './api.js';
import { prefs, setPref, state } from './state.js';
import { h, clear, spinner, avatar, fmtDate, relTime, refBadges, statusIcon, splitPath, copyText, contextMenu, linkify, confirmDialog, toggle, badge, segmented, errorBox } from './ui.js';
import { renderDiff } from './diff.js';
import { checkout, createBranch, createTag, resetTo, interactiveRebase, mergeInto } from './actions.js';

/** Context menu entries for a commit, shared by history-like views. */
export function commitMenuItems(c, { navigate } = {}) {
  const sha = c.sha;
  const short = sha.slice(0, 7);
  const merge = (c.parents || []).length > 1;
  return [
    { header: `${short} ${c.subject ? '— ' + c.subject.slice(0, 50) : ''}` },
    { label: 'Checkout (detached HEAD)', onClick: () => checkout(sha, { detach: true }) },
    { label: 'Create branch here…', onClick: () => createBranch(sha) },
    { label: 'Create tag here…', onClick: () => createTag(sha) },
    '-',
    { label: 'Cherry-pick onto current branch', onClick: () => act('cherryPick', { shas: [sha], mainline: merge ? 1 : undefined }, { success: `Cherry-picked ${short}` }) },
    { label: 'Revert this commit', onClick: async () => { if (await confirmDialog(`Revert ${short}?`, 'Creates a new commit that undoes these changes.', { confirmLabel: 'Revert' })) act('revert', { shas: [sha], mainline: merge ? 1 : undefined }, { success: `Reverted ${short}` }); } },
    { label: 'Merge into current branch…', onClick: () => mergeInto(sha) },
    { label: 'Reset current branch to here…', danger: true, onClick: () => resetTo(sha) },
    { label: 'Interactive rebase from here…', hint: 'commits after this one', onClick: () => interactiveRebase(sha) },
    '-',
    navigate ? { label: 'Browse files at this commit', onClick: () => navigate('files', { rev: sha }) } : null,
    navigate ? { label: 'Compare with HEAD', onClick: () => navigate('compare', { base: sha, head: 'HEAD' }) } : null,
    { label: 'Copy SHA', onClick: () => copyText(sha) },
    { label: 'Copy short SHA', onClick: () => copyText(short) },
    { label: 'Copy subject', onClick: () => copyText(c.subject || '') },
  ];
}

/**
 * Render full commit details into `el`.
 * opts: { navigate, onSelectCommit(sha) }
 */
export async function renderCommitPanel(el, sha, opts = {}) {
  clear(el).append(spinner());
  let c;
  try {
    c = await api('commitDetails', { sha });
  } catch (err) {
    clear(el).append(errorBox(err.message));
    return;
  }
  clear(el);
  const head = state.overview?.status.branch.head;
  const [subject, ...bodyLines] = c.message.split('\n');
  const body = bodyLines.join('\n').trim();
  let diffMode = prefs('diffMode', 'unified');
  let ignoreWs = prefs('ignoreWs', false);

  const containsEl = h('div', { class: 'text-xs' }, h('button', { class: 'link link-primary', onclick: loadContains }, 'Show branches & tags containing this commit'));
  async function loadContains() {
    containsEl.replaceChildren(spinner());
    try {
      const r = await api('commitBranches', { sha: c.sha });
      containsEl.replaceChildren(
        r.local.length || r.remote.length || r.tags.length
          ? h('div', { class: 'flex flex-wrap gap-1' },
            ...r.local.map((b) => badge(b, 'branch')),
            ...r.remote.map((b) => badge(b, 'remote')),
            ...r.tags.map((t) => badge(t, 'tag')))
          : h('span', { class: 'opacity-60' }, 'Not contained in any branch or tag (dangling)'),
      );
    } catch (err) {
      containsEl.replaceChildren(h('span', { class: 'text-error' }, err.message));
    }
  }

  const sameCommitter = c.committer === c.author && c.committerEmail === c.email;
  const filesEl = h('div');
  const totalAdd = c.files.reduce((s, f) => s + (f.added || 0), 0);
  const totalDel = c.files.reduce((s, f) => s + (f.deleted || 0), 0);

  el.append(h('div', { class: 'pb-10' },
    h('div', { class: 'flex flex-col gap-3 px-4 py-4 border-b border-base-300' },
      h('h2', { class: 'text-base font-semibold break-words' }, subject),
      c.refs.length ? h('div', { class: 'flex flex-wrap gap-1' }, refBadges(c.refs, { head })) : null,
      body ? h('pre', { class: 'whitespace-pre-wrap break-words font-sans text-[13px] bg-base-200 border border-base-300 rounded-box p-3', html: linkify(body) }) : null,
      h('div', { class: 'flex flex-col gap-3' },
        h('div', { class: 'flex items-center gap-3' }, avatar(c.author, c.email, 'w-9'), h('div', null,
          h('b', null, c.author), ' ', h('span', { class: 'text-xs opacity-60' }, `<${c.email}>`),
          h('div', { class: 'text-xs opacity-60', title: c.date }, `authored ${fmtDate(c.date)} (${relTime(c.date)})`),
          !sameCommitter ? h('div', { class: 'text-xs opacity-60' }, `committed by ${c.committer} ${fmtDate(c.committerDate)}`) : null)),
        h('div', { class: 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 items-baseline text-xs' },
          h('span', { class: 'opacity-60' }, 'SHA'), h('code', { class: 'sha cursor-pointer break-all hover:underline', title: 'Copy', onclick: () => copyText(c.sha) }, c.sha),
          h('span', { class: 'opacity-60' }, c.parents.length > 1 ? 'Parents' : 'Parent'),
          h('span', { class: 'flex gap-2' }, c.parents.length ? c.parents.map((p) => h('code', { class: 'sha cursor-pointer hover:underline', title: 'Go to parent', onclick: () => opts.onSelectCommit?.(p) }, p.slice(0, 7))) : h('span', { class: 'opacity-60' }, 'none (root commit)')),
          c.signature ? [h('span', { class: 'opacity-60' }, 'Signature'), h('span', null, `${c.signature.status === 'G' ? '✔ good' : c.signature.status} ${c.signature.signer || ''}`)] : null)),
      containsEl,
      h('div', { class: 'flex flex-wrap gap-1' },
        h('button', { class: 'btn btn-sm', onclick: () => checkout(c.sha, { detach: true }) }, 'Checkout'),
        h('button', { class: 'btn btn-sm', onclick: () => createBranch(c.sha) }, 'Branch…'),
        h('button', { class: 'btn btn-sm', onclick: () => act('cherryPick', { shas: [c.sha], mainline: c.parents.length > 1 ? 1 : undefined }, { success: 'Cherry-picked' }) }, 'Cherry-pick'),
        h('button', { class: 'btn btn-sm', onclick: (e) => contextMenu(e, commitMenuItems(c, opts)) }, 'More ▾')),
    ),
    h('div', { class: 'pane-toolbar sticky top-0 z-[2]' },
      h('b', null, `${c.files.length} file${c.files.length === 1 ? '' : 's'} changed`),
      h('span', { class: 'text-xs text-success' }, `+${totalAdd}`), h('span', { class: 'text-xs text-error' }, `−${totalDel}`),
      c.parents.length > 1 ? h('span', { class: 'text-xs opacity-60' }, '(vs first parent)') : null,
      h('div', { class: 'flex-1' }),
      segmented([['unified', 'Unified'], ['split', 'Split']], diffMode, (m) => { diffMode = m; setPref('diffMode', m); rerenderOpen(); }),
      toggle('Ignore ws', ignoreWs, (v) => { ignoreWs = v; setPref('ignoreWs', v); rerenderOpen(); }),
      h('button', { class: 'btn btn-xs btn-ghost', onclick: () => filesEl.querySelectorAll('.cf-item:not(.open) .cf-row').forEach((r) => r.click()) }, 'Expand all'),
      h('button', { class: 'btn btn-xs btn-ghost', onclick: () => filesEl.querySelectorAll('.cf-item.open .cf-row').forEach((r) => r.click()) }, 'Collapse all')),
    filesEl,
  ));

  const openFns = new Set();
  function rerenderOpen() {
    for (const fn of openFns) fn();
  }

  for (const f of c.files) {
    const { dir, name } = splitPath(f.path);
    const diffEl = h('div');
    const item = h('div', { class: 'cf-item' });
    const load = async () => {
      diffEl.replaceChildren(spinner());
      try {
        const r = await api('commitFileDiff', { sha: c.sha, parent: c.parents[0], path: f.path, oldPath: f.oldPath, ignoreWs });
        renderDiff(diffEl, r.diff, { mode: diffMode });
      } catch (err) {
        diffEl.replaceChildren(errorBox(err.message));
      }
    };
    const row = h('div', {
      class: 'cf-row',
      onclick: () => {
        item.classList.toggle('open');
        if (item.classList.contains('open')) {
          openFns.add(load);
          load();
        } else {
          openFns.delete(load);
          clear(diffEl);
        }
      },
      oncontextmenu: (e) => contextMenu(e, [
        { label: 'File history / play back', onClick: () => opts.navigate?.('filehistory', { path: f.path }) },
        { label: 'View file at this commit', disabled: f.status === 'D', onClick: () => opts.navigate?.('files', { rev: c.sha, path: f.path }) },
        { label: 'Blame at this commit', disabled: f.status === 'D', onClick: () => opts.navigate?.('files', { rev: c.sha, path: f.path, blame: '1' }) },
        { label: 'Copy path', onClick: () => copyText(f.path) },
      ]),
    },
    h('span', { class: 'caret' }, '▸'),
    statusIcon(f.status),
    h('span', { class: 'flex-1 min-w-0 truncate' }, f.oldPath ? h('span', { class: 'opacity-60' }, f.oldPath, ' → ') : null, name, dir ? h('span', { class: 'file-dir' }, ' ', dir) : null),
    f.binary ? h('span', { class: 'text-xs opacity-60' }, 'binary') : h('span', { class: 'text-xs' }, h('span', { class: 'text-success' }, `+${f.added ?? 0}`), ' ', h('span', { class: 'text-error' }, `−${f.deleted ?? 0}`)),
    statBar(f.added || 0, f.deleted || 0));
    item.append(row, diffEl);
    filesEl.append(item);
  }
  // Auto-expand when the commit touches only a few files.
  if (c.files.length && c.files.length <= 3) filesEl.querySelectorAll('.cf-row').forEach((r) => r.click());
}

export function statBar(add, del) {
  const total = add + del;
  const blocks = 5;
  const a = total ? Math.round((add / total) * blocks) : 0;
  const d = total ? blocks - a : 0;
  return h('span', { class: 'statbar' },
    ...Array.from({ length: blocks }, (_, i) => h('i', { class: i < a ? 'a' : i < a + d ? 'd' : '' })));
}
