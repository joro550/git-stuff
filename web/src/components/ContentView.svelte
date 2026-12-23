<script>
  import { renderContent } from '../lib/diff.js';
  let { text, path = null, highlight = null, onSelect = null } = $props();
  let el = $state();
  $effect(() => {
    if (el && text != null) renderContent(el, text, { highlight, path });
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
</script>

<div bind:this={el} role="presentation" onmouseup={selectedText} onkeyup={selectedText}></div>
