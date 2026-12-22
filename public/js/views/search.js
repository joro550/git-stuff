import { api } from '../api.js';
import { h, clear, esc, spinner, empty, toggle, contextMenu, copyText, badge, errorBox } from '../ui.js';
import { refNames } from '../actions.js';

function highlight(text, re) {
  if (!re) return esc(text);
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}

export default {
  id: 'search',
  mount(el, params, { navigate }) {
    const opt = { ignoreCase: true, regex: false, word: false };
    const q = h('input', { type: 'search', placeholder: 'Search code (git grep)…', class: 'input input-sm flex-1 min-w-60', value: params.q || '', autofocus: true });
    const glob = h('input', { placeholder: 'Path filter e.g. *.js or src/', class: 'input input-sm w-52' });
    const rev = h('input', { value: params.rev || 'WORKTREE', list: 'search-revs', class: 'input input-sm w-36', title: 'WORKTREE searches tracked files on disk; or a branch/tag/SHA' });
    const revList = h('datalist', { id: 'search-revs' }, h('option', { value: 'WORKTREE' }), h('option', { value: 'HEAD' }), refNames().map((n) => h('option', { value: n })));
    const results = h('div', { class: 'pane-scroll p-4' }, empty('Type a search term and press Enter'));
    [q, glob, rev].forEach((i) => i.addEventListener('keydown', (e) => e.key === 'Enter' && run()));

    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar flex-wrap' }, q, glob, rev, revList,
        toggle('Ignore case', opt.ignoreCase, (v) => (opt.ignoreCase = v)),
        toggle('Regex', opt.regex, (v) => (opt.regex = v)),
        toggle('Whole word', opt.word, (v) => (opt.word = v)),
        h('button', { class: 'btn btn-sm btn-primary', onclick: run }, 'Search')),
      results));

    async function run() {
      const pattern = q.value;
      if (!pattern) return;
      results.replaceChildren(spinner('Searching…'));
      try {
        const r = await api('grep', { pattern, glob: glob.value.trim() || undefined, rev: rev.value.trim() || 'WORKTREE', ...opt });
        clear(results);
        if (!r.results.length) return results.append(empty('No matches'));
        const byFile = new Map();
        for (const m of r.results) {
          if (!byFile.has(m.path)) byFile.set(m.path, []);
          byFile.get(m.path).push(m);
        }
        results.append(h('div', { class: 'text-xs opacity-60 pb-2' }, `${r.results.length}${r.truncated ? '+' : ''} matches in ${byFile.size} files`));
        let re = null;
        try {
          re = new RegExp(opt.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opt.ignoreCase ? 'gi' : 'g');
        } catch { /* invalid JS regex; skip highlighting */ }
        const revValue = rev.value.trim() || 'WORKTREE';
        for (const [file, matches] of byFile) {
          const block = h('div', { class: 'mb-3 rounded-box border border-base-300 overflow-hidden' },
            h('div', {
              class: 'flex items-center gap-2 px-3 py-1.5 bg-base-200 border-b border-base-300',
              oncontextmenu: (e) => contextMenu(e, [
                { label: 'File history / play back', onClick: () => navigate('filehistory', { path: file }) },
                { label: 'Copy path', onClick: () => copyText(file) },
              ]),
            }, h('b', { class: 'font-mono text-xs' }, file), badge(matches.length)));
          const table = document.createElement('table');
          table.className = 'diff-table';
          table.innerHTML = matches.map((m) => `<tr class="cursor-pointer hover:bg-base-content/5" data-line="${m.line}"><td class="ln">${m.line}</td><td class="code">${highlight(m.text, re)}</td></tr>`).join('');
          table.addEventListener('click', (e) => {
            const tr = e.target.closest('tr');
            if (tr) navigate('files', { rev: revValue, path: file, line: tr.dataset.line });
          });
          block.append(h('div', { class: 'diffview diff-single' }, table));
          results.append(block);
        }
      } catch (err) {
        results.replaceChildren(errorBox(err.message));
      }
    }

    if (params.q) run();
  },
};
