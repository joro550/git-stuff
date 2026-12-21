<script>
  let { label = 'Loading…' } = $props();
</script>

<div class="flex items-center gap-2 p-5 text-base-content/60">
  <span class="loading loading-spinner loading-sm text-primary"></span>{label}
</div>
