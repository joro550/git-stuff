<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu } from '../lib/ui.svelte.js';
  import { relTime, fmtDate } from '../lib/format.js';
  import { refNames, commitMenuItems } from '../lib/actions.js';
  import SplitPane from '../components/SplitPane.svelte';
  import CommitPanel from '../components/CommitPanel.svelte';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';

  let { params } = $props();
  const KIND_BADGE = { commit: 'branch', checkout: 'info', reset: 'danger', rebase: 'tag', merge: 'remote', pull: 'remote' };
  let ref = $state(params.ref || 'HEAD');
  let entries = $state.raw(null);
  let error = $state(null);
  let selected = $state(null);

  async function load() {
    try {
      entries = (await api('reflog', { ref: ref.trim() || 'HEAD', limit: 500 })).entries;
      error = null;
    } catch (err) {
      error = err.message;
    }
  }
  onMount(load);
  useRefresh(load);

  const kindOf = (e) => e.action.split(':')[0];
</script>

<SplitPane key="reflog" initial={520}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar">
        <b>Reflog</b>
        <input class="input input-xs w-52" list="reflog-refs" bind:value={ref} onchange={load} />
        <datalist id="reflog-refs"><option value="HEAD"></option>{#each refNames({ tags: false, remotes: false }) as n (n)}<option value={n}></option>{/each}</datalist>
      </div>
      <div class="pane-scroll">
        {#if error}
          <ErrorBox message={error} />
        {:else if !entries}
          <Spinner />
        {:else}
          {#each entries as e (e.selector)}
            {@const kind = kindOf(e)}
            <div class="lrow {selected === e.selector ? 'active' : ''}" role="button" tabindex="-1"
              onclick={() => (selected = e.selector)}
              oncontextmenu={(ev) => contextMenu(ev, commitMenuItems({ sha: e.sha, subject: e.subject, parents: [] }, navigate))}>
              <code class="sha">{e.short}</code>
              <Badge kind={KIND_BADGE[kind.replace(/\s.*/, '')] || 'neutral'}>{kind}</Badge>
              <div class="flex-1 min-w-0">
                <div class="truncate">{e.action.slice(kind.length + 1).trim() || e.subject}</div>
                <div class="text-xs opacity-60 truncate">{e.subject}</div>
              </div>
              <span class="text-xs opacity-60 whitespace-nowrap" title={fmtDate(e.date)}>{e.selector} · {relTime(e.date)}</span>
            </div>
          {:else}
            <Empty text="No reflog entries" />
          {/each}
        {/if}
      </div>
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane-scroll">
      {#if selected && entries?.find((e) => e.selector === selected)}
        <CommitPanel sha={entries.find((e) => e.selector === selected).sha} />
      {:else}
        <Empty text="Select an entry" sub="The reflog records every position HEAD (or a branch) has been at — use it to recover from bad resets, rebases or deleted branches." />
      {/if}
    </div>
  {/snippet}
</SplitPane>
