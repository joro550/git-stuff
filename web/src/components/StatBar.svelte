<script>
  let { add = 0, del = 0 } = $props();
  const blocks = $derived.by(() => {
    const total = add + del;
    const a = total ? Math.round((add / total) * 5) : 0;
    const d = total ? 5 - a : 0;
    return Array.from({ length: 5 }, (_, i) => (i < a ? 'a' : i < a + d ? 'd' : ''));
  });
</script>

<span class="statbar">{#each blocks as cls, i (i)}<i class={cls}></i>{/each}</span>
