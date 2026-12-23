<script>
  // "Absorb": fold uncommitted changes into the earlier commits they belong to (this branch, or a
  // lower branch of the stack), then sync the branches above.
  import { onMount } from 'svelte';
  import { api, act } from '../lib/api.js';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';
  import { highlightLines } from '../lib/syntax.js';

  let { paths = null, close } = $props();
  let plan = $state.raw(null);
  let error = $state(null);
  let choice = $state({}); // hunk id -> commit sha ('' = leave uncommitted)
  let busy = $state(false);

  onMount(async () => {
    try {
      plan = await api('absorbPlan', paths ? { paths } : {});
      const c = {};
      for (const f of plan.files) for (const h of f.hunks) c[h.id] = h.target || '';
      choice = c;
    } catch (err) {
      error = err.message;
    }
  });

  const byBranch = $derived.by(() => {
    const groups = [];
    for (const c of plan?.commits || []) {
      let g = groups.find((x) => x.branch === c.branch);
      if (!g) groups.push((g = { branch: c.branch, commits: [] }));
      g.commits.push(c);
    }
    return groups;
  });
  const usable = $derived(plan?.files.filter((f) => !f.reason && f.hunks.length) || []);
  const skipped = $derived(plan?.files.filter((f) => f.reason) || []);
  const assigned = $derived(Object.values(choice).filter(Boolean).length);
  const total = $derived(usable.reduce((n, f) => n + f.hunks.length, 0));
  const lower = $derived.by(() => {
    const shas = new Set(Object.values(choice).filter(Boolean));
    return [...new Set((plan?.commits || []).filter((c) => shas.has(c.sha) && c.branch !== plan.branch).map((c) => c.branch))];
  });
  const commitLabel = (sha) => {
    const c = plan.commits.find((x) => x.sha === sha);
    return c ? `${c.short} ${c.subject}` : '';
  };

  async function apply() {
    const assignments = Object.fromEntries(Object.entries(choice).filter(([, v]) => v));
    busy = true;
    const r = await act('absorbApply', { fingerprint: plan.fingerprint, assignments }, { success: `Folded ${Object.keys(assignments).length} change(s) into earlier commits`, label: 'Folding changes in' });
    busy = false;
    if (r) close(r);
  }

  function setAll(sha) {
    const c = { ...choice };
    for (const f of usable) for (const h of f.hunks) c[h.id] = sha;
    choice = c;
  }
</script>

<div data-absorb class="flex flex-col gap-3 text-sm">
  {#if error}
    <ErrorBox message={error} />
  {:else if !plan}
    <Spinner label="Working out where each change belongs…" />
  {:else}
    <p class="text-base-content/70">
      Each change is matched to the commit that last touched those lines (using blame) on <b>{plan.branch}</b>{byBranch.length > 1 ? ' and the branches it is stacked on' : ''}.
      Using {plan.source === 'staged' ? 'your staged changes only' : 'all uncommitted changes'}. Changes you leave unassigned stay uncommitted.
    </p>
    <div class="flex items-center gap-2 text-xs">
      <span class="opacity-70">{assigned} of {total} change{total === 1 ? '' : 's'} assigned</span>
      <div class="flex-1"></div>
      <button class="btn btn-ghost btn-xs" onclick={() => setAll('')}>Clear all</button>
    </div>
    <div class="flex flex-col gap-3 max-h-[55vh] overflow-auto pr-1">
      {#each usable as f (f.path)}
        <div class="rounded-box border border-base-300">
          <div class="px-3 py-1.5 bg-base-200 font-mono text-xs font-semibold rounded-t-box">{f.path}</div>
          {#each f.hunks as h (h.id)}
            <div class="flex flex-col gap-1 px-3 py-2 border-t border-base-300" data-hunk={h.id}>
              <div class="flex items-center gap-2 flex-wrap">
                <code class="text-xs opacity-60">{h.header}</code>
                <div class="flex-1"></div>
                <select class="select select-xs w-80 max-w-full {choice[h.id] ? 'select-primary' : ''}" bind:value={choice[h.id]}>
                  <option value="">— leave uncommitted —</option>
                  {#each byBranch as g (g.branch)}
                    <optgroup label={g.branch}>
                      {#each g.commits as c (c.sha)}<option value={c.sha}>{c.short} {c.subject}</option>{/each}
                    </optgroup>
                  {/each}
                </select>
              </div>
              {#if !h.target && h.reason}<div class="text-xs text-warning">Not matched automatically: {h.reason}</div>{/if}
              {#if h.target && choice[h.id] === h.target}<div class="text-xs text-success">✓ Matched: {commitLabel(h.target)}</div>{/if}
              <pre class="text-xs bg-base-200 rounded p-1.5 overflow-auto max-h-40 leading-snug">{#each highlightLines(h.old.join('\n'), f.path) as l, i (i)}{#if h.old.length}<span class="text-error block">-{@html l}</span>{/if}{/each}{#each highlightLines(h.new.join('\n'), f.path) as l, i (i)}{#if h.new.length}<span class="text-success block">+{@html l}</span>{/if}{/each}{#if h.more}<span class="opacity-60 block">… {h.more} more line(s)</span>{/if}</pre>
            </div>
          {/each}
        </div>
      {:else}
        <div class="opacity-70">None of the changed files can be folded in automatically.</div>
      {/each}
      {#if skipped.length}
        <div class="text-xs opacity-70">
          <div class="font-semibold mb-0.5">Left as they are:</div>
          {#each skipped as f (f.path)}<div><span class="font-mono">{f.path}</span>: {f.reason}</div>{/each}
        </div>
      {/if}
      {#if plan.truncated}<div class="text-xs text-warning">Only the first files are shown; absorb in several rounds.</div>{/if}
    </div>
    {#if lower.length}
      <div role="alert" class="alert alert-info alert-soft py-2 text-xs">
        This rewrites {lower.join(', ')} (lower in the stack); everything above {lower.length === 1 ? 'it' : 'them'} is synced afterwards. Pushed branches will need a force push.
      </div>
    {/if}
    <div class="flex justify-end gap-2">
      <button class="btn btn-sm" onclick={() => close(undefined)}>Cancel</button>
      <button class="btn btn-sm btn-primary" disabled={!assigned || busy} onclick={apply}>Fold {assigned || ''} change{assigned === 1 ? '' : 's'} in</button>
    </div>
  {/if}
</div>
