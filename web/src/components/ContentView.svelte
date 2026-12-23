<script>
  import { renderContent } from '../lib/diff.js';
  let { text, path = null, highlight = null, onSelect = null, counts = [], onCount = null, onHover = null, coverage = null } = $props();
  let el = $state();
  let hoverTimer;
  $effect(() => () => clearTimeout(hoverTimer));
  $effect(() => {
    if (!el || text == null) return;
    renderContent(el, text, { highlight, path });
    const rows = [...el.querySelectorAll('.content-table tr')];
    if (coverage) {
      for (const row of rows) {
        const line = Number(row.querySelector('td.ln')?.textContent);
        if (!Object.hasOwn(coverage, line)) continue;
        const cell = row.querySelector('td.ln');
        cell.classList.add(coverage[line] > 0 ? 'bg-success/30' : 'bg-error/30');
        cell.title = coverage[line] > 0 ? `Covered (${coverage[line]} hits)` : 'Uncovered';
      }
    }
    for (const item of counts) {
      const row = rows[item.line - 1];
      if (!row) continue;
      const lens = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 2;
      cell.className = 'px-2 text-primary font-sans text-xs';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'link';
      button.textContent = `${item.truncated ? 'At least ' : ''}${item.count} reference${item.count === 1 ? '' : 's'}${item.outside ? ` (${item.outside} outside repository)` : ''}`;
      button.addEventListener('click', () => onCount?.(item));
      cell.append(button);
      lens.append(cell);
      row.before(lens);
    }
  });

  function selectedText() {
    if (!onSelect) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return onSelect(null);
    const range = selection.getRangeAt(0);
    const cell = range.startContainer.parentElement?.closest('td.code');
    if (!cell || !el.contains(cell) || !cell.contains(range.endContainer)) return onSelect(null);
    const prefix = range.cloneRange();
    prefix.selectNodeContents(cell);
    prefix.setEnd(range.startContainer, range.startOffset);
    const line = Number(cell.previousElementSibling?.textContent);
    const value = range.toString();
    onSelect(value.trim() && Number.isInteger(line) ? { line, column: prefix.toString().length + 1, value } : null);
  }

  function hover(e) {
    clearTimeout(hoverTimer);
    const cell = e.target.closest('td.code');
    if (!onHover) return;
    if (!cell || !el.contains(cell)) { onHover(null); return; }
    const caret = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const legacy = !caret && document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = caret?.offsetNode || legacy?.startContainer;
    const offset = caret?.offset ?? legacy?.startOffset;
    if (!node || !cell.contains(node)) return;
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.setEnd(node, offset);
    const line = Number(cell.previousElementSibling?.textContent);
    const column = range.toString().length + 1;
    const x = e.clientX;
    const y = e.clientY;
    hoverTimer = setTimeout(() => onHover({ line, column, x, y }), 700);
  }

  function leave() {
    clearTimeout(hoverTimer);
    onHover?.(null);
  }
</script>

<div bind:this={el} role="presentation" onmouseup={selectedText} onkeyup={selectedText} onmousemove={hover} onmouseleave={leave}></div>
