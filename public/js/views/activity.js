import { api } from '../api.js';
import { h, clear, spinner, empty, relTime, copyText, badge, errorBox } from '../ui.js';

const quote = (a) => (/[\s"'$`\\]/.test(a) || a === '' ? `"${a.replace(/(["\\$`])/g, '\\$1')}"` : a);

export default {
  id: 'activity',
  mount(el) {
    const body = h('div', { class: 'pane-scroll' }, spinner());
    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar' },
        h('b', null, 'Activity'),
        h('span', { class: 'text-xs opacity-60' }, 'Git commands executed by gitstuff that changed something (or failed).'),
        h('div', { class: 'flex-1' }),
        h('button', { class: 'btn btn-xs', onclick: async () => { await api('clearActivity'); load(); } }, 'Clear')),
      body));

    async function load() {
      try {
        const { entries } = await api('activity');
        clear(body);
        if (!entries.length) return body.append(empty('Nothing yet'));
        for (const e of entries) {
          const cmd = 'git ' + e.args.map(quote).join(' ');
          const details = h('div', { class: 'hidden px-3 pb-2 flex flex-col gap-1' },
            e.stdout ? h('pre', { class: 'bg-base-200 rounded-box p-2 whitespace-pre-wrap max-h-60 overflow-auto' }, e.stdout) : null,
            e.stderr ? h('pre', { class: `bg-base-200 rounded-box p-2 whitespace-pre-wrap max-h-60 overflow-auto ${e.code ? 'text-error' : ''}` }, e.stderr) : null);
          body.append(h('div', { class: 'border-b border-base-300' },
            h('div', { class: 'lrow border-0', onclick: () => details.classList.toggle('hidden') },
              e.code ? badge(`exit ${e.code}`, 'danger') : badge('ok', 'branch'),
              h('code', { class: `flex-1 min-w-0 truncate ${e.code ? 'text-error' : ''}`, title: cmd }, cmd),
              h('span', { class: 'text-xs opacity-60 whitespace-nowrap' }, `${e.ms} ms · ${relTime(e.time)}`),
              h('button', { class: 'btn btn-ghost btn-xs', title: 'Copy command', onclick: (ev) => { ev.stopPropagation(); copyText(cmd); } }, '⧉')),
            details));
        }
      } catch (err) {
        body.replaceChildren(errorBox(err.message));
      }
    }
    load();
    return { refresh: load };
  },
};
