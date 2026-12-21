<script>
  let { label = '', checked = $bindable(false), title = undefined, onchange = undefined, children = undefined } = $props();
</script>

<label class="label cursor-pointer gap-2 text-sm text-base-content" {title}>
  <input type="checkbox" class="checkbox checkbox-sm checkbox-primary" bind:checked onchange={() => onchange?.(checked)} />
  {label}{@render children?.()}
</label>
