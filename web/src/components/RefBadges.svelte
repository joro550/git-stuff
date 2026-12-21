<script>
  import Badge from './Badge.svelte';
  let { refs = [], head = null } = $props();
</script>

{#each refs.filter((r) => r.type !== 'stash') as r (r.type + r.name)}
  {#if r.type === 'branch'}
    <Badge kind={r.head || r.name === head ? 'head' : 'branch'} title="branch: {r.name}">{r.name}</Badge>
  {:else if r.type === 'remote'}
    <Badge kind="remote" title="remote: {r.name}">{r.name}</Badge>
  {:else if r.type === 'tag'}
    <Badge kind="tag" title="tag: {r.name}">🏷 {r.name}</Badge>
  {:else if r.type === 'head'}
    <Badge kind="head">HEAD</Badge>
  {:else}
    <Badge>{r.name}</Badge>
  {/if}
{/each}
