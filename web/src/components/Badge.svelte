<script>
  /** kind: head | branch | remote | tag | danger | info | neutral */
  let { kind = 'neutral', class: cls = '', title = undefined, children } = $props();
  const KINDS = {
    head: 'badge-primary',
    branch: 'badge-success badge-soft',
    remote: 'badge-secondary badge-soft',
    tag: 'badge-warning badge-soft',
    danger: 'badge-error badge-soft',
    info: 'badge-info badge-soft',
    neutral: 'badge-ghost',
  };
</script>

<span class="badge badge-sm {KINDS[kind] ?? KINDS.neutral} max-w-56 truncate {cls}" {title}>{@render children?.()}</span>
