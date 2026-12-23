<script>
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { app } from '../lib/state.svelte.js';
  import { formDialog, confirmDialog, toast } from '../lib/ui.svelte.js';
  import { knowledgeKeys, loadKnowledgePreferences, aliasGroup, isInactive, linkAliases, groupContributors, knowledgeEntries, knowledgeFolders, layoutKnowledgeMap } from '../lib/knowledge.js';
  import Spinner from './Spinner.svelte';
  import ErrorBox from './ErrorBox.svelte';

  let { path, rev, onOpen } = $props();
  let result = $state.raw(null);
  let error = $state(null);
  let inactive = $state([]);
  let aliases = $state.raw([]);
  let storageError = $state(null);
  let mapScope = $state(path);
  let mapFile = $state(null);
  let history = $state.raw(null);
  let historyLoading = $state(false);
  let historyError = $state(null);
  let includeAll = $state(false);
  let handoffs = $state.raw(null);
  let handoffError = $state(null);
  let savingHandoffs = $state(false);
  const keys = knowledgeKeys(app.repo);
  const totalLines = $derived((result?.contributors || []).reduce((n, p) => n + p.lines, 0));
  const unknown = $derived((result?.contributors || []).reduce((n, p) => n + (isInactive(p.id, inactive, aliases) ? p.lines : 0), 0));
  const people = $derived(groupContributors(result?.contributors || [], aliases, inactive));
  const entries = $derived(knowledgeEntries(result?.files || [], mapScope, inactive, aliases));
  const boxes = $derived(layoutKnowledgeMap(entries));
  const ranked = $derived(knowledgeFolders(result?.files || [], mapScope, inactive, aliases));
  const selectedFile = $derived((result?.files || []).find((f) => f.path === mapFile));
  const percent = (part, total) => total ? (100 * part / total).toFixed(1) : '0.0';

  async function load(all = false) {
    result = null;
    error = null;
    history = null;
    mapScope = path;
    mapFile = null;
    includeAll = all;
    try {
      result = await api('codeKnowledge', { path, rev, all });
    } catch (err) {
      error = err.message;
    }
  }

  async function loadHistory() {
    historyLoading = true;
    historyError = null;
    try {
      history = await api('codeKnowledgeHistory', { path, rev: result.rev, all: includeAll });
    } catch (err) {
      historyError = err.message;
    } finally {
      historyLoading = false;
    }
  }

  onMount(() => {
    try {
      const saved = loadKnowledgePreferences(localStorage, app.repo);
      inactive = saved.inactive;
      aliases = saved.aliases;
    } catch (err) {
      storageError = `Could not load contributor settings: ${err.message}`;
    }
    load();
    loadHandoffs();
  });

  async function loadHandoffs() {
    try {
      handoffs = await api('knowledgeHandoffs');
      handoffError = null;
    } catch (err) {
      handoffError = err.message;
    }
  }

  async function saveHandoffs(items) {
    if (!handoffs || savingHandoffs) return;
    savingHandoffs = true;
    try {
      handoffs = await api('saveKnowledgeHandoffs', { items, revision: handoffs.revision });
      handoffError = null;
      toast('Handover plan saved in the working tree; commit it to share', 'success');
    } catch (err) {
      handoffError = err.message;
    } finally {
      savingHandoffs = false;
    }
  }

  async function editHandoff(item = null, area = mapScope || '.') {
    const values = await formDialog(item ? 'Edit knowledge handover' : 'Plan knowledge handover', [
      { name: 'area', label: 'File or folder', value: item?.area || area },
      { name: 'from', label: 'From', value: item?.from || '' },
      { name: 'to', label: 'To', value: item?.to || '' },
      { name: 'notes', label: 'Handover notes', type: 'textarea', value: item?.notes || '' },
      { name: 'dueDate', label: 'Due date (optional, YYYY-MM-DD)', value: item?.dueDate || '', placeholder: 'YYYY-MM-DD' },
      { name: 'status', label: 'Status', type: 'select', value: item?.status || 'planned', options: [
        { value: 'planned', label: 'Planned' }, { value: 'in-progress', label: 'In progress' }, { value: 'done', label: 'Done' },
      ] },
    ], { confirmLabel: 'Save plan', validate: (v) => v.area.trim() ? null : 'Enter a file or folder' });
    if (!values) return;
    const next = { id: item?.id || crypto.randomUUID(), ...values, area: values.area.trim() };
    await saveHandoffs(item ? handoffs.items.map((entry) => entry.id === item.id ? next : entry) : [...handoffs.items, next]);
  }

  async function removeHandoff(item) {
    if (await confirmDialog('Remove handover plan?', `Remove the plan for ${item.area}?`, { danger: true, confirmLabel: 'Remove' })) {
      await saveHandoffs(handoffs.items.filter((entry) => entry.id !== item.id));
    }
  }

  function setInactive(id, checked) {
    if (storageError) return;
    const members = aliasGroup(id, aliases);
    const next = [...inactive.filter((x) => !members.includes(x)), ...(checked ? members : [])];
    try {
      localStorage.setItem(keys.inactive, JSON.stringify(next));
      inactive = next;
    } catch (err) {
      toast(`Could not save inactive contributors: ${err.message}`, 'error');
    }
  }

  async function addAlias(person) {
    const values = await formDialog('Link contributor identity', [
      { name: 'id', label: 'Other Git email (or name: followed by the exact Git name)', list: (result?.contributors || []).map((p) => p.id) },
    ], { confirmLabel: 'Link identities', validate: (v) => v.id.trim() ? null : 'Enter an identity' });
    if (!values) return;
    const raw = values.id.trim();
    const id = raw.startsWith('name:') ? raw : raw.toLowerCase();
    try {
      const next = linkAliases(aliases, person.id, id);
      localStorage.setItem(keys.aliases, JSON.stringify(next));
      aliases = next;
    } catch (err) {
      toast(`Could not link identities: ${err.message}`, 'error');
    }
  }

  function unlinkAliases(person) {
    try {
      const next = aliases.filter((group) => !group.includes(person.id));
      localStorage.setItem(keys.aliases, JSON.stringify(next));
      aliases = next;
    } catch (err) {
      toast(`Could not unlink identities: ${err.message}`, 'error');
    }
  }

  function up() {
    if (mapScope === path) return;
    const parent = mapScope.includes('/') ? mapScope.slice(0, mapScope.lastIndexOf('/')) : '';
    mapScope = parent.length >= path.length ? parent : path;
    mapFile = null;
  }

  const color = (entry) => entry.unknown / entry.lines >= 0.5 ? 'bg-error/70' : entry.unknown ? 'bg-warning/70' : 'bg-success/60';
