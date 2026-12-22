// Promise-based dialogs, toasts and context menus. Host components (Dialogs, Toasts, ContextMenu)
// render whatever is in `ui`; these functions can be called from anywhere.

export const ui = $state({ toasts: [], dialogs: [], menu: null });
let seq = 0;

// ----- toasts ----------------------------------------------------------------

export function toast(message, type = 'info', opts = {}) {
  const id = ++seq;
  ui.toasts.push({ id, message: String(message), type, details: opts.details, action: opts.action });
  const ttl = opts.ttl ?? (type === 'error' ? 10000 : 3500);
  if (ttl) setTimeout(() => dismissToast(id), ttl);
  return { remove: () => dismissToast(id) };
}

export function dismissToast(id) {
  const i = ui.toasts.findIndex((t) => t.id === id);
  if (i !== -1) ui.toasts.splice(i, 1);
}

// ----- dialogs ---------------------------------------------------------------

/**
 * Open a modal. Resolves with the value it was closed with (undefined when dismissed).
 * opts: {
 *   title, intro, message, list: string[], details, output,
 *   fields: [{ name, label, type, value, options, placeholder, hint, list, rows }],
 *   checkboxes: [{ name, label, checked }],
 *   validate(values) -> error string,
 *   actions: [{ label, value, primary, danger, submit, onClick }],   // submit -> resolves with field/checkbox values
 *   component, props,                                                // custom body; receives a `close` prop
 *   wide,
 * }
 */
export function modal(opts) {
  return new Promise((resolve) => {
    const id = ++seq;
    const close = (value) => {
      const i = ui.dialogs.findIndex((d) => d.id === id);
      if (i === -1) return;
      ui.dialogs.splice(i, 1);
      resolve(value);
    };
    ui.dialogs.push({ ...opts, id, close });
  });
}

export async function confirmDialog(title, message, { danger = false, confirmLabel = 'OK', checkboxes = [], list, details } = {}) {
  const r = await modal({
    title,
    message,
    list,
    details,
    checkboxes,
    actions: [
      { label: 'Cancel', value: null },
      { label: confirmLabel, primary: !danger, danger, submit: true },
    ],
  });
  if (!r) return checkboxes.length ? null : false;
  return checkboxes.length ? r : true;
}

/** Returns an object of field values, or null when cancelled. */
export async function formDialog(title, fields, { confirmLabel = 'OK', danger = false, wide = false, intro, validate, below } = {}) {
  const r = await modal({
    title,
    intro,
    below,
    fields,
    wide,
    validate,
    actions: [
      { label: 'Cancel', value: null },
      { label: confirmLabel, primary: !danger, danger, submit: true },
    ],
  });
  return r ?? null;
}

export function outputDialog(title, text) {
  return modal({ title, wide: true, output: text || '(no output)', actions: [{ label: 'Close', primary: true }] });
}

// ----- context menu ----------------------------------------------------------

/** items: [{ label, onClick, danger, disabled, hint } | { header } | '-' | null] */
export function contextMenu(event, items) {
  event.preventDefault?.();
  event.stopPropagation?.();
  let x = event.clientX;
  let y = event.clientY;
  const t = event.currentTarget;
  if (event.type === 'click' && t?.getBoundingClientRect) {
    const r = t.getBoundingClientRect();
    x = r.left;
    y = r.bottom + 2;
  }
  ui.menu = { x, y, items: items.filter(Boolean) };
}

export function closeMenu() {
  ui.menu = null;
}

export function copyText(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast(`Copied ${text.length > 40 ? 'to clipboard' : text}`),
    () => toast('Copy failed', 'error'),
  );
}
