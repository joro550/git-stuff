import { api, act } from '../api.js';
import { h, clear, spinner, empty, avatar, fmtDate, relTime, errorBox } from '../ui.js';

const card = (title, ...children) => h('div', { class: 'card card-border bg-base-200' }, h('div', { class: 'card-body p-4 gap-3' }, h('h3', { class: 'card-title text-sm' }, title), ...children));

export default {
  id: 'insights',
  mount(el, _params, { navigate }) {
    const body = h('div', { class: 'pane-scroll p-4' }, spinner('Crunching history…'));
    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' }, h('b', null, 'Insights'), h('span', { class: 'text-xs opacity-60' }, 'for the current branch'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: () => act('gc', {}, { success: 'Garbage collection finished', label: 'Running git gc' }).then(load) }, 'Run git gc')),
      body));

    async function load() {
      body.replaceChildren(spinner('Crunching history…'));
      try {
        const r = await api('insights');
        clear(body);
        if (r.empty) return body.append(empty('No commits yet'));
        const o = r.objects;
        const wrap = h('div', { class: 'flex flex-col gap-4' });
        body.append(wrap);

        wrap.append(h('div', { class: 'stats stats-vertical lg:stats-horizontal w-full bg-base-200 border border-base-300' },
          stat('Commits', r.commitCount.toLocaleString()),
          stat('Contributors', r.contributors.length),
          stat('First commit', r.firstCommit ? relTime(r.firstCommit) : '—', r.firstCommit ? fmtDate(r.firstCommit) : ''),
          stat('Repository size', o['size-pack'] || '?', `${o['in-pack'] || 0} packed objects, ${o.count || 0} loose (${o.size || '0'})`)));

        // Commits per month (last 36 months present in data)
        const months = Object.keys(r.byMonth).sort().slice(-36);
        const maxM = Math.max(1, ...months.map((m) => r.byMonth[m]));
        wrap.append(card('Commits per month',
          h('div', { class: 'flex items-end gap-[3px] h-40 pb-5' }, months.map((m) => h('div', { class: 'bar-col tooltip', 'data-tip': `${m}: ${r.byMonth[m]} commits` },
            h('div', { class: 'bar', style: { height: `${(r.byMonth[m] / maxM) * 100}%` } }),
            h('div', { class: 'absolute -bottom-5 text-[10px] opacity-50 whitespace-nowrap' }, m.endsWith('-01') || months.length < 13 ? m.slice(2) : ''))))));

        // Heatmap
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const maxH = Math.max(1, ...r.heat.flat());
        wrap.append(card('When commits happen (author local time)',
          h('div', { class: 'flex flex-col gap-0.5 overflow-x-auto' },
            h('div', { class: 'flex gap-0.5 items-center' }, h('span', { class: 'w-9 flex-none' }), Array.from({ length: 24 }, (_, i) => h('span', { class: 'w-[18px] flex-none text-center text-[10px] opacity-50' }, i % 3 === 0 ? i : ''))),
            r.heat.map((row, d) => h('div', { class: 'flex gap-0.5 items-center' }, h('span', { class: 'w-9 flex-none text-[11px] opacity-50' }, days[d]),
              row.map((n, hr) => h('span', { class: 'hm-cell', title: `${days[d]} ${hr}:00 — ${n} commits`, style: { opacity: n ? 0.15 + (n / maxH) * 0.85 : 0.05 } })))))));

        const maxC = Math.max(1, ...r.contributors.map((c) => c.commits));
        const maxS = Math.max(1, ...r.hotspots.map((x) => x.changes));
        wrap.append(h('div', { class: 'grid grid-cols-1 xl:grid-cols-2 gap-4' },
          card('Top contributors',
            h('ul', { class: 'list' }, r.contributors.slice(0, 25).map((c) => h('li', { class: 'flex items-center gap-3 py-1.5 cursor-pointer hover:bg-base-content/5 rounded-box px-1', onclick: () => navigate('history', { author: c.email || c.name, ref: 'HEAD' }) },
              avatar(c.name, c.email),
              h('div', { class: 'flex-1 min-w-0' }, h('div', { class: 'truncate' }, c.name, ' ', h('span', { class: 'text-xs opacity-50' }, c.email)),
                h('progress', { class: 'progress progress-primary h-1 w-full', value: c.commits, max: maxC })),
              h('b', null, c.commits))))),
          card(h('span', null, 'Hotspots ', h('span', { class: 'text-xs font-normal opacity-60' }, '(most changed files, last 3000 commits)')),
            h('ul', { class: 'list' }, r.hotspots.map((s) => h('li', { class: 'flex items-center gap-3 py-1.5 cursor-pointer hover:bg-base-content/5 rounded-box px-1', title: 'Play file history', onclick: () => navigate('filehistory', { path: s.path }) },
              h('div', { class: 'flex-1 min-w-0' }, h('div', { class: 'truncate font-mono text-xs' }, s.path), h('progress', { class: 'progress progress-warning h-1 w-full', value: s.changes, max: maxS })),
              h('b', null, s.changes)))))));
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }

    function stat(label, value, title) {
      return h('div', { class: 'stat', title }, h('div', { class: 'stat-title' }, label), h('div', { class: 'stat-value text-2xl' }, value), title ? h('div', { class: 'stat-desc truncate' }, title) : null);
    }

    load();
  },
};
