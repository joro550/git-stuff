<script>
  let { text, sub = '' } = $props();
</script>

<div class="empty-state">
  <div>{text}</div>
  {#if sub}<div class="text-xs text-base-content/50 max-w-md">{sub}</div>{/if}
</div>
