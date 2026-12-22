import { api } from '../api.js';
import { emit } from '../state.js';
import { h, linkify } from '../ui.js';

const QUICK = [
  'status', 'log --oneline --graph --decorate -n 30', 'branch -vv', 'remote -v', 'stash list',
  'diff --stat', 'shortlog -sn', 'describe --tags --always', 'count-objects -vH', 'submodule status',
  'bisect start', 'config --list --show-origin',
];

export default {
  id: 'console',
  mount(el, params) {
    const hist = JSON.parse(localStorage.getItem('consoleHistory') || '[]');
    let hIdx = hist.length;
    const out = h('div', { class: 'pane-scroll bg-neutral text-neutral-content font-mono py-3 px-4 text-xs' },
      h('div', { class: 'opacity-60 font-sans' }, 'Run any git command in this repository. The leading "git" is optional. Interactive editors are disabled (GIT_EDITOR=true) and credential prompts are not available — use a credential helper or SSH agent.'));
    const input = h('input', { class: 'grow font-mono', placeholder: 'git …', value: params.cmd || '', autofocus: true, spellcheck: false });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') run(input.value);
      else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (hIdx > 0) input.value = hist[--hIdx];
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (hIdx < hist.length - 1) input.value = hist[++hIdx];
        else { hIdx = hist.length; input.value = ''; }
      } else if (e.key === 'l' && e.ctrlKey) {
        e.preventDefault();
        out.replaceChildren();
      }
    });

    async function run(cmd) {
      cmd = cmd.trim();
      if (!cmd) return;
      if (hist[hist.length - 1] !== cmd) hist.push(cmd);
      while (hist.length > 200) hist.shift();
      localStorage.setItem('consoleHistory', JSON.stringify(hist));
      hIdx = hist.length;
      input.value = '';
      const block = h('div', { class: 'mb-4' }, h('div', { class: 'font-bold text-primary mb-1' }, '$ git ', cmd.replace(/^git\s+/, '')));
      const pending = h('div', { class: 'flex items-center gap-2 opacity-60' }, h('span', { class: 'loading loading-dots loading-xs' }), 'running');
      block.append(pending);
      out.append(block);
      out.scrollTop = out.scrollHeight;
      try {
        const r = await api('run', { command: cmd });
        pending.remove();
        if (r.stdout) block.append(h('pre', { class: 'whitespace-pre-wrap break-words', html: linkify(r.stdout) }));
        if (r.stderr) block.append(h('pre', { class: `whitespace-pre-wrap break-words ${r.code ? 'text-error' : 'opacity-60'}`, html: linkify(r.stderr) }));
        block.append(h('div', { class: `text-[11px] mt-1 ${r.code ? 'text-error' : 'opacity-50'}` }, `exit ${r.code}`));
      } catch (err) {
        pending.remove();
        block.append(h('pre', { class: 'whitespace-pre-wrap text-error' }, err.message));
      }
      out.scrollTop = out.scrollHeight;
      emit('changed');
    }

    el.append(h('div', { class: 'pane' },
      h('div', { class: 'pane-toolbar flex-wrap' }, h('b', null, 'Console'), QUICK.map((q) => h('button', { class: 'btn btn-xs btn-ghost font-mono font-normal', onclick: () => run(q) }, q))),
      out,
      h('div', { class: 'flex gap-2 px-3 py-2 border-t border-base-300 bg-base-200' },
        h('label', { class: 'input input-sm flex-1' }, h('span', { class: 'font-mono font-bold text-primary' }, 'git ›'), input),
        h('button', { class: 'btn btn-sm btn-primary', onclick: () => run(input.value) }, 'Run'))));
    setTimeout(() => input.focus(), 0);
  },
};
