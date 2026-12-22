import { api, act, blobUrl } from '../api.js';
import { h, clear, splitPane, esc, relTime, fmtDate, spinner, empty, copyText, contextMenu, toggle, badge, errorBox } from '../ui.js';
import { renderContent } from '../diff.js';
import { refNames } from '../actions.js';

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

function buildTree(paths) {
  const root = { name: '', children: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.children.has(parts[i])) node.children.set(parts[i], { name: parts[i], children: new Map(), files: [], path: parts.slice(0, i + 1).join('/') });
      node = node.children.get(parts[i]);
    }
    node.files.push(p);
  }
  return root;
}

export default {
  id: 'files',
  mount(el, params, { navigate }) {
    let rev = params.rev || 'HEAD';
    let selected = params.path || null;
    let blame = params.blame === '1';
    let files = [];
    let tree = null;
    const expanded = new Set();
    if (selected) {
      const parts = selected.split('/');
      for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join('/'));
    }

    const revInput = h('input', { value: rev, list: 'files-revs', class: 'input input-xs w-36', title: 'Revision (branch, tag, SHA, or WORKTREE)' });
    const revList = h('datalist', { id: 'files-revs' }, h('option', { value: 'WORKTREE' }), h('option', { value: 'HEAD' }), refNames().map((n) => h('option', { value: n })));
    revInput.addEventListener('change', () => {
      rev = revInput.value.trim() || 'HEAD';
      loadFiles();
    });
    const filterInput = h('input', { type: 'search', placeholder: 'Find file…', class: 'input input-xs flex-1' });
    filterInput.addEventListener('input', () => renderTree());

    const treeEl = h('div', { class: 'pane-scroll py-1 text-[12.5px]' });
    const viewHeader = h('div', { class: 'pane-toolbar' });
    const viewBody = h('div', { class: 'pane-scroll' }, empty('Select a file'));
    const left = h('div', { class: 'pane' }, h('div', { class: 'pane-toolbar' }, revInput, revList, filterInput), treeEl);
    const right = h('div', { class: 'pane' }, viewHeader, viewBody);
    el.append(splitPane(left, right, { key: 'files', initial: 320 }));

    async function loadFiles() {
      treeEl.replaceChildren(spinner());
      try {
        files = (await api('listFiles', { rev })).files;
        tree = buildTree(files);
        renderTree();
        if (selected) openFile(selected, params.line ? +params.line : null);
      } catch (err) {
        treeEl.replaceChildren(errorBox(err.message));
      }
    }

    function renderTree() {
      clear(treeEl);
      const q = filterInput.value.trim().toLowerCase();
      if (q) {
        const matches = files.filter((f) => f.toLowerCase().includes(q)).slice(0, 500);
        if (!matches.length) treeEl.append(empty('No files match'));
        for (const f of matches) treeEl.append(fileItem(f, 0, true));
        return;
      }
      if (!files.length) return treeEl.append(empty('No files'));
      renderNode(tree, 0);
    }

    function renderNode(node, depth) {
      const dirs = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirs) {
        const open = expanded.has(d.path);
        treeEl.append(h('div', {
          class: 'tree-item',
          style: { paddingLeft: `${8 + depth * 14}px` },
          onclick: () => {
            open ? expanded.delete(d.path) : expanded.add(d.path);
            renderTree();
          },
          oncontextmenu: (e) => contextMenu(e, [
            { label: 'History of this folder', onClick: () => navigate('history', { path: d.path }) },
            { label: 'Copy path', onClick: () => copyText(d.path) },
          ]),
        }, h('span', { class: 'inline-block w-3 opacity-50' }, open ? '▾' : '▸'), ' 📁 ', d.name));
        if (open) renderNode(d, depth + 1);
      }
      for (const f of node.files.sort((a, b) => a.localeCompare(b))) treeEl.append(fileItem(f, depth, false));
    }

    function fileItem(f, depth, full) {
      return h('div', {
        class: `tree-item file ${f === selected ? 'active' : ''}`,
        style: { paddingLeft: `${22 + depth * 14}px` },
        title: f,
        onclick: () => openFile(f),
        oncontextmenu: (e) => contextMenu(e, [
          { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f, ref: rev === 'WORKTREE' ? undefined : rev }) },
          { label: 'Blame', onClick: () => { blame = true; openFile(f); } },
          { label: 'Commits touching this file', onClick: () => navigate('history', { path: f }) },
          { label: 'Copy path', onClick: () => copyText(f) },
          rev === 'WORKTREE' ? { label: 'Open file', onClick: () => act('reveal', { path: f }, { refresh: false }) } : null,
        ]),
      }, full ? f : f.slice(f.lastIndexOf('/') + 1));
    }

    async function openFile(f, line = null) {
      selected = f;
      treeEl.querySelectorAll('.tree-item.active').forEach((x) => x.classList.remove('active'));
      [...treeEl.querySelectorAll('.tree-item.file')].find((x) => x.title === f)?.classList.add('active');
      renderHeader();
      viewBody.replaceChildren(spinner());
      try {
        if (IMAGE_RE.test(f)) {
          viewBody.replaceChildren(h('div', { class: 'p-4 text-center' }, h('img', { class: 'checker inline-block max-w-full max-h-[75vh] border border-base-300 rounded', src: blobUrl(rev, f) })));
          return;
        }
        if (blame) return renderBlame(f);
        const r = await api('fileAt', { rev, path: f });
        if (selected !== f) return;
        if (r.binary) return viewBody.replaceChildren(empty(`Binary file (${r.size} bytes)`));
        if (r.tooLarge) return viewBody.replaceChildren(empty(`File too large to display (${r.size} bytes)`));
        if (r.missing) return viewBody.replaceChildren(empty('File does not exist at this revision'));
        renderContent(viewBody, r.content, { highlight: line });
      } catch (err) {
        viewBody.replaceChildren(errorBox(err.message));
      }
    }

    function renderHeader() {
      clear(viewHeader);
      if (!selected) return;
      viewHeader.append(
        h('b', { class: 'min-w-0 truncate' }, selected),
        badge(rev),
        h('div', { class: 'flex-1' }),
        toggle('Blame', blame, (v) => { blame = v; openFile(selected); }),
        h('button', { class: 'btn btn-xs btn-soft btn-primary', onclick: () => navigate('filehistory', { path: selected, ref: rev === 'WORKTREE' ? undefined : rev }) }, '▶ Play history'),
        h('button', { class: 'btn btn-xs', onclick: () => navigate('history', { path: selected }) }, 'Commits'),
        h('button', { class: 'btn btn-ghost btn-xs', title: 'Copy path', onclick: () => copyText(selected) }, '⧉'),
      );
    }

    async function renderBlame(f) {
      const r = await api('blame', { rev, path: f });
      if (selected !== f) return;
      const times = Object.values(r.commits).map((c) => c.time || 0);
      const min = Math.min(...times);
      const max = Math.max(...times);
      let prev = null;
      const rows = r.lines.map((l) => {
        const c = r.commits[l.sha];
        const first = l.sha !== prev;
        prev = l.sha;
        const age = max > min ? (c.time - min) / (max - min) : 1;
        const uncommitted = /^0+$/.test(l.sha);
        const info = first
          ? `<span class="b-sha" data-sha="${l.sha}">${uncommitted ? 'uncommitted' : l.sha.slice(0, 7)}</span> <span>${esc(c.author || '')}</span> <span class="opacity-50">${c.time ? esc(relTime(new Date(c.time * 1000).toISOString())) : ''}</span>`
          : '';
        const title = uncommitted ? 'Not committed yet' : `${c.summary || ''}\n${c.author} — ${c.time ? fmtDate(new Date(c.time * 1000).toISOString()) : ''}`;
        return `<tr class="${first ? 'b-first' : ''}"><td class="blame-info" title="${esc(title)}" style="--age:${age.toFixed(2)}">${info}</td><td class="ln">${l.line}</td><td class="code">${esc(l.text) || ' '}</td></tr>`;
      });
      const wrap = h('div', { class: 'diffview diff-single blame' });
      wrap.innerHTML = `<table class="diff-table">${rows.join('')}</table>`;
      wrap.addEventListener('click', (e) => {
        const s = e.target.closest('.b-sha');
        if (s && !/^0+$/.test(s.dataset.sha)) navigate('history', { sha: s.dataset.sha, ref: rev === 'WORKTREE' ? 'HEAD' : rev });
      });
      viewBody.replaceChildren(wrap);
    }

    loadFiles();
    return {
      refresh() {
        if (rev === 'WORKTREE') loadFiles();
      },
    };
  },
};
