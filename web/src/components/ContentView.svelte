<script>
  import { renderContent } from '../lib/diff.js';
  let { text, highlight = null } = $props();
  let el = $state();
  $effect(() => {
    if (el && text != null) renderContent(el, text, { highlight });
  });
</script>

<div bind:this={el}></div>
