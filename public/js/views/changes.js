import { api, act, blobUrl } from '../api.js';
import { state, prefs, setPref } from '../state.js';
import { h, clear, splitPane, statusIcon, splitPath, contextMenu, confirmDialog, toast, empty, spinner, copyText, toggle, esc, formDialog, badge, segmented, checkbox, errorBox } from '../ui.js';
import { renderDiff } from '../diff.js';
import { pushWithOptions } from '../actions.js';

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

export default {
  id: 'changes',
  mount(el, _params, { navigate }) {
    let selected = null; // { kind: 'staged'|'unstaged'|'untracked'|'conflicted', path, orig }
    let multi = new Set(); // keys `${kind}:${path}` for multi selection
    let lastClicked = null;
    let diffCtl = null;
    let diffOpts = { mode: prefs('diffMode', 'unified'), ignoreWs: prefs('ignoreWs', false), context: prefs('context', 3) };

    const lists = h('div', { class: 'pane-scroll' });
    const commitBox = buildCommitBox();
    const left = h('div', { class: 'pane' }, buildLeftToolbar(), lists, commitBox.el);
    const diffHeader = h('div', { class: 'pane-toolbar' });
    const diffBody = h('div', { class: 'pane-scroll' });
    const right = h('div', { class: 'pane' }, diffHeader, diffBody);
    el.append(splitPane(left, right, { key: 'changes', initial: 400 }));

    function buildLeftToolbar() {
      return h('div', { class: 'pane-toolbar' },
        h('b', null, 'Changes'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', title: 'Stage everything', onclick: () => act('stageAll', {}, {}) }, 'Stage all'),
        h('button', { class: 'btn btn-xs', title: 'Unstage everything', onclick: () => act('unstageAll', {}, {}) }, 'Unstage all'),
        h('button', { class: 'btn btn-ghost btn-xs', title: 'More', onclick: (e) => contextMenu(e, [
          { label: 'Discard all changes…', danger: true, onClick: discardAll },
          { label: 'Clean untracked files…', danger: true, onClick: cleanUntracked },
          '-',
          { label: 'Stash all changes', onClick: () => act('stashSave', { untracked: true }, { success: 'Changes stashed' }) },
          { label: 'Stash staged changes only', onClick: () => act('stashSave', { staged: true }, { success: 'Staged changes stashed' }) },
          '-',
          { label: 'Undo last commit (keep changes staged)', onClick: undoLast },
        ]) }, '⋯'));
    }

    // ----- file lists -------------------------------------------------------

    function renderLists() {
      const s = state.overview?.status;
      clear(lists);
      if (!s) return;
      const unstaged = [...s.unstaged.map((f) => ({ ...f, kind: 'unstaged' })), ...s.untracked.map((f) => ({ ...f, kind: 'untracked' }))];
      const staged = s.staged.map((f) => ({ ...f, kind: 'staged' }));
      const conflicted = s.conflicted.map((f) => ({ ...f, kind: 'conflicted' }));
      if (!unstaged.length && !staged.length && !conflicted.length) {
        lists.append(empty('Working tree clean', 'Nothing to commit.'));
      }
      if (conflicted.length) lists.append(section('Conflicts', conflicted, [
        { label: 'Mark all resolved', onClick: () => act('stage', { paths: conflicted.map((f) => f.path) }, { success: 'Marked all resolved' }) },
      ], 'danger'));
      if (staged.length) lists.append(section('Staged', staged, [
        { label: 'Unstage all', onClick: () => act('unstageAll', {}, {}) },
      ]));
      if (unstaged.length) lists.append(section('Unstaged', unstaged, [
        { label: 'Stage all', onClick: () => act('stageAll', {}, {}) },
        { label: 'Discard all', danger: true, onClick: discardAll },
      ]));
      commitBox.update();
    }

    function section(title, files, actions, cls = '') {
      const body = h('div', { class: 'py-0.5' });
      for (const f of files) body.append(fileRow(f, files));
      return h('div', null,
        h('div', { class: `section-head ${cls === 'danger' ? 'text-error!' : ''}` },
          h('span', null, title), h('span', { class: `badge badge-xs ${cls === 'danger' ? 'badge-error' : 'badge-ghost'}` }, files.length),
          h('div', { class: 'flex-1' }),
          actions.map((a) => h('button', { class: `btn btn-ghost btn-xs normal-case font-normal tracking-normal ${a.danger ? 'text-error' : ''}`, onclick: a.onClick }, a.label))),
        body);
    }

    const key = (f) => `${f.kind}:${f.path}`;

    function fileRow(f, siblings) {
      const { dir, name } = splitPath(f.path);
      const isSel = selected && selected.kind === f.kind && selected.path === f.path;
      const row = h('div', {
        class: `file-row ${isSel ? 'active' : ''} ${multi.has(key(f)) ? 'multi' : ''}`,
        title: f.orig ? `${f.orig} → ${f.path}` : f.path,
        onclick: (e) => {
          if (e.ctrlKey || e.metaKey) {
            multi.has(key(f)) ? multi.delete(key(f)) : multi.add(key(f));
            if (selected && !multi.size) multi.add(key(selected));
          } else if (e.shiftKey && lastClicked && lastClicked.kind === f.kind) {
            const a = siblings.findIndex((x) => x.path === lastClicked.path);
            const b = siblings.findIndex((x) => x.path === f.path);
            multi = new Set(siblings.slice(Math.min(a, b), Math.max(a, b) + 1).map(key));
          } else {
            multi = new Set();
            lastClicked = f;
            select(f);
            return;
          }
          lastClicked = f;
          renderLists();
        },
        ondblclick: () => primaryAction(f),
        oncontextmenu: (e) => fileMenu(e, f),
      },
      statusIcon(f.kind === 'conflicted' ? 'U' : f.status),
      h('span', { class: 'flex-1 min-w-0 truncate' }, name, dir ? h('span', { class: 'file-dir' }, ' ', dir) : null),
      f.kind === 'conflicted' ? badge(f.status, 'danger', { title: f.kind }) : null,
      h('span', { class: 'row-actions' },
        f.kind === 'staged'
          ? h('button', { class: 'btn btn-ghost btn-xs btn-square', title: 'Unstage', onclick: (e) => { e.stopPropagation(); unstage(targets(f)); } }, '−')
          : f.kind === 'conflicted'
            ? h('button', { class: 'btn btn-ghost btn-xs btn-square text-success', title: 'Mark resolved', onclick: (e) => { e.stopPropagation(); act('resolveConflict', { path: f.path }, { success: `Resolved ${f.path}` }); } }, '✓')
            : [
                h('button', { class: 'btn btn-ghost btn-xs btn-square text-error', title: 'Discard changes', onclick: (e) => { e.stopPropagation(); discard(targets(f)); } }, '↶'),
                h('button', { class: 'btn btn-ghost btn-xs btn-square text-success', title: 'Stage', onclick: (e) => { e.stopPropagation(); stage(targets(f)); } }, '+'),
              ]));
      return row;
    }

    /** Files an action applies to: the multi-selection if f is part of it, otherwise just f. */
    function targets(f) {
      if (multi.size > 1 && multi.has(key(f))) {
        const s = state.overview.status;
        const all = [...s.staged.map((x) => ({ ...x, kind: 'staged' })), ...s.unstaged.map((x) => ({ ...x, kind: 'unstaged' })), ...s.untracked.map((x) => ({ ...x, kind: 'untracked' })), ...s.conflicted.map((x) => ({ ...x, kind: 'conflicted' }))];
        return all.filter((x) => multi.has(key(x)));
      }
      return [f];
    }

    function primaryAction(f) {
      if (f.kind === 'staged') unstage([f]);
      else if (f.kind === 'conflicted') act('resolveConflict', { path: f.path }, {});
      else stage([f]);
    }

    function stage(fs) {
      multi = new Set();
      return act('stage', { paths: fs.map((f) => f.path) }, {});
    }
    function unstage(fs) {
      multi = new Set();
      return act('unstage', { paths: fs.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])) }, {});
    }
    async function discard(fs) {
      const untracked = fs.filter((f) => f.kind === 'untracked').map((f) => f.path);
      const ok = await confirmDialog(
        fs.length === 1 ? `Discard changes to ${fs[0].path}?` : `Discard changes to ${fs.length} files?`,
        untracked.length ? `${untracked.length} untracked file(s) will be deleted permanently.` : 'Unstaged changes will be lost permanently.',
        { danger: true, confirmLabel: 'Discard' },
      );
      if (!ok) return;
      multi = new Set();
      return act('discard', { paths: fs.map((f) => f.path), untracked }, { success: 'Changes discarded' });
    }

    async function discardAll() {
      const r = await confirmDialog('Discard ALL changes?', 'This resets all tracked files to HEAD (staged and unstaged). This cannot be undone.', {
        danger: true, confirmLabel: 'Discard all', checkboxes: [{ name: 'untracked', label: 'Also delete untracked files' }],
      });
      if (!r) return;
      act('discardAll', { untracked: r.untracked }, { success: 'All changes discarded' });
    }

    async function cleanUntracked() {
      const preview = await api('clean', { dryRun: true, dirs: true }).catch((e) => toast(e.message, 'error'));
      if (!preview) return;
      if (!preview.files.length) return toast('Nothing to clean', 'info');
      const r = await confirmDialog(`Delete ${preview.files.length} untracked item(s)?`,
        h('ul', { class: 'list-disc pl-5 max-h-56 overflow-auto font-mono text-xs' }, preview.files.map((f) => h('li', null, f))),
        { danger: true, confirmLabel: 'Delete', checkboxes: [{ name: 'ignored', label: 'Also remove ignored files (-x)' }] });
      if (!r) return;
      act('clean', { dirs: true, ignored: r.ignored }, { success: 'Cleaned untracked files' });
    }

    async function undoLast() {
      const ok = await confirmDialog('Undo last commit?', `"${state.overview.headSubject}" will be removed from the branch; its changes stay staged.`, { confirmLabel: 'Undo commit' });
      if (ok) act('undoLastCommit', {}, { success: 'Commit undone' });
    }

    function fileMenu(e, f) {
      const ts = targets(f);
      const many = ts.length > 1;
      contextMenu(e, [
        many ? { header: `${ts.length} files` } : null,
        f.kind === 'staged' ? { label: 'Unstage', onClick: () => unstage(ts) } : null,
        f.kind === 'unstaged' || f.kind === 'untracked' ? { label: 'Stage', onClick: () => stage(ts) } : null,
        f.kind === 'unstaged' || f.kind === 'untracked' ? { label: 'Discard changes…', danger: true, onClick: () => discard(ts) } : null,
        f.kind === 'conflicted' ? { label: 'Resolve using ours', onClick: () => act('resolveConflict', { path: f.path, side: 'ours' }, { success: 'Resolved with our version' }) } : null,
        f.kind === 'conflicted' ? { label: 'Resolve using theirs', onClick: () => act('resolveConflict', { path: f.path, side: 'theirs' }, { success: 'Resolved with their version' }) } : null,
        f.kind === 'conflicted' ? { label: 'Mark as resolved', onClick: () => act('resolveConflict', { path: f.path }, {}) } : null,
        { label: many ? 'Stash these files' : 'Stash this file', onClick: () => act('stashSave', { paths: ts.map((x) => x.path), untracked: ts.some((x) => x.kind === 'untracked'), message: `Stash of ${ts.map((x) => x.path).join(', ')}`.slice(0, 120) }, { success: 'Stashed' }) },
        '-',
        !many ? { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f.path }) } : null,
        !many && f.kind !== 'untracked' ? { label: 'Blame', onClick: () => navigate('files', { path: f.path, rev: 'WORKTREE', blame: '1' }) } : null,
        !many ? { label: 'Open file', onClick: () => act('reveal', { path: f.path }, { refresh: false }) } : null,
        !many ? { label: 'Reveal in folder', onClick: () => act('reveal', { path: f.path, parent: true }, { refresh: false }) } : null,
        !many ? { label: 'Copy path', onClick: () => copyText(f.path) } : null,
        f.kind === 'untracked' && !many ? { label: 'Add to .gitignore', onClick: () => addToGitignore(f.path) } : null,
      ]);
    }

    async function addToGitignore(p) {
      const v = await formDialog('Add to .gitignore', [{ name: 'pattern', label: 'Pattern', value: '/' + p }], { confirmLabel: 'Add' });
      if (!v) return;
      await act('appendGitignore', { pattern: v.pattern }, { success: `Added ${v.pattern} to .gitignore` });
    }

    // ----- diff panel -------------------------------------------------------

    async function select(f) {
      selected = f;
      renderLists();
      await loadDiff();
    }

    async function loadDiff() {
      clear(diffHeader);
      if (!selected) {
        diffBody.replaceChildren(empty('Select a file to see its changes'));
        return;
      }
      const f = selected;
      renderDiffToolbar(f, 0);
      diffBody.replaceChildren(spinner());
      try {
        if (IMAGE_RE.test(f.path) && f.kind !== 'conflicted') {
          diffBody.replaceChildren(imageCompare(f));
          return;
        }
        const r = await api('diffFile', { path: f.path, orig: f.orig, kind: f.kind, ignoreWs: diffOpts.ignoreWs, context: diffOpts.context });
        if (selected !== f) return;
        clear(diffBody);
        if (r.conflicted) return renderConflict(f, r);
        if (r.note && !r.diff) return diffBody.append(empty(r.note));
        const hunkActions = f.kind === 'staged'
          ? [{ label: 'Unstage hunk', reverse: true, run: (patch) => applyPatch(patch, { cached: true, reverse: true }) }]
          : f.kind === 'unstaged'
            ? [
                { label: 'Discard hunk', reverse: true, danger: true, run: async (patch, { lines }) => { if (await confirmDialog('Discard?', `Discard ${lines ? lines + ' selected line(s)' : 'this hunk'} from the working tree? This cannot be undone.`, { danger: true, confirmLabel: 'Discard' })) applyPatch(patch, { reverse: true }); } },
                { label: 'Stage hunk', run: (patch) => applyPatch(patch, { cached: true }) },
              ]
            : [];
        diffCtl = renderDiff(diffBody, r.diff, {
          mode: diffOpts.mode,
          hunkActions,
          selectable: hunkActions.length > 0,
          onSelectionChange: (n) => renderDiffToolbar(f, n),
        });
      } catch (err) {
        diffBody.replaceChildren(errorBox(err.message));
      }
    }

    function applyPatch(patch, opts) {
      return act('applyPatch', { patch, ...opts }, {});
    }

    function renderDiffToolbar(f, selCount) {
      clear(diffHeader);
      const { dir, name } = splitPath(f.path);
      diffHeader.append(
        h('span', { class: 'min-w-0 truncate' }, h('b', null, name), dir ? h('span', { class: 'file-dir' }, ' ', dir) : null),
        badge(f.kind, f.kind === 'staged' ? 'branch' : f.kind === 'conflicted' ? 'danger' : 'neutral'),
        h('div', { class: 'flex-1' }),
        selCount && f.kind === 'unstaged' ? h('button', { class: 'btn btn-xs btn-primary', onclick: () => applyPatch(diffCtl.selectionPatch(false), { cached: true }) }, `Stage ${selCount} line(s)`) : null,
        selCount && f.kind === 'staged' ? h('button', { class: 'btn btn-xs btn-primary', onclick: () => applyPatch(diffCtl.selectionPatch(true), { cached: true, reverse: true }) }, `Unstage ${selCount} line(s)`) : null,
        f.kind !== 'conflicted' ? [
          segmented([['unified', 'Unified'], ['split', 'Split']], diffOpts.mode, (m) => { diffOpts.mode = m; setPref('diffMode', m); loadDiff(); }),
          toggle('Ignore whitespace', diffOpts.ignoreWs, (v) => { diffOpts.ignoreWs = v; setPref('ignoreWs', v); loadDiff(); }),
          h('select', { class: 'select select-xs w-24', title: 'Context lines', onchange: (e) => { diffOpts.context = +e.target.value; setPref('context', diffOpts.context); loadDiff(); } },
            [3, 10, 25, 100000].map((n) => h('option', { value: n, selected: diffOpts.context === n }, n === 100000 ? 'Full file' : `${n} lines`))),
        ] : null,
        f.kind === 'staged' ? h('button', { class: 'btn btn-xs', onclick: () => unstage([f]) }, 'Unstage file') : null,
        f.kind === 'unstaged' || f.kind === 'untracked' ? [
          h('button', { class: 'btn btn-xs btn-ghost text-error', onclick: () => discard([f]) }, 'Discard'),
          h('button', { class: 'btn btn-xs btn-soft btn-success', onclick: () => stage([f]) }, 'Stage file'),
        ] : null,
        h('button', { class: 'btn btn-ghost btn-xs', title: 'File history', onclick: () => navigate('filehistory', { path: f.path }) }, '▶'),
      );
    }

    function imageCompare(f) {
      const before = f.kind === 'untracked' ? null : blobUrl(f.kind === 'staged' ? 'HEAD' : ':0', f.path);
      const after = f.kind === 'staged' ? blobUrl(':0', f.path) : blobUrl('WORKTREE', f.path);
      const none = () => h('div', { class: 'opacity-60' }, '(none)');
      const img = (src, label) => h('div', { class: 'flex-1 min-w-52 text-center' }, h('div', { class: 'text-xs opacity-60 mb-1' }, label), src && f.status !== 'A' ? h('img', { class: 'checker max-w-full max-h-[70vh] mx-auto border border-base-300 rounded', src, onerror: (e) => e.target.replaceWith(none()) }) : none());
      return h('div', { class: 'flex flex-wrap gap-4 p-4' }, img(before, 'Before'), f.status === 'D' ? img(null, 'After') : img(after, 'After'));
    }

    function renderConflict(f, r) {
      const actions = h('div', { class: 'flex flex-wrap items-center gap-2 p-3' },
        h('span', { class: 'opacity-70' }, `Conflict: ${f.status} (${state.overview.status.conflicted.find((c) => c.path === f.path)?.kind || ''})`),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-sm', onclick: () => act('resolveConflict', { path: f.path, side: 'ours' }, { success: 'Used our version' }) }, 'Use ours (current)'),
        h('button', { class: 'btn btn-sm', onclick: () => act('resolveConflict', { path: f.path, side: 'theirs' }, { success: 'Used their version' }) }, 'Use theirs (incoming)'),
        h('button', { class: 'btn btn-sm', onclick: () => act('reveal', { path: f.path }, { refresh: false }) }, 'Open in editor'),
        h('button', { class: 'btn btn-sm btn-primary', onclick: () => act('resolveConflict', { path: f.path }, { success: 'Marked resolved' }) }, 'Mark resolved'));
      diffBody.append(actions);
      if (r.content == null) {
        diffBody.append(empty(r.binary ? 'Binary file — choose ours or theirs.' : r.missing ? 'File deleted on one side — choose a version.' : 'Cannot display file'));
        return;
      }
      let zone = null;
      const rows = r.content.split('\n').map((line, i) => {
        let cls = '';
        if (line.startsWith('<<<<<<<')) { zone = 'ours'; cls = 'marker'; }
        else if (line.startsWith('|||||||') && zone) { zone = 'base'; cls = 'marker'; }
        else if (line.startsWith('=======') && zone) { zone = 'theirs'; cls = 'marker'; }
        else if (line.startsWith('>>>>>>>') && zone) { zone = null; cls = 'marker'; }
        else if (zone) cls = `cf-${zone}`;
        return `<tr class="${cls}"><td class="ln">${i + 1}</td><td class="code">${esc(line) || ' '}</td></tr>`;
      });
      const wrap = h('div', { class: 'diffview diff-single conflict-view' });
      wrap.innerHTML = `<table class="diff-table">${rows.join('')}</table>`;
      diffBody.append(h('div', { class: 'flex gap-2 px-3 pb-2 text-xs' }, h('span', { class: 'cf-ours rounded px-1.5' }, 'ours / current'), h('span', { class: 'cf-theirs rounded px-1.5' }, 'theirs / incoming')), wrap);
      wrap.querySelector('tr.marker')?.scrollIntoView({ block: 'center' });
    }

    // ----- commit box -------------------------------------------------------

    function buildCommitBox() {
      const summary = h('input', { placeholder: 'Summary (required)', class: 'grow font-semibold' });
      const counter = h('span', { class: 'text-xs opacity-50' });
      const desc = h('textarea', { class: 'textarea textarea-sm w-full', placeholder: 'Description', rows: 3 });
      const amendL = checkbox('Amend', false, { title: 'Replace the last commit' });
      const signoffL = checkbox('Sign-off', prefs('signoff', false), { title: 'Add Signed-off-by trailer' });
      const noVerifyL = checkbox('Skip hooks', false, { title: 'Skip pre-commit and commit-msg hooks' });
      const amend = amendL.input;
      const signoff = signoffL.input;
      const noVerify = noVerifyL.input;
      const commitBtn = h('button', { class: 'btn btn-primary btn-sm join-item flex-1 truncate', onclick: () => doCommit(false) }, 'Commit');
      const lastLine = h('div', { class: 'text-xs opacity-60 truncate' });
      const draftKey = () => `draft:${state.repo}`;

      const savedDraft = JSON.parse(sessionStorage.getItem(draftKey()) || 'null');
      if (savedDraft) {
        summary.value = savedDraft.summary || '';
        desc.value = savedDraft.desc || '';
      }
      const saveDraft = () => sessionStorage.setItem(draftKey(), JSON.stringify({ summary: summary.value, desc: desc.value }));

      summary.addEventListener('input', () => { saveDraft(); update(); });
      desc.addEventListener('input', saveDraft);
      signoff.addEventListener('change', () => setPref('signoff', signoff.checked));
      [summary, desc].forEach((x) => x.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          doCommit(e.shiftKey);
        }
      }));
      amend.addEventListener('change', async () => {
        if (amend.checked && !summary.value.trim()) {
          const msg = await api('lastCommitMessage');
          const [first, ...rest] = msg.split('\n');
          summary.value = first;
          desc.value = rest.join('\n').trim();
        }
        update();
      });

      function update() {
        const s = state.overview?.status;
        if (!s) return;
        const n = summary.value.length;
        counter.textContent = n ? String(n) : '';
        counter.className = `text-xs ${n > 72 ? 'text-error' : n > 50 ? 'text-warning' : 'opacity-50'}`;
        const branch = s.branch.head || 'detached HEAD';
        commitBtn.textContent = amend.checked ? `Amend last commit on ${branch}` : `Commit ${s.staged.length ? s.staged.length + ' file' + (s.staged.length > 1 ? 's' : '') + ' ' : ''}to ${branch}`;
        commitBtn.disabled = !amend.checked && !summary.value.trim();
        const subj = state.overview.headSubject;
        clear(lastLine);
        if (subj) lastLine.append('Last: ', h('span', { title: subj }, subj.length > 50 ? subj.slice(0, 50) + '…' : subj), ' · ', h('button', { class: 'link link-primary', onclick: undoLast }, 'Undo'));
      }

      async function doCommit(andPush) {
        const s = state.overview.status;
        if (s.conflicted.length) return toast('Resolve conflicts before committing.', 'error');
        const wasAmend = amend.checked;
        if (!s.staged.length && !wasAmend) {
          if (!s.unstaged.length && !s.untracked.length) return toast('Nothing to commit', 'warn');
          const ok = await confirmDialog('No staged changes', 'Stage all changes (including untracked files) and commit them?', { confirmLabel: 'Stage all & commit' });
          if (!ok) return;
          if (!(await act('stageAll', {}, { refresh: false }))) return;
        }
        const message = summary.value.trim() + (desc.value.trim() ? `\n\n${desc.value.trim()}` : '');
        const r = await act('commit', { message, amend: wasAmend, signoff: signoff.checked, noVerify: noVerify.checked }, { success: wasAmend ? 'Commit amended' : 'Committed' });
        if (!r) return;
        summary.value = '';
        desc.value = '';
        amend.checked = false;
        sessionStorage.removeItem(draftKey());
        selected = null;
        if (andPush) {
          // Amending rewrites history, so let the user pick a force mode.
          if (wasAmend) pushWithOptions();
          else act('push', {}, { success: 'Pushed', label: 'Pushing' });
        }
      }

      const el = h('div', { class: 'flex flex-none flex-col gap-2 p-3 border-t border-base-300 bg-base-200' },
        h('label', { class: 'input input-sm w-full' }, summary, counter),
        desc,
        h('div', { class: 'flex flex-wrap gap-x-4 gap-y-1' }, amendL, signoffL, noVerifyL),
        h('div', { class: 'join w-full' },
          commitBtn,
          h('button', { class: 'btn btn-primary btn-sm join-item px-2 border-l-primary-content/30', title: 'More commit options', onclick: (e) => contextMenu(e, [
            { label: 'Commit & Push', hint: 'Ctrl+Shift+Enter', onClick: () => doCommit(true) },
            { label: 'Commit (allow empty)', onClick: async () => {
              const message = summary.value.trim() || 'Empty commit';
              if (await act('commit', { message, allowEmpty: true }, { success: 'Empty commit created' })) summary.value = '';
            } },
          ]) }, '▾')),
        lastLine);
      return { el, update };
    }

    renderLists();
    loadDiff();

    return {
      refresh() {
        // Keep the selection if the file still has changes of the same kind.
        const s = state.overview?.status;
        if (selected && s) {
          const pool = { staged: s.staged, unstaged: s.unstaged, untracked: s.untracked, conflicted: s.conflicted }[selected.kind];
          const still = pool?.find((x) => x.path === selected.path);
          if (still) selected = { ...still, kind: selected.kind };
          else {
            // Follow the file to its other list (e.g. after staging it).
            const other = [['staged', s.staged], ['unstaged', s.unstaged], ['untracked', s.untracked], ['conflicted', s.conflicted]].find(([, l]) => l.some((x) => x.path === selected.path));
            selected = other ? { ...other[1].find((x) => x.path === selected.path), kind: other[0] } : null;
          }
        }
        renderLists();
        loadDiff();
      },
    };
  },
};
