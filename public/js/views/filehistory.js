import { api } from '../api.js';
import { prefs, setPref } from '../state.js';
import { h, clear, splitPane, relTime, fmtDate, spinner, empty, avatar, copyText, toggle, statusLabel, contextMenu, badge, segmented, errorBox } from '../ui.js';
import { renderDiff, contentAsDiff, diffStats, parseDiff } from '../diff.js';

export default {
  id: 'filehistory',
  mount(el, params, { navigate }) {
    let filePath = params.path || '';
    let ref = params.ref || 'HEAD';
    let revs = []; // chronological: 0 = oldest
    let idx = -1;
    let playing = false;
    let timer = null;
    const cache = new Map();
    let allFiles = null;
    const opt = {
      speed: prefs('playSpeed', 1500),
      fold: prefs('playFold', false),
      follow: prefs('playFollow', true),
      ignoreWs: prefs('playIgnoreWs', false),
      renames: true,
    };

    // ----- toolbar with path picker ----------------------------------------
    const pathInput = h('input', { value: filePath, placeholder: 'Path of a file in the repository…', class: 'input input-sm w-full font-mono', autocomplete: 'off' });
    const suggest = h('ul', { class: 'menu menu-sm flex-nowrap absolute top-full left-0 right-0 z-50 mt-1 max-h-80 overflow-auto bg-base-200 rounded-box border border-base-300 shadow-xl hidden' });
    const refInput = h('input', { value: ref, class: 'input input-sm w-36', title: 'Start from this branch / revision' });
    pathInput.addEventListener('focus', ensureFiles);
    pathInput.addEventListener('input', showSuggestions);
    pathInput.addEventListener('keydown', (e) => {
      const items = [...suggest.querySelectorAll('.suggest-item')];
      const active = suggest.querySelector('.menu-active');
      let i = items.indexOf(active);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        i = e.key === 'ArrowDown' ? Math.min(i + 1, items.length - 1) : Math.max(i - 1, 0);
        items.forEach((x, k) => x.classList.toggle('menu-active', k === i));
        items[i]?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (active) pathInput.value = active.textContent;
        suggest.classList.add('hidden');
        loadHistory();
      } else if (e.key === 'Escape') suggest.classList.add('hidden');
    });
    pathInput.addEventListener('blur', () => setTimeout(() => suggest.classList.add('hidden'), 150));
    refInput.addEventListener('change', loadHistory);

    async function ensureFiles() {
      if (allFiles) return;
      try {
        allFiles = (await api('listFiles', { rev: 'HEAD' })).files;
      } catch {
        allFiles = [];
      }
    }

    function showSuggestions() {
      const q = pathInput.value.trim().toLowerCase();
      clear(suggest);
      if (!q || !allFiles) return suggest.classList.add('hidden');
      const matches = allFiles.filter((f) => f.toLowerCase().includes(q)).sort((a, b) => a.length - b.length).slice(0, 30);
      if (!matches.length) return suggest.classList.add('hidden');
      for (const m of matches) {
        suggest.append(h('li', null, h('a', { class: 'suggest-item font-mono text-xs', onmousedown: (e) => { e.preventDefault(); pathInput.value = m; suggest.classList.add('hidden'); loadHistory(); } }, m)));
      }
      suggest.classList.remove('hidden');
    }

    const toolbar = h('div', { class: 'pane-toolbar' },
      h('b', null, 'File'),
      h('div', { class: 'relative flex-1' }, pathInput, suggest),
      h('span', { class: 'text-xs opacity-60' }, 'at'),
      refInput,
      toggle('Follow renames', opt.renames, (v) => { opt.renames = v; loadHistory(); }),
      h('button', { class: 'btn btn-sm btn-primary', onclick: loadHistory }, 'Load'));

    // ----- revision list ---------------------------------------------------
    const revList = h('div', { class: 'pane-scroll' });

    // ----- player ------------------------------------------------------------
    const slider = h('input', { type: 'range', min: 0, max: 0, value: 0, class: 'range range-xs range-primary w-full', oninput: (e) => go(+e.target.value) });
    const position = h('span', { class: 'badge badge-ghost font-mono whitespace-nowrap' });
    const playBtn = h('button', { class: 'btn btn-primary btn-sm w-24', title: 'Play / pause (Space)', onclick: () => (playing ? pause() : play()) }, '▶ Play');
    const speedSel = h('select', { class: 'select select-sm w-28', title: 'Delay between revisions', onchange: (e) => { opt.speed = +e.target.value; setPref('playSpeed', opt.speed); } },
      [[400, 'Very fast'], [800, 'Fast'], [1500, 'Normal'], [3000, 'Slow'], [6000, 'Very slow']].map(([v, l]) => h('option', { value: v, selected: opt.speed === v }, l)));
    const timeline = h('div', { class: 'ptimeline' });
    const ctlBtn = (label, title, onclick) => h('button', { class: 'btn btn-ghost btn-sm btn-square text-base', title, onclick }, label);
    const controls = h('div', { class: 'flex items-center gap-1 px-3 py-2 border-b border-base-300 bg-base-200' },
      h('div', { class: 'join' },
        ctlBtn('⏮', 'First revision (Home)', () => go(0)),
        ctlBtn('◀', 'Previous revision (←)', () => go(idx - 1))),
      playBtn,
      h('div', { class: 'join' },
        ctlBtn('▶', 'Next revision (→)', () => go(idx + 1)),
        ctlBtn('⏭', 'Latest revision (End)', () => go(revs.length - 1))),
      h('div', { class: 'flex flex-1 flex-col px-2' }, slider, timeline),
      position,
      speedSel);
    const options = h('div', { class: 'flex flex-wrap items-center gap-3 px-3 py-1.5 border-b border-base-300' },
      segmented([[false, 'Whole file'], [true, 'Changes only']], opt.fold, (v) => { opt.fold = v; setPref('playFold', v); show(); }),
      toggle('Scroll to changes', opt.follow, (v) => { opt.follow = v; setPref('playFollow', v); }),
      toggle('Ignore whitespace', opt.ignoreWs, (v) => { opt.ignoreWs = v; setPref('playIgnoreWs', v); cache.clear(); show(); }),
      h('div', { class: 'flex-1' }),
      h('span', { class: 'text-xs opacity-60' }, h('kbd', { class: 'kbd kbd-xs' }, '←'), ' ', h('kbd', { class: 'kbd kbd-xs' }, '→'), ' step · ', h('kbd', { class: 'kbd kbd-xs' }, 'Space'), ' play/pause'));
    const info = h('div', { class: 'flex items-center gap-3 px-3 py-2 min-h-12 border-b border-base-300 bg-base-200' });
    const content = h('div', { class: 'pane-scroll' }, empty('Choose a file to play its history', 'Tip: right-click any file elsewhere in gitstuff and pick “File history”.'));
    const player = h('div', { class: 'pane' }, controls, options, info, content);

    el.append(h('div', { class: 'pane' }, toolbar, splitPane(h('div', { class: 'pane' }, revList), player, { key: 'filehistory', initial: 320 })));

    // ----- data --------------------------------------------------------------
    async function loadHistory() {
      pause();
      filePath = pathInput.value.trim();
      ref = refInput.value.trim() || 'HEAD';
      if (!filePath) return;
      history.replaceState(null, '', `#/filehistory?path=${encodeURIComponent(filePath)}${ref !== 'HEAD' ? `&ref=${encodeURIComponent(ref)}` : ''}`);
      cache.clear();
      revList.replaceChildren(spinner());
      content.replaceChildren(spinner());
      try {
        const r = await api('fileHistory', { path: filePath, ref, follow: opt.renames });
        revs = r.commits.slice().reverse();
        if (!revs.length) {
          revList.replaceChildren(empty('No history found for this path'));
          content.replaceChildren(empty('No history', 'Check the path (it is case-sensitive) and the revision.'));
          clear(info);
          return;
        }
        slider.max = String(revs.length - 1);
        renderRevList();
        renderTimeline();
        go(params.at != null ? Math.min(+params.at, revs.length - 1) : revs.length - 1);
      } catch (err) {
        revList.replaceChildren(errorBox(err.message));
        content.replaceChildren(empty('Failed to load history'));
      }
    }

    function renderRevList() {
      clear(revList);
      for (let i = revs.length - 1; i >= 0; i--) {
        const c = revs[i];
        revList.append(h('div', {
          class: 'lrow rev-row items-start',
          dataset: { i },
          onclick: () => { pause(); go(i); },
          oncontextmenu: (e) => contextMenu(e, [
            { label: 'Show commit in history', onClick: () => navigate('history', { sha: c.sha, ref }) },
            { label: 'View file at this revision', onClick: () => navigate('files', { rev: c.sha, path: c.path }) },
            { label: 'Blame at this revision', onClick: () => navigate('files', { rev: c.sha, path: c.path, blame: '1' }) },
            { label: 'Copy SHA', onClick: () => copyText(c.sha) },
          ]),
        },
        h('span', { class: `st st-${c.fileStatus || 'M'} mt-0.5`, title: statusLabel(c.fileStatus || 'M') }, c.fileStatus || 'M'),
        h('div', { class: 'flex-1 min-w-0' },
          h('div', { class: 'truncate' }, c.subject),
          h('div', { class: 'text-xs opacity-60 truncate' }, h('code', null, c.short), ' · ', c.author, ' · ', relTime(c.date))),
        h('span', { class: 'text-xs opacity-50' }, `#${i + 1}`)));
      }
    }

    function renderTimeline() {
      clear(timeline);
      if (revs.length < 2) return;
      const t0 = new Date(revs[0].date).getTime();
      const t1 = new Date(revs[revs.length - 1].date).getTime();
      revs.forEach((c, i) => {
        const pos = revs.length > 1 ? (i / (revs.length - 1)) * 100 : 0;
        timeline.append(h('i', { class: `tick tick-${c.fileStatus || 'M'}`, style: { left: `${pos}%` }, title: `${c.short} ${c.subject}`, onclick: () => go(i) }));
      });
      timeline.title = `${fmtDate(revs[0].date)} → ${fmtDate(revs[revs.length - 1].date)} (${Math.round((t1 - t0) / 86400000)} days)`;
    }

    async function fetchRev(i) {
      if (cache.has(i)) return cache.get(i);
      const c = revs[i];
      const prev = revs[i - 1];
      const p = api('fileRevision', {
        sha: c.sha,
        path: c.path || filePath,
        status: c.fileStatus,
        prevSha: prev?.sha,
        prevPath: prev ? prev.path || filePath : undefined,
        ignoreWs: opt.ignoreWs,
      }).catch((err) => ({ error: err.message }));
      cache.set(i, p);
      return p;
    }

    function go(i) {
      if (!revs.length) return;
      i = Math.max(0, Math.min(revs.length - 1, i));
      idx = i;
      slider.value = String(i);
      position.textContent = `${i + 1} / ${revs.length}`;
      revList.querySelectorAll('.rev-row').forEach((r) => r.classList.toggle('active', +r.dataset.i === i));
      revList.querySelector('.rev-row.active')?.scrollIntoView({ block: 'nearest' });
      timeline.querySelectorAll('.tick').forEach((t, k) => t.classList.toggle('on', k === i));
      return show();
    }

    async function show() {
      const i = idx;
      if (i < 0) return;
      const c = revs[i];
      renderInfo(c, null);
      const r = await fetchRev(i);
      if (i !== idx) return;
      // Prefetch upcoming revisions for smooth playback.
      for (let k = 1; k <= 3; k++) if (revs[i + k]) fetchRev(i + k);
      if (revs[i - 1]) fetchRev(i - 1);

      const scroll = content.scrollTop;
      if (r.error) {
        content.replaceChildren(errorBox(r.error));
        return;
      }
      if (r.binary || r.tooLarge || r.missing) {
        content.replaceChildren(empty(r.binary ? `Binary file (${r.size} bytes)` : r.tooLarge ? 'File too large to display' : 'File not present at this revision'));
        renderInfo(c, null);
        return;
      }
      let files;
      if (r.mode === 'diff') files = parseDiff(r.diff);
      else if (r.mode === 'added') files = contentAsDiff(r.content, '+');
      else if (r.mode === 'deleted') files = contentAsDiff(r.content, '-');
      else files = contentAsDiff(r.content, ' ');
      const stats = diffStats(files);
      renderInfo(c, stats, r.mode);
      const ctl = renderDiff(content, files, {
        singleColumn: true,
        hideHunkHeaders: true,
        fold: opt.fold ? 4 : null,
        emptyText: 'No textual changes in this revision',
      });
      if (opt.follow && (stats.add || stats.del) && r.mode === 'diff') ctl.scrollToFirstChange();
      else if (!opt.follow) content.scrollTop = scroll;
      else content.scrollTop = 0;
    }

    function renderInfo(c, stats, mode) {
      clear(info);
      info.append(
        avatar(c.author, c.email),
        h('div', { class: 'flex-1 min-w-0' },
          h('div', { class: 'truncate' }, h('b', null, c.subject)),
          h('div', { class: 'text-xs opacity-70' },
            c.author, ' · ', fmtDate(c.date), ` (${relTime(c.date)}) · `,
            h('code', { class: 'sha cursor-pointer hover:underline', title: 'Open in history', onclick: () => navigate('history', { sha: c.sha, ref }) }, c.short),
            c.oldPath && c.oldPath !== c.path ? h('span', { class: 'text-warning' }, `  renamed from ${c.oldPath}`) : null,
            c.path && c.path !== filePath && !c.oldPath ? h('span', { class: 'opacity-60' }, `  (as ${c.path})`) : null)),
        stats ? h('div', { class: 'flex items-center gap-2 text-xs whitespace-nowrap' },
          mode === 'added' ? badge('created', 'branch') : null,
          mode === 'deleted' ? badge('deleted', 'danger') : null,
          h('span', { class: 'text-success font-semibold' }, `+${stats.add}`), h('span', { class: 'text-error font-semibold' }, `−${stats.del}`)) : null,
      );
    }

    // ----- playback -------------------------------------------------------------
    function play() {
      if (!revs.length) return;
      if (idx >= revs.length - 1) go(0);
      playing = true;
      playBtn.textContent = '⏸ Pause';
      tick();
    }
    function tick() {
      clearTimeout(timer);
      if (!playing) return;
      timer = setTimeout(async () => {
        if (!playing) return;
        if (idx >= revs.length - 1) return pause();
        await go(idx + 1);
        tick();
      }, opt.speed);
    }
    function pause() {
      playing = false;
      clearTimeout(timer);
      playBtn.textContent = '▶ Play';
    }

    const onKey = (e) => {
      if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && document.activeElement !== slider) return;
      if (document.querySelector('.modal')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); pause(); go(idx - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); pause(); go(idx + 1); }
      else if (e.key === ' ') { e.preventDefault(); playing ? pause() : play(); }
      else if (e.key === 'Home') { e.preventDefault(); pause(); go(0); }
      else if (e.key === 'End') { e.preventDefault(); pause(); go(revs.length - 1); }
    };
    document.addEventListener('keydown', onKey);

    if (filePath) loadHistory();
    else ensureFiles().then(() => pathInput.focus());

    return {
      destroy() {
        pause();
        document.removeEventListener('keydown', onKey);
      },
    };
  },
};
