<script>
  import { statusLabel } from '../lib/format.js';
  let { s, class: cls = '' } = $props();
  const letter = $derived(s === '?' ? 'U' : s);
</script>

<span class="st st-{letter} {cls}" title={statusLabel(s)}>{letter}</span>