</script>

<div class="p-4 flex flex-col gap-3 max-w-6xl">
  <h2 class="font-bold text-lg">Code knowledge: {path || 'entire repository'}</h2>
  <p class="text-sm opacity-70">Git blame estimates who last changed current lines; history counts non-merge commits. Neither proves expertise. Contributor settings are local to this browser and repository.</p>
  {#if rev === 'WORKTREE'}<p class="text-warning text-sm">Showing committed HEAD; uncommitted changes are not included.</p>{/if}
  {#if storageError}<ErrorBox message={storageError} />{/if}
  {#if error}<ErrorBox message={error} />
  {:else if !result}<Spinner label="Analyzing Git history and blame…" />
  {:else}
    <div class="text-sm">
      <b>{unknown.toLocaleString()} / {totalLines.toLocaleString()} lines</b>
      ({percent(unknown, totalLines)}%) attributed to inactive contributors.
      Analyzed {result.analyzed} of {result.totalFiles} files at {result.rev.slice(0, 8)}.
    </div>
    {#if result.omitted || result.skipped.length || result.nonFiles || result.historyTruncated}
      <div role="alert" class="alert alert-warning alert-soft text-sm">
        <div>
          Results are incomplete: {result.omitted} files beyond the initial 200-file limit, {result.skipped.length} skipped files,
          {result.nonFiles} non-regular entries{result.historyTruncated ? ', and history beyond 10,000 commits' : ''}.
          Excluded files are not included in the percentage or map.
          {#if result.omitted}<button class="btn btn-xs" onclick={() => load(true)}>Analyze all files</button>{/if}
          {#if result.skipped.length}<details><summary>Skipped files</summary>{#each result.skipped as file}<div>{file.path}: {file.reason}</div>{/each}</details>{/if}
        </div>
      </div>
    {/if}

    <div class="card card-border bg-base-200 p-3 gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="font-bold">Knowledge map: {mapScope || 'repository'}</h3>
        {#if mapScope !== path}<button class="btn btn-xs" onclick={up}>Up</button>{/if}
        <span class="text-xs opacity-70">Area = blamed lines; green = active, amber = partially unknown, red = at least half unknown.</span>
      </div>
      {#if boxes.length}
        <div class="relative w-full h-80 overflow-hidden" aria-label="Code knowledge treemap">
          {#each boxes as entry (entry.path)}
            <button class="absolute border-2 border-base-200 rounded overflow-hidden text-left p-1 text-xs {color(entry)}"
              style:left="{entry.x}%" style:top="{entry.y}%" style:width="{entry.width}%" style:height="{entry.height}%"
              title="{entry.path}: {entry.lines} lines, {percent(entry.unknown, entry.lines)}% unknown, {entry.touches} file touches in 90 days"
              onclick={() => { if (entry.folder) { mapScope = entry.path; mapFile = null; } else mapFile = entry.path; }}>
              <span class="font-bold">{entry.folder ? '📁 ' : ''}{entry.name}</span><br />{percent(entry.unknown, entry.lines)}% unknown
            </button>
          {/each}
        </div>
      {:else}<p class="text-xs opacity-60">No attributed lines to map at this level. Empty and excluded files are not represented.</p>{/if}
      {#if selectedFile}
        <div class="text-sm">
          <b>{selectedFile.path}</b> · {selectedFile.lines} lines · {selectedFile.touches} file touches in 90 days
          {#if onOpen}<button class="btn btn-xs" onclick={() => onOpen(selectedFile.path)}>Open file</button>{/if}
        </div>
      {/if}
    </div>

    {#if ranked.length}
      <details class="collapse collapse-arrow bg-base-200" open>
        <summary class="collapse-title font-semibold">Folder risk dashboard</summary>
        <div class="collapse-content overflow-x-auto">
          <p class="text-xs opacity-70">Ranked by unknown percentage, then file touches in the 90 days before this revision.</p>
          <table class="table table-sm"><thead><tr><th>Folder</th><th>Unknown lines</th><th>Recent file touches</th></tr></thead><tbody>
            {#each ranked as folder (folder.path)}
              <tr><td><button class="link" onclick={() => { mapScope = folder.path; mapFile = null; }}>{folder.name}</button></td><td>{percent(folder.unknown, folder.lines)}% ({folder.unknown}/{folder.lines})</td><td>{folder.touches}</td></tr>
            {/each}
          </tbody></table>
        </div>
      </details>
    {/if}

    <details class="collapse collapse-arrow bg-base-200">
      <summary class="collapse-title font-semibold">Knowledge handover plans</summary>
      <div class="collapse-content flex flex-col gap-2 text-sm">
        <p>Plans are saved in .gitstuff/knowledge-handoffs.json in the working tree. Commit the file to share them; contributor activity settings remain local.</p>
        {#if handoffError}<ErrorBox message={handoffError} /><button class="btn btn-xs" onclick={loadHandoffs}>Reload plans</button>{/if}
        {#if handoffs}
          <div><button class="btn btn-sm" disabled={savingHandoffs} onclick={() => editHandoff()}>+ Plan handover</button></div>
          {#each handoffs.items as item (item.id)}
            <div class="border rounded-box p-2">
              <div class="flex flex-wrap gap-2 items-center">
                <b>{item.area}</b><span>{item.from || 'Unassigned'} → {item.to || 'Unassigned'}</span><span class="badge badge-sm">{item.status}</span>
                <div class="flex-1"></div>
                <button class="btn btn-xs" disabled={savingHandoffs} onclick={() => editHandoff(item)}>Edit</button>
                <button class="btn btn-xs" disabled={savingHandoffs} onclick={() => removeHandoff(item)}>Remove</button>
              </div>
              {#if item.notes}<p class="whitespace-pre-wrap">{item.notes}</p>{/if}
              {#if item.dueDate}<p class="text-xs">Due: {item.dueDate}</p>{/if}
            </div>
          {:else}<p class="opacity-60">No handovers planned yet.</p>{/each}
        {/if}
      </div>
    </details>

    <details class="collapse collapse-arrow bg-base-200">
      <summary class="collapse-title font-semibold">Historical knowledge</summary>
      <div class="collapse-content flex flex-col gap-2 text-sm">
        <p>Monthly Git revisions before the selected commit, using today’s inactive markings retroactively. This is not a record of who was active at the time.</p>
        <div><button class="btn btn-sm" disabled={historyLoading} onclick={loadHistory}>{historyLoading ? 'Analyzing history…' : 'Load six monthly samples'}</button></div>
        {#if historyError}<ErrorBox message={historyError} />{/if}
        {#if history}
          <table class="table table-sm"><thead><tr><th>Sample</th><th>Unknown</th><th>Coverage</th></tr></thead><tbody>
            {#each history.points as point (point.date)}
              {@const lines = (point.contributors || []).reduce((sum, p) => sum + p.lines, 0)}
              {@const missing = (point.contributors || []).reduce((sum, p) => sum + (isInactive(p.id, inactive, aliases) ? p.lines : 0), 0)}
              <tr><td>{point.date.slice(0, 10)}</td><td>{point.missing ? 'No data' : `${percent(missing, lines)}% (${missing}/${lines})`}</td><td>{point.missing ? 'Revision or path unavailable' : `${point.analyzed}/${point.totalFiles} files${point.omitted || point.skipped || point.nonFiles ? ' (incomplete)' : ''}`}</td></tr>
            {/each}
          </tbody></table>
        {/if}
      </div>
    </details>

    <div class="overflow-x-auto">
      <table class="table table-sm">
        <thead><tr><th>Contributor / linked identities</th><th>Current lines</th><th>Commits</th><th>Inactive</th><th></th></tr></thead>
        <tbody>
          {#each people as person (person.id)}
            <tr>
              <td>{person.names.map((p) => p.name).join(' / ')}<div class="text-xs opacity-60">{person.members.join(', ')}</div></td>
              <td>{person.lines.toLocaleString()}</td>
              <td>{person.commits.toLocaleString()}</td>
              <td><input type="checkbox" class="checkbox checkbox-sm" aria-label="Mark {person.names[0].name} inactive" checked={person.inactive} disabled={!!storageError} onchange={(e) => setInactive(person.id, e.currentTarget.checked)} /></td>
              <td><button class="btn btn-xs" disabled={!!storageError} onclick={() => addAlias(person)}>Link alias</button>{#if person.members.length > 1}<button class="btn btn-xs" disabled={!!storageError} onclick={() => unlinkAliases(person)}>Unlink</button>{/if}</td>
            </tr>
          {:else}<tr><td colspan="5" class="opacity-60">No attributed lines or commits.</td></tr>{/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
