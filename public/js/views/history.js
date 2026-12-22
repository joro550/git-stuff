import { api } from '../api.js';
import { state, prefs, setPref } from '../state.js';
import { h, splitPane, esc, relTime, fmtDate, debounce, contextMenu, empty, spinner, toggle, errorBox } from '../ui.js';
import { layoutGraph, graphSvg } from '../graph.js';
import { renderCommitPanel, commitMenuItems } from '../commit.js';
import { refNames } from '../actions.js';

const PAGE = 300;

export default {
  id: 'history',
  mount(el, params, { navigate }) {
    const f = {
      ref: params.ref || prefs('historyRef', '__all__'),
      search: params.search || '',
      author: params.author || '',
      path: params.path || '',
      pickaxe: '',
      firstParent: false,
      noMerges: false,
    };
    let commits = [];
    let done = false;
    let loading = false;
    let selectedSha = params.sha || null;
    let reqId = 0;

    const refInput = h('input', { value: f.ref === '__all__' ? '' : f.ref, placeholder: 'All branches', list: 'history-refs', class: 'input input-xs w-44', title: 'Branch, tag or commit. Empty = all branches' });
    const refList = h('datalist', { id: 'history-refs' });
    const search = h('input', { type: 'search', value: f.search, placeholder: 'Search message or SHA', class: 'input input-xs w-44' });
    const author = h('input', { value: f.author, placeholder: 'Author', class: 'input input-xs w-28' });
    const pathIn = h('input', { value: f.path, placeholder: 'Path filter', class: 'input input-xs w-36' });
    const pickaxe = h('input', { placeholder: 'Code added/removed (-S)', class: 'input input-xs w-44', title: 'Find commits that add or remove this text' });

    const reload = debounce(() => {
      f.ref = refInput.value.trim() || '__all__';
      setPref('historyRef', f.ref);
      f.search = search.value.trim();
      f.author = author.value.trim();
      f.path = pathIn.value.trim();
      f.pickaxe = pickaxe.value.trim();
      load(true);
    }, 350);
    [refInput, search, author, pathIn, pickaxe].forEach((i) => i.addEventListener('input', reload));
    refInput.addEventListener('change', reload);

    const countEl = h('span', { class: 'text-xs opacity-60' });
    const toolbar = h('div', { class: 'pane-toolbar flex-wrap' },
      refInput, refList, search, author, pathIn, pickaxe,
      toggle('First parent', f.firstParent, (v) => { f.firstParent = v; load(true); }, 'Follow only the first parent of merges'),
      toggle('No merges', f.noMerges, (v) => { f.noMerges = v; load(true); }),
      h('div', { class: 'flex-1' }),
      countEl);

    const listEl = h('div', { class: 'pane-scroll outline-none', tabindex: 0 });
    const detail = h('div', { class: 'pane-scroll' }, empty('Select a commit'));
    const left = h('div', { class: 'pane' }, toolbar, listEl);
    el.append(splitPane(left, detail, { key: 'history', initial: Math.round(innerWidth * 0.55) }));

    function fillRefs() {
      refList.replaceChildren(h('option', { value: 'HEAD' }), ...refNames().map((n) => h('option', { value: n })));
    }
    fillRefs();

    const filtered = () => !!(f.search || f.author || f.path || f.pickaxe);

    async function load(reset) {
      if (loading && !reset) return;
      const my = ++reqId;
      if (reset) {
        commits = [];
        done = false;
        listEl.replaceChildren(spinner());
      }
      loading = true;
      try {
        const r = await api('log', {
          all: f.ref === '__all__',
          ref: f.ref === '__all__' ? undefined : f.ref,
          search: f.search, author: f.author, path: f.path, pickaxe: f.pickaxe,
          firstParent: f.firstParent, noMerges: f.noMerges,
          skip: commits.length, limit: PAGE,
        });
        if (my !== reqId) return;
        if (r.error) listEl.replaceChildren(errorBox(r.error));
        commits = commits.concat(r.commits);
        if (r.commits.length < PAGE) done = true;
        render();
        if (selectedSha && reset) {
          const idx = commits.findIndex((c) => c.sha.startsWith(selectedSha));
          if (idx !== -1) select(idx, true);
          else showDetail(selectedSha);
        }
      } catch (err) {
        if (my === reqId) listEl.replaceChildren(errorBox(err.message));
      } finally {
        if (my === reqId) loading = false;
      }
    }

    function render() {
      const headSha = state.overview?.status.branch.oid;
      const head = state.overview?.status.branch.head;
      countEl.textContent = `${commits.length}${done ? '' : '+'} commits`;
      if (!commits.length) {
        listEl.replaceChildren(empty('No commits found'));
        return;
      }
      const showGraph = !filtered() && prefs('showGraph', true);
      const graph = showGraph ? layoutGraph(commits) : null;
      const cols = graph ? Math.min(graph.maxCols, 24) : 0;
      let html = '';
      commits.forEach((c, i) => {
        const badges = c.refs.filter((r) => r.type !== 'stash').map((r) => {
          const cls = r.type === 'tag' ? 'badge-warning badge-soft' : r.type === 'remote' ? 'badge-secondary badge-soft' : r.head || r.name === head || r.type === 'head' ? 'badge-primary' : 'badge-success badge-soft';
          return `<span class="badge badge-sm ${cls} mr-1 max-w-56 truncate align-middle">${r.type === 'tag' ? '🏷 ' : ''}${esc(r.name)}</span>`;
        }).join('');
        html += `<div class="commit-row${c.sha === selectedSha ? ' active' : ''}${c.parents.length > 1 ? ' merge' : ''}" data-i="${i}">`
          + (graph ? `<div class="flex-none h-7 pl-1" style="width:${cols * 14 + 4}px">${graphSvg(graph.rows[i], cols, c.sha === headSha)}</div>` : '<div class="w-2"></div>')
          + `<div class="flex-1 min-w-0 truncate pl-1">${badges}<span class="subj">${esc(c.subject)}</span></div>`
          + `<div class="w-32 truncate text-xs opacity-70 max-lg:hidden" title="${esc(c.email)}">${esc(c.author)}</div>`
          + `<div class="w-18 text-right text-xs opacity-50" title="${esc(fmtDate(c.date))}">${esc(relTime(c.date))}</div>`
          + `<div class="w-16 text-right"><code class="opacity-50">${esc(c.short)}</code></div></div>`;
      });
      if (!done) html += '<div class="p-3 text-xs opacity-60">Scroll for more…</div>';
      const st = listEl.scrollTop;
      listEl.innerHTML = html;
      listEl.scrollTop = st;
    }

    listEl.addEventListener('scroll', () => {
      if (!done && !loading && listEl.scrollTop + listEl.clientHeight > listEl.scrollHeight - 400) load(false);
    });
    listEl.addEventListener('click', (e) => {
      const row = e.target.closest('.commit-row');
      if (row) select(+row.dataset.i);
    });
    listEl.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.commit-row');
      if (!row) return;
      const c = commits[+row.dataset.i];
      contextMenu(e, [
        ...commitMenuItems(c, { navigate }),
        '-',
        { label: prefs('showGraph', true) ? 'Hide graph' : 'Show graph', onClick: () => { setPref('showGraph', !prefs('showGraph', true)); render(); } },
      ]);
    });
    listEl.addEventListener('keydown', (e) => {
      const idx = commits.findIndex((c) => c.sha === selectedSha);
      if (e.key === 'ArrowDown' && idx < commits.length - 1) { e.preventDefault(); select(idx + 1, true); }
      else if (e.key === 'ArrowUp' && idx > 0) { e.preventDefault(); select(idx - 1, true); }
    });

    function select(i, scroll) {
      const c = commits[i];
      if (!c) return;
      selectedSha = c.sha;
      listEl.querySelectorAll('.commit-row.active').forEach((r) => r.classList.remove('active'));
      const row = listEl.querySelector(`.commit-row[data-i="${i}"]`);
      row?.classList.add('active');
      if (scroll) row?.scrollIntoView({ block: 'nearest' });
      showDetail(c.sha);
    }

    function showDetail(sha) {
      renderCommitPanel(detail, sha, {
        navigate,
        onSelectCommit: (p) => {
          const idx = commits.findIndex((c) => c.sha === p);
          if (idx !== -1) select(idx, true);
          else {
            selectedSha = p;
            showDetail(p);
          }
        },
      });
    }

    load(true);

    return {
      refresh() {
        fillRefs();
        // Refresh only the first page to pick up new commits without losing scroll on long lists.
        if (commits.length <= PAGE) load(true);
      },
    };
  },
};
