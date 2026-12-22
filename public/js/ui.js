// Small DOM + dialog toolkit used by all views. Markup uses daisyUI components + Tailwind utilities.

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const clear = (el) => {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
};

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function debounce(fn, ms = 250) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function relTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 0) return d.toLocaleDateString();
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  if (s < 86400 * 365) return `${Math.floor(s / 86400 / 30)}mo ago`;
  return `${(s / 86400 / 365).toFixed(1)}y ago`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function shortPath(p, max = 60) {
  if (!p || p.length <= max) return p;
  return '…' + p.slice(p.length - max + 1);
}

export function splitPath(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

export function avatarColor(str) {
  let hash = 0;
  for (const c of str || '') hash = (hash * 31 + c.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 55% 45%)`;
}

export function avatar(name, email, size = 'w-7') {
  const initials = (name || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return h('div', { class: 'avatar avatar-placeholder flex-none', title: `${name} <${email || ''}>` },
    h('div', { class: `${size} rounded-full text-white`, style: { background: avatarColor(email || name) } },
      h('span', { class: 'text-[11px] font-bold' }, initials)));
}

export function copyText(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast(`Copied ${text.length > 40 ? 'to clipboard' : text}`),
    () => toast('Copy failed', 'error'),
  );
}

export function linkify(text) {
  return esc(text).replace(/(https?:\/\/[^\s<>"']+)/g, '<a class="link link-primary" href="$1" target="_blank" rel="noopener">$1</a>');
}

// ----- small daisyUI building blocks -----------------------------------------

const BADGE = {
  head: 'badge-primary',
  branch: 'badge-success badge-soft',
  remote: 'badge-secondary badge-soft',
  tag: 'badge-warning badge-soft',
  danger: 'badge-error badge-soft',
  info: 'badge-info badge-soft',
  neutral: 'badge-ghost',
};

/** daisyUI badge. kind: head | branch | remote | tag | danger | info | neutral */
export function badge(label, kind = 'neutral', attrs = {}) {
  return h('span', { ...attrs, class: `badge badge-sm ${BADGE[kind] || BADGE.neutral} max-w-56 truncate ${attrs.class || ''}` }, label);
}

/** Ghost icon button. */
export function iconBtn(label, title, onclick, extra = '') {
  return h('button', { class: `btn btn-ghost btn-xs ${extra}`, title, onclick }, label);
}

/** Segmented control (daisyUI join). options: [[value, label]] */
export function segmented(options, value, onChange) {
  const wrap = h('div', { class: 'join' });
  for (const [v, label] of options) {
    wrap.append(h('button', {
      class: `btn btn-xs join-item ${v === value ? 'btn-primary' : ''}`,
      onclick: (e) => {
        wrap.querySelectorAll('button').forEach((b) => b.classList.toggle('btn-primary', b === e.currentTarget));
        onChange(v);
      },
    }, label));
  }
  return wrap;
}

/** Checkbox with a label. */
export function checkbox(label, checked = false, attrs = {}) {
  const input = h('input', { type: 'checkbox', class: 'checkbox checkbox-sm checkbox-primary', checked, ...attrs });
  const el = h('label', { class: 'label cursor-pointer gap-2 text-sm text-base-content' }, input, label);
  el.input = input;
  return el;
}

// ----- toasts ----------------------------------------------------------------

const ALERT = { info: 'alert-info', success: 'alert-success', error: 'alert-error', warn: 'alert-warning' };

export function toast(message, type = 'info', opts = {}) {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts', class: 'toast toast-end toast-bottom z-[1100]' });
    document.body.append(host);
  }
  const el = h('div', { role: 'alert', class: `alert ${ALERT[type] || ALERT.info} alert-soft shadow-lg max-w-md items-start py-2.5` },
    h('div', { class: 'whitespace-pre-wrap break-words text-sm', html: linkify(message) }),
    h('div', { class: 'flex gap-1' },
      opts.details ? h('button', { class: 'btn btn-xs btn-ghost', onclick: () => outputDialog('Details', opts.details) }, 'Details') : null,
      h('button', { class: 'btn btn-xs btn-ghost btn-circle', onclick: () => el.remove(), title: 'Dismiss' }, '✕')),
  );
  host.append(el);
  const ttl = opts.ttl ?? (type === 'error' ? 10000 : 3500);
  if (ttl) setTimeout(() => el.remove(), ttl);
  return el;
}

// ----- modal dialogs ---------------------------------------------------------

/**
 * daisyUI modal. Resolves with the value passed to close().
 * opts: { title, body, actions: [{label, primary, danger, value, onClick(close)}], wide, onOpen(close), className }
 */
export function modal({ title, body, actions = [], wide = false, onOpen, className = '' }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const root = h('div', { class: `modal modal-open ${className}`, role: 'dialog' });
    const close = (value) => {
      root.remove();
      document.removeEventListener('keydown', onKey, true);
      prevFocus?.focus?.();
      resolve(value);
    };
    const footer = h('div', { class: 'modal-action mt-4' },
      actions.map((a) => h('button', {
        class: `btn btn-sm ${a.primary ? 'btn-primary' : ''} ${a.danger ? 'btn-error' : ''}`,
        dataset: a.primary || a.danger ? { primary: '1' } : {},
        onclick: async () => {
          if (a.onClick) {
            const r = await a.onClick(close);
            if (r === false) return;
            if (r !== undefined) return close(r);
          }
          close(a.value);
        },
      }, a.label)),
    );
    const box = h('div', { class: `modal-box ${wide ? 'max-w-4xl' : 'max-w-lg'} max-h-[85vh] flex flex-col p-0` },
      h('div', { class: 'flex items-center gap-2 px-5 pt-4 pb-2' },
        h('h3', { class: 'flex-1 truncate text-lg font-bold' }, title),
        h('button', { class: 'btn btn-sm btn-circle btn-ghost', onclick: () => close(undefined), title: 'Close' }, '✕')),
      h('div', { class: 'px-5 pb-2 overflow-auto' }, body),
      actions.length ? h('div', { class: 'px-5 pb-4' }, footer) : null,
    );
    root.append(box, h('div', { class: 'modal-backdrop', onclick: () => close(undefined) }));
    function onKey(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(undefined);
      } else if (e.key === 'Enter' && box.contains(e.target) && (e.ctrlKey || e.metaKey || (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox'))) {
        const primary = footer.querySelector('[data-primary]');
        if (primary) {
          e.preventDefault();
          primary.click();
        }
      }
    }
    document.addEventListener('keydown', onKey, true);
    document.body.append(root);
    onOpen?.(close);
    setTimeout(() => (box.querySelector('[autofocus]') || box.querySelector('input:not([type=checkbox]):not([type=radio]), textarea, select') || footer.querySelector('[data-primary]'))?.focus(), 0);
  });
}

export async function confirmDialog(title, message, { danger = false, confirmLabel = 'OK', checkboxes = [] } = {}) {
  const checks = checkboxes.map((c) => ({ ...c, el: checkbox(c.label, !!c.checked) }));
  const body = h('div', { class: 'flex flex-col gap-2' },
    typeof message === 'string' ? h('p', { class: 'whitespace-pre-wrap' }, message) : message,
    checks.map((c) => c.el),
  );
  const ok = await modal({
    title,
    body,
    actions: [
      { label: 'Cancel', value: false },
      { label: confirmLabel, value: true, primary: !danger, danger },
    ],
  });
  if (!ok) return checkboxes.length ? null : false;
  if (!checkboxes.length) return true;
  return Object.fromEntries(checks.map((c) => [c.name, c.el.input.checked]));
}

/**
 * fields: [{ name, label, type: text|textarea|checkbox|select|radio|number, value, options, placeholder, hint, list }]
 * Returns an object of values, or null when cancelled.
 */
export async function formDialog(title, fields, { confirmLabel = 'OK', danger = false, wide = false, intro, validate } = {}) {
  const inputs = {};
  const form = h('div', { class: 'flex flex-col gap-1' },
    intro ? h('p', { class: 'text-sm text-base-content/70 mb-1' }, intro) : null,
    fields.map((f, idx) => {
      let input;
      const hint = f.hint ? h('p', { class: 'label text-xs' }, f.hint) : null;
      if (f.type === 'checkbox') {
        const cb = checkbox(f.label, !!f.value);
        inputs[f.name] = cb.input;
        return h('div', { class: 'py-1' }, cb, hint);
      }
      if (f.type === 'radio') {
        const group = h('div', { class: 'flex flex-col gap-1.5' }, f.options.map((o) => h('label', { class: 'label cursor-pointer gap-2 text-sm text-base-content items-start whitespace-normal' },
          h('input', { type: 'radio', class: 'radio radio-sm radio-primary mt-0.5', name: `r-${f.name}`, value: o.value, checked: o.value === f.value }),
          h('span', null, o.label, o.hint ? h('span', { class: 'text-base-content/60' }, ' — ', o.hint) : null))));
        inputs[f.name] = { get value() { return group.querySelector('input:checked')?.value; } };
        return h('fieldset', { class: 'fieldset' }, h('legend', { class: 'fieldset-legend' }, f.label), group);
      }
      if (f.type === 'textarea') input = h('textarea', { class: 'textarea w-full', rows: f.rows || 5, placeholder: f.placeholder || '', value: f.value || '' });
      else if (f.type === 'select') {
        input = h('select', { class: 'select w-full' }, f.options.map((o) => {
          const opt = typeof o === 'string' ? { value: o, label: o } : o;
          return h('option', { value: opt.value, selected: opt.value === f.value }, opt.label);
        }));
      } else {
        input = h('input', { class: 'input w-full', type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', autofocus: idx === 0 || f.autofocus });
      }
      inputs[f.name] = input;
      let datalist = null;
      if (f.list) {
        const id = `dl-${Math.random().toString(36).slice(2)}`;
        input.setAttribute('list', id);
        datalist = h('datalist', { id }, f.list.map((v) => h('option', { value: v })));
      }
      return h('fieldset', { class: 'fieldset' }, h('legend', { class: 'fieldset-legend' }, f.label), input, datalist, hint);
    }),
  );
  const collect = () => Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.type === 'checkbox' ? el.checked : el.value]));
  return modal({
    title,
    body: form,
    wide,
    actions: [
      { label: 'Cancel', value: null },
      {
        label: confirmLabel,
        primary: !danger,
        danger,
        onClick: () => {
          const v = collect();
          const err = validate?.(v);
          if (err) {
            toast(err, 'error');
            return false;
          }
          return v;
        },
      },
    ],
  }).then((v) => v ?? null);
}

export function outputDialog(title, text) {
  return modal({
    title,
    wide: true,
    body: h('pre', { class: 'bg-base-200 rounded-box p-3 whitespace-pre-wrap break-words max-h-[60vh] overflow-auto', html: linkify(text || '(no output)') }),
    actions: [{ label: 'Close', primary: true }],
  });
}

// ----- context menu ----------------------------------------------------------

let openMenu = null;

export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

/** items: [{ label, onClick, danger, disabled, hint } | { header } | '-' ] */
export function contextMenu(event, items) {
  event.preventDefault();
  event.stopPropagation();
  closeMenu();
  const menu = h('ul', { class: 'ctx-menu menu menu-sm flex-nowrap bg-base-200 rounded-box border border-base-300 shadow-xl p-1' },
    items.filter(Boolean).map((it) => {
      if (it === '-') return h('li', { class: 'my-1 border-t border-base-300 pointer-events-none' });
      if (it.header) return h('li', { class: 'menu-title truncate max-w-md' }, it.header);
      return h('li', { class: it.disabled ? 'menu-disabled' : '' },
        h('button', {
          class: `flex justify-between gap-6 ${it.danger ? 'text-error' : ''}`,
          disabled: !!it.disabled,
          onclick: () => {
            closeMenu();
            it.onClick?.();
          },
        }, h('span', { class: 'whitespace-nowrap' }, it.label), it.hint ? h('span', { class: 'text-xs opacity-50 truncate' }, it.hint) : null));
    }),
  );
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  let x = event.clientX;
  let y = event.clientY;
  if (event.type === 'click' && event.currentTarget?.getBoundingClientRect) {
    const r = event.currentTarget.getBoundingClientRect();
    x = r.left;
    y = r.bottom + 2;
  }
  if (x + rect.width > innerWidth) x = innerWidth - rect.width - 8;
  if (y + rect.height > innerHeight) y = Math.max(8, innerHeight - rect.height - 8);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  openMenu = menu;
}

document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu();
});
window.addEventListener('blur', closeMenu);

// ----- misc widgets ----------------------------------------------------------

export function spinner(label = 'Loading…') {
  return h('div', { class: 'flex items-center gap-2 p-5 text-base-content/60' }, h('span', { class: 'loading loading-spinner loading-sm text-primary' }), label);
}

export function empty(text, sub) {
  return h('div', { class: 'empty-state' }, h('div', null, text), sub ? h('div', { class: 'text-xs text-base-content/50 max-w-md' }, sub) : null);
}

export function errorBox(message) {
  return h('div', { class: 'p-3' }, h('div', { role: 'alert', class: 'alert alert-error alert-soft whitespace-pre-wrap text-sm' }, message));
}

export function refBadges(refs = [], { head } = {}) {
  return refs.filter((r) => r.type !== 'stash').map((r) => {
    if (r.type === 'branch') return badge(r.name, r.head || r.name === head ? 'head' : 'branch', { title: `branch: ${r.name}` });
    if (r.type === 'remote') return badge(r.name, 'remote', { title: `remote: ${r.name}` });
    if (r.type === 'tag') return badge('🏷 ' + r.name, 'tag', { title: `tag: ${r.name}` });
    if (r.type === 'head') return badge('HEAD', 'head');
    return badge(r.name);
  });
}

/** Draggable splitter between two panes; persists size in localStorage. */
export function splitPane(left, right, { key, initial = 380, min = 200 } = {}) {
  const saved = key ? +localStorage.getItem(`split:${key}`) : 0;
  let size = saved || initial;
  const wrap = h('div', { class: 'split' });
  const a = h('div', { class: 'split-a' }, left);
  const handle = h('div', { class: 'split-handle' });
  const b = h('div', { class: 'split-b' }, right);
  const apply = () => (a.style.flexBasis = `${size}px`);
  apply();
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const start = e.clientX;
    const startSize = size;
    document.body.classList.add('dragging');
    const move = (ev) => {
      size = Math.min(Math.max(min, startSize + (ev.clientX - start)), wrap.clientWidth - min);
      apply();
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('dragging');
      if (key) localStorage.setItem(`split:${key}`, String(Math.round(size)));
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  wrap.append(a, handle, b);
  return wrap;
}

export function statusLabel(s) {
  return { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked', '!': 'Ignored' }[s] || s;
}

export function statusIcon(s) {
  return h('span', { class: `st st-${s === '?' ? 'U' : s}`, title: statusLabel(s) }, s === '?' ? 'U' : s);
}

/** daisyUI toggle switch with a label, for toolbars. */
export function toggle(label, checked, onChange, title) {
  const input = h('input', { type: 'checkbox', class: 'toggle toggle-xs toggle-primary', checked, onchange: () => onChange(input.checked) });
  return h('label', { class: 'label cursor-pointer gap-1.5 text-xs whitespace-nowrap text-base-content/80', title }, input, label);
}
