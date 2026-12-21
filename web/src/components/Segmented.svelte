<script>
  /** options: [[value, label]] */
  let { options, value = $bindable(), onchange = undefined } = $props();
</script>

<div class="join">
  {#each options as [v, label] (String(v))}
    <button class="btn btn-xs join-item {v === value ? 'btn-primary' : ''}" onclick={() => { value = v; onchange?.(v); }}>{label}</button>
  {/each}
</div>
