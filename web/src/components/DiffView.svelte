<script>
  // Wraps the imperative renderer in lib/diff.js (fast for very large diffs).
  import { untrack } from 'svelte';
  import { renderDiff } from '../lib/diff.js';

  /** diff: unified diff text or parsed files. ctl: renderer controller (selectionPatch, scrollToFirstChange...). */
  let { diff, opts = {}, ctl = $bindable(null) } = $props();
  let el = $state();

  $effect(() => {
    const d = diff;
    const o = opts;
    if (!el || d == null) return;
    untrack(() => {
      ctl = renderDiff(el, d, { ...o, onRender: (rendered) => { ctl = rendered; } });
    });
  });
</script>

<div bind:this={el}></div>
