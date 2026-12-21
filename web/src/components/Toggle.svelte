<script>
  let { label, checked = $bindable(false), onchange = undefined, title = undefined } = $props();
</script>

<label class="label cursor-pointer gap-1.5 text-xs whitespace-nowrap text-base-content/80" {title}>
  <input type="checkbox" class="toggle toggle-xs toggle-primary" bind:checked onchange={() => onchange?.(checked)} />
  {label}
</label>
