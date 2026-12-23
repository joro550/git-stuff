<script>
  // Pull request reviews inside gitstuff: every open pull request of the repository; pick one to see
  // its changes with each conversation under the line it is about, reply, resolve, or comment.
  import { onMount, mount, unmount, tick } from 'svelte';
  import { api, act } from '../lib/api.js';
  import { app, useRefresh } from '../lib/state.svelte.js';
  import { navigate, replaceHash } from '../lib/router.svelte.js';
  import { splitPath, relTime, fmtDate } from '../lib/format.js';
  import { checkout } from '../lib/actions.js';
  import { openRepo } from '../lib/session.js';
  import { forgeLabel } from '../lib/stacks.js';
  import { reviewProgressKey, loadReviewProgress, saveReviewProgress } from '../lib/review-progress.js';
  import { reviewDraftKey, loadReviewDrafts, saveReviewDrafts, suggestionBody, publishReviewDrafts } from '../lib/review-drafts.js';
  import { reviewDependencies } from '../lib/review-dependencies.js';
  import { loadKnowledgePreferences, groupContributors } from '../lib/knowledge.js';
  import { loadReviewFilters, saveReviewFilters } from '../lib/review-filters.js';
  import { confirmDialog, formDialog, toast, outputDialog } from '../lib/ui.svelte.js';
  import SplitPane from '../components/SplitPane.svelte';
  import StatusIcon from '../components/StatusIcon.svelte';
  import DiffView from '../components/DiffView.svelte';
  import ReviewThread from '../components/ReviewThread.svelte';
  import Badge from '../components/Badge.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import NewPullRequest from '../components/NewPullRequest.svelte';
  import ReviewUpdates from '../components/ReviewUpdates.svelte';
  import Reviewers from '../components/Reviewers.svelte';
  import ReviewImpact from '../components/ReviewImpact.svelte';
  import ReviewImpactMap from '../components/ReviewImpactMap.svelte';
  import ReviewVerification from '../components/ReviewVerification.svelte';
  import ReviewCodeInsights from '../components/ReviewCodeInsights.svelte';
  import { modal } from '../lib/ui.svelte.js';

  let { params } = $props();

  // ----- list of pull requests -----
  let list = $state.raw(null); // prList result
  let listError = $state(null);
  let filter = $state('');
  let stateFilter = $state('all');
  let failedOnly = $state(false);
  let checkResults = $state.raw({});
  let checksLoading = $state(false);
  let showDependencies = $state(false);
  let showInbox = $state(false);
  let savedFilters = $state.raw([]);
  let savedFilterError = $state(null);
  let selectedFilter = $state('');
  let inbox = $state.raw(null);
  let inboxLoading = $state(false);
  let inboxError = $state(null);

  // ----- the selected pull request -----
  let number = $state(params.number ?? null);
  let data = $state.raw(null); // prThreads result
  let files = $state.raw([]);
  let mergeBase = $state(null);
  let error = $state(null);
  let loading = $state(false);
  let active = $state(params.file || null); // file path, or null = conversation & other comments
  let fileDiff = $state.raw(null);
  let ctl = $state(null);
  let newComment = $state('');
  let commentInput = $state(null);
  let postingComment = $state(false);
  let templates = $state.raw(null);
  let templateError = $state(null);
  let selectedTemplate = $state('');
  let ci = $state.raw(null);
  let ciError = $state(null);
  let reviewed = $state([]);
  let progressKey = $state(null);
  let draftKey = $state(null);
  let drafts = $state.raw([]);
  let draftError = $state(null);
  let submittingDrafts = $state(false);
  let reviewerSuggestions = $state.raw(null);
  let reviewerError = $state(null);
  let reviewersLoading = $state(false);
  let reviewedRevision = $state(null);

  const target = $derived(number != null ? { number } : null);
  const word = $derived(list?.forge?.type === 'gitlab' ? 'merge request' : 'pull request');
  const words = $derived(list?.forge?.type === 'gitlab' ? 'merge requests' : 'pull requests');

  async function showImpact() {
    if (!data?.pr.sha || !data.pr.baseSha) return toast('The PR head or base commit is unavailable.', 'error');
    const selected = number;
    if (!data.headMatches || data.diffHeadSha !== data.pr.sha || !data.baseMatches) {
      if (!(await confirmDialog('Fetch PR revisions?', 'The exact PR commits are not available locally. Retry loading the PR, which may fetch its branches from the configured remote?', { confirmLabel: 'Fetch and retry' }))) return;
      await load();
      if (number !== selected) return;
      if (!data?.headMatches || data.diffHeadSha !== data.pr.sha || !data?.baseMatches) return toast('The exact PR commits are still unavailable; fetch them and reload the PR.', 'error');
    }
    const head = data.pr.sha;
    const base = data.pr.baseSha;
    const currentMergeBase = mergeBase;
    if (!(await confirmDialog('Analyze PR impact?', 'Language servers may run project tooling. Angular snapshots link installed dependencies, which that tooling can access or modify. Only analyze repositories you trust.', { confirmLabel: 'Analyze' }))) return;
    if (number !== selected || data?.pr.sha !== head || data?.pr.baseSha !== base || mergeBase !== currentMergeBase || !data?.headMatches || !data?.baseMatches) return toast('The PR changed; reload and analyze it again.', 'error');
    modal({ title: 'PR impact', component: ReviewImpact, props: { files, head, base: currentMergeBase }, actions: [{ label: 'Close', primary: true }] });
  }

  async function loadList() {
    try {
      list = await api('prList');
      checkResults = {};
      listError = null;
      if (failedOnly && !showInbox) loadFilterChecks();
    } catch (err) {
      listError = err.message;
    }
  }

  async function loadInbox() {
    if (inboxLoading) return;
    inboxLoading = true;
    inboxError = null;
    inbox = [];
    checkResults = {};
    try {
      const { recent } = await api('recentRepos', {}, { repo: null });
      for (let i = 0; i < recent.length; i += 4) {
        const batch = await Promise.all(recent.slice(i, i + 4).map(async (repo) => {
          if (!repo.exists) return { repo, error: 'Repository folder no longer exists.' };
          try {
            return { repo, ...(await api('prInbox', {}, { repo: repo.path })) };
          } catch (err) {
            return { repo, error: err.message };
          }
        }));
        inbox = [...inbox, ...batch];
      }
    } catch (err) {
      inboxError = err.message;
    } finally {
      inboxLoading = false;
      if (failedOnly) loadFilterChecks();
    }
  }

  function toggleInbox() {
    showInbox = !showInbox;
    if (showInbox && !inbox) loadInbox();
  }

  async function saveFilter() {
    if (savedFilterError) return;
    const values = await formDialog('Save review filter', [
      { name: 'name', label: 'Filter name', value: selectedFilter },
    ], { confirmLabel: 'Save filter', validate: (v) => v.name.trim() ? null : 'Enter a filter name' });
    if (!values) return;
    const name = values.name.trim();
    const exists = savedFilters.some((f) => f.name.toLowerCase() === name.toLowerCase());
    if (exists && !(await confirmDialog(`Replace ${name}?`, 'The existing saved filter will be overwritten.', { confirmLabel: 'Replace' }))) return;
    const next = [...savedFilters.filter((f) => f.name.toLowerCase() !== name.toLowerCase()), { name, query: filter, state: stateFilter, failedOnly, inbox: showInbox }];
    try {
      saveReviewFilters(localStorage, next);
      savedFilters = next;
      selectedFilter = name;
      toast('Filter saved in this browser', 'success');
    } catch (err) {
      toast(`Could not save filter: ${err.message}`, 'error');
    }
  }

  function applyFilter(name) {
    selectedFilter = name;
    const preset = savedFilters.find((f) => f.name === name);
    if (!preset) return;
    filter = preset.query;
    stateFilter = preset.state;
    failedOnly = preset.failedOnly;
    showInbox = preset.inbox;
    if (showInbox && !inbox) loadInbox();
    else if (failedOnly) loadFilterChecks();
  }

  async function deleteFilter() {
    if (!selectedFilter || savedFilterError) return;
    if (!(await confirmDialog(`Delete ${selectedFilter}?`, 'This only removes the saved filter.', { confirmLabel: 'Delete', danger: true }))) return;
    const next = savedFilters.filter((f) => f.name !== selectedFilter);
    try {
      saveReviewFilters(localStorage, next);
      savedFilters = next;
      selectedFilter = '';
    } catch (err) {
      toast(`Could not delete filter: ${err.message}`, 'error');
    }
  }

  const shown = $derived.by(() => {
    return (list?.prs || []).filter((p) => matchesFilter(p, app.repo));
  });
  const dependencies = $derived(reviewDependencies(shown));

  function checkKey(repo, number) {
    return JSON.stringify([repo, String(number)]);
  }

  function matchesFilter(pr, repo, repoName = '') {
    const q = filter.trim().toLowerCase();
    const text = `${repo} ${repoName} ${pr.ref} ${pr.title} ${pr.head || ''} ${pr.base || ''} ${pr.author || ''}`.toLowerCase();
    return (!q || text.includes(q)) && (stateFilter === 'all' || pr.state === stateFilter)
      && (!failedOnly || checkResults[checkKey(repo, pr.number)]?.failed);
  }

  async function loadFilterChecks() {
    if (checksLoading) return;
    checksLoading = true;
    const entries = showInbox
      ? (inbox || []).flatMap((g) => (g.prs || []).map((p) => ({ repo: g.repo.path, number: p.number })))
      : (list?.prs || []).map((p) => ({ repo: app.repo, number: p.number }));
    try {
      for (let i = 0; i < entries.length; i += 4) {
        await Promise.all(entries.slice(i, i + 4).map(async ({ repo, number }) => {
          const key = checkKey(repo, number);
          try {
            const result = await api('prStatus', { number }, { repo });
            const failed = result.checks.some((c) => ['failure', 'failed', 'error', 'cancelled', 'canceled', 'timed_out', 'action_required', 'rejected', 'broken'].includes(String(c.status || '').toLowerCase()));
            checkResults = { ...checkResults, [key]: { failed, warning: result.warnings.length > 0 } };
          } catch (err) {
            checkResults = { ...checkResults, [key]: { failed: false, error: err.message } };
          }
        }));
      }
    } finally {
      checksLoading = false;
    }
  }

  function hash() {
    replaceHash('review', number != null ? { number, ...(active ? { file: active } : {}) } : {});
  }

  async function select(n) {
    number = n;
    data = null;
    files = [];
    active = null;
    fileDiff = null;
    ctl = null;
    ci = null;
    ciError = null;
    reviewerSuggestions = null;
    reviewerError = null;
    hash();
    await load();
  }

  function back() {
    number = null;
    data = null;
    active = null;
    hash();
    loadList();
  }

  async function load({ keepFile = true } = {}) {
    if (number == null) return;
    const my = number;
    loading = !data;
    error = null;
    try {
      const r = await api('prThreads', { number });
      const cmp = await api('compare', { base: r.diffBase, head: r.diffHead });
      if (my !== number) return;
      data = r;
      files = cmp.files;
      mergeBase = cmp.mergeBase;
      const nextDraftKey = reviewDraftKey(app.repo, r.forge, r.pr.number);
      if (nextDraftKey !== draftKey) {
        draftKey = nextDraftKey;
        try {
          drafts = loadReviewDrafts(localStorage, draftKey);
          draftError = null;
        } catch (err) {
          drafts = [];
          draftError = `Could not restore review drafts: ${err.message}`;
        }
      }
      const previousKey = progressKey;
      progressKey = reviewProgressKey(app.repo, r, cmp.mergeBase);
      try {
        reviewedRevision = localStorage.getItem(reviewedRevisionKey(r));
      } catch (err) {
        reviewedRevision = null;
        toast(`Could not load reviewed revision: ${err.message}`, 'error');
      }
      if (progressKey !== previousKey) {
        reviewed = [];
        if (progressKey) {
          try {
            const saved = loadReviewProgress(localStorage, progressKey, cmp.files);
            reviewed = saved.reviewed;
            if (!active && saved.last) active = saved.last;
          } catch (err) {
            toast(`Could not restore review progress: ${err.message}`, 'error');
          }
        }
      }
      if (!keepFile || (active && !cmp.files.some((f) => f.path === active))) active = null;
      hash();
      if (active) await showFile(active);
      refreshStatus(my);
    } catch (err) {
      if (my === number) {
        error = err.message;
        data = null;
      }
    }
    loading = false;
  }

  function reviewedRevisionKey(r) {
    return `review-revision:${JSON.stringify([app.repo, r.forge.apiUrl, r.forge.repo, String(r.pr.number)])}`;
  }

  function rememberRevision() {
    if (!progressKey) return;
    try {
      localStorage.setItem(reviewedRevisionKey(data), data.pr.sha);
      reviewedRevision = data.pr.sha;
      toast('Reviewed revision saved in this browser', 'success');
    } catch (err) {
      toast(`Could not save reviewed revision: ${err.message}`, 'error');
    }
  }

  function showUpdates() {
    if (!reviewedRevision || !progressKey) return;
    modal({ title: 'Changes since reviewed revision', wide: true, component: ReviewUpdates,
      props: { oldSha: reviewedRevision, newSha: data.pr.sha }, actions: [{ label: 'Close', primary: true }] });
  }

  async function showCheckLog(check) {
    try {
      const log = await api('prCheckLog', { number, sha: data.pr.sha, source: check.source });
      outputDialog(`Log: ${check.name}`, log.text);
    } catch (err) {
      toast(`Could not load log: ${err.message}`, 'error');
    }
  }

  async function refreshStatus(n = number) {
    try {
      const result = await api('prStatus', { number: n });
      if (n === number) {
        ci = result;
        ciError = null;
      }
    } catch (err) {
      if (n === number) {
        ci = null;
        ciError = err.message;
      }
    }
  }

  async function showFile(p) {
    active = p;
    saveProgress();
    hash();
    fileDiff = null;
    ctl = null;
    const f = files.find((x) => x.path === p);
    try {
      const r = await api('commitFileDiff', { sha: data.diffHead, parent: mergeBase, path: p, oldPath: f?.oldPath, context: 6 });
      if (active === p) fileDiff = { diff: r.diff };
    } catch (err) {
      fileDiff = { error: err.message };
    }
  }

  function showGeneral() {
    active = null;
    saveProgress();
    hash();
  }

  async function composeComment() {
    showGeneral();
    await tick();
    commentInput?.focus();
    commentInput?.scrollIntoView({ block: 'center' });
  }

  function saveProgress() {
    if (!progressKey) return;
    try {
      saveReviewProgress(localStorage, progressKey, reviewed, active);
    } catch (err) {
      toast(`Could not save review progress: ${err.message}`, 'error');
    }
  }

  function toggleReviewed(path) {
    reviewed = reviewed.includes(path) ? reviewed.filter((p) => p !== path) : [...reviewed, path];
    saveProgress();
  }

  async function suggestReviewers() {
    if (reviewersLoading) return;
    if (!data?.baseMatches || !data.pr.baseSha) {
      reviewerError = 'The target revision is not available locally. Refresh the PR before suggesting reviewers.';
      return;
    }
    const selected = number;
    reviewersLoading = true;
    reviewerError = null;
    reviewerSuggestions = null;
    try {
      const prefs = loadKnowledgePreferences(localStorage, app.repo);
      const result = await api('reviewKnowledge', { rev: data.pr.baseSha, paths: files.map((f) => f.oldPath || f.path) });
      if (number === selected) reviewerSuggestions = {
        ...result,
        people: groupContributors(result.contributors, prefs.aliases, prefs.inactive).filter((person) => !person.inactive && person.lines > 0),
      };
    } catch (err) {
      if (number === selected) reviewerError = err.message;
    } finally {
      reviewersLoading = false;
    }
  }

  function updateDrafts(next) {
    if (draftError || !draftKey) {
      toast(draftError || 'Review drafts are unavailable', 'error');
      return false;
    }
    try {
      saveReviewDrafts(localStorage, draftKey, next);
      drafts = next;
      return true;
    } catch (err) {
      toast(`Could not save review drafts: ${err.message}`, 'error');
      return false;
    }
  }

  async function editDraft(draft) {
    const values = await formDialog('Edit draft comment', [
      { name: 'body', label: 'Comment', type: 'textarea', rows: 6, value: draft.body },
    ], { confirmLabel: 'Save draft', validate: (v) => v.body.trim() ? null : 'Write a comment first' });
    if (values) updateDrafts(drafts.map((d) => d.id === draft.id ? { ...d, body: values.body } : d));
  }

  async function submitDrafts() {
    if (!drafts.length || submittingDrafts) return;
    if (!(await confirmDialog(`Submit ${drafts.length} draft comment(s)?`, 'Comments are posted individually. If one fails, remaining drafts stay on this device.', { confirmLabel: 'Submit comments' }))) return;
    const selected = number;
    const key = draftKey;
    const pr = data.pr;
    submittingDrafts = true;
    try {
      const posted = await publishReviewDrafts(drafts, {
        post: async (draft) => {
          if (draft.sha !== pr.sha || draft.baseSha !== pr.baseSha) throw new Error('The PR diff changed. Review or remove the outdated drafts before submitting.');
          if (draft.kind === 'general') {
            const current = await api('prStatus', { number: selected });
            if (current.sha !== draft.sha) throw new Error('The PR head changed. Reload before submitting.');
            await api('prComment', { number: selected, body: draft.body });
          } else {
            await api('prInlineComment', { ...draft, number: selected });
          }
        },
        save: (remaining) => saveReviewDrafts(localStorage, key, remaining),
        onChange: (remaining) => { if (number === selected && draftKey === key) drafts = remaining; },
      });
      toast(`Submitted ${posted} comment(s)`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      submittingDrafts = false;
      if (number === selected) await load();
    }
  }

  const threads = $derived(data?.threads || []);
  const unresolved = $derived(threads.filter((t) => t.resolvable && !t.resolved).length);
  const fileNames = $derived(new Set(files.map((f) => f.path)));
  const perFile = $derived.by(() => {
    const out = {};
    for (const t of threads) if (t.path) (out[t.path] ||= []).push(t);
    return out;
  });
  // Threads that can't be pinned to a line of the shown diff are listed with the general conversation.
  let placed = $state(new Set());
  const general = $derived(threads.filter((t) => !t.path || !fileNames.has(t.path)));

  // Put each conversation under its line in the rendered diff (DiffView renders plain DOM).
  $effect(() => {
    const c = ctl;
    const ts = active ? perFile[active] || [] : [];
    const tg = target;
    if (!c?.root || !ts.length) {
      placed = new Set();
      return;
    }
    const mounted = [];
    const ok = new Set();
    const rows = [...c.root.querySelectorAll('tr.add, tr.del, tr.ctx')];
    const span = c.root.querySelector('tr.hunk-row td')?.colSpan || 3;
    const byLine = { old: new Map(), new: new Map() };
    for (const r of rows) {
      const ln = r.querySelectorAll('td.ln');
      if (ln.length < 2) continue;
      if (ln[0].textContent) byLine.old.set(+ln[0].textContent, r);
      if (ln[1].textContent) byLine.new.set(+ln[1].textContent, r);
    }
    for (const t of ts) {
      const row = t.line != null ? byLine[t.side === 'old' ? 'old' : 'new'].get(t.line) : null;
      if (!row) continue;
      row.classList.remove('folded');
      const tr = document.createElement('tr');
      tr.className = 'thread-row';
      const td = document.createElement('td');
      td.colSpan = span;
      td.className = 'px-3 py-1 bg-base-200/40';
      tr.append(td);
      row.after(tr);
      mounted.push([mount(ReviewThread, { target: td, props: { thread: t, target: tg, onchange: () => load() } }), tr]);
      ok.add(t.id);
    }
    placed = ok;
    return () => {
      for (const [comp, tr] of mounted) {
        unmount(comp);
        tr.remove();
      }
    };
  });

  $effect(() => {
    const root = ctl?.root;
    const path = active;
    const current = data;
    const selected = number;
    const file = files.find((f) => f.path === path);
    if (!root || !path || !current?.pr.sha || !progressKey) return;
    root.classList.add('review-commentable');
    const onLine = async (event) => {
      const cell = event.target.closest('td.ln');
      const row = cell?.closest('tr.add, tr.del, tr.ctx');
      if (!row || !root.contains(row)) return;
      const cells = [...row.querySelectorAll('td.ln')];
      const index = cells.indexOf(cell);
      const line = Number(cell.textContent);
      if (index < 0 || !Number.isSafeInteger(line) || line < 1) return;
      const oldLine = Number(cells[0]?.textContent) || null;
      const newLine = Number(cells[1]?.textContent) || null;
      const lineText = ctl.files[+row.dataset.f]?.hunks[+row.dataset.h]?.lines[+row.dataset.l]?.text || '';
      const canSuggest = index === 1;
      const values = await formDialog(`Comment on ${path}:${line}`, [
        { name: 'body', label: 'Comment', type: 'textarea', rows: 4 },
        ...(canSuggest ? [
          { name: 'suggest', label: 'Suggest a replacement for this line', type: 'checkbox' },
          { name: 'replacement', label: 'Replacement text (used only when suggesting)', type: 'textarea', rows: 3, value: lineText },
        ] : []),
        { name: 'delivery', label: 'Send', type: 'radio', value: 'draft', options: [
          { value: 'draft', label: 'Save as local draft' }, { value: 'now', label: 'Post immediately' },
        ] },
      ], { confirmLabel: 'Continue', validate: (v) => {
        if (!v.body.trim() && !v.suggest) return 'Write a comment or suggest a replacement';
        if (v.suggest && /^`{3,}/m.test(v.replacement)) return 'Suggested code cannot contain a line starting with three backticks';
        return null;
      } });
      if (!values || number !== selected) return;
      const body = values.suggest ? suggestionBody(values.body, values.replacement, current.forge.type) : values.body;
      const payload = { sha: current.pr.sha, baseSha: current.pr.baseSha, path, oldPath: file?.oldPath || path,
        side: index === 0 ? 'old' : 'new', line, oldLine, newLine, body };
      if (values.delivery === 'draft') {
        if (updateDrafts([...drafts, { ...payload, id: crypto.randomUUID() }])) toast('Draft saved on this device', 'success');
        return;
      }
      const ok = await act('prInlineComment', { number: selected, ...payload }, { success: 'Comment posted', refresh: false });
      if (ok && number === selected) await load();
    };
    root.addEventListener('click', onLine);
    return () => {
      root.removeEventListener('click', onLine);
      root.classList.remove('review-commentable');
    };
  });

  const unplaced = $derived(active ? (perFile[active] || []).filter((t) => !placed.has(t.id)) : []);

  async function comment() {
    if (!newComment.trim() || postingComment) return;
    const selected = number;
    const body = newComment;
    postingComment = true;
    try {
      if (await act('prComment', { number: selected, body }, { success: 'Comment posted', refresh: false })) {
        if (number === selected) {
          if (newComment === body) newComment = '';
          await load();
        }
      }
    } finally {
      postingComment = false;
    }
  }

  async function loadTemplates() {
    try {
      templates = await api('reviewTemplates');
      templateError = null;
    } catch (err) {
      templateError = err.message;
    }
  }

  async function saveTemplate() {
    if (!templates || templateError) return;
    const values = await formDialog('Save shared review template', [
      { name: 'name', label: 'Template name' },
      { name: 'body', label: 'Template text', type: 'textarea', value: newComment },
    ], { confirmLabel: 'Save', validate: (v) => v.name.trim() && v.body.trim() ? null : 'Enter a name and template text' });
    if (!values) return;
    const name = values.name.trim();
    const existing = templates.items.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (existing && !(await confirmDialog(`Replace ${existing.name}?`, 'The shared template will be overwritten.', { confirmLabel: 'Replace' }))) return;
    try {
      templates = await api('saveReviewTemplates', { revision: templates.revision, items: [...templates.items.filter((item) => item !== existing), { name, body: values.body }] });
      selectedTemplate = name;
      toast('Template saved in the working tree; commit it to share', 'success');
    } catch (err) {
      templateError = err.message;
    }
  }

  async function deleteTemplate() {
    if (!templates || templateError || !selectedTemplate) return;
    if (!(await confirmDialog(`Delete ${selectedTemplate}?`, 'This changes the shared templates file.', { confirmLabel: 'Delete', danger: true }))) return;
    try {
      templates = await api('saveReviewTemplates', { revision: templates.revision, items: templates.items.filter((item) => item.name !== selectedTemplate) });
      selectedTemplate = '';
    } catch (err) {
      templateError = err.message;
    }
  }

  function draftGeneralComment() {
    if (!newComment.trim() || !data?.pr.sha) return;
    const draft = { id: crypto.randomUUID(), kind: 'general', sha: data.pr.sha, baseSha: data.pr.baseSha, body: newComment };
    if (updateDrafts([...drafts, draft])) {
      newComment = '';
      toast('Draft saved on this device', 'success');
    }
  }

  async function approve() {
    if (!(await confirmDialog(`Approve ${data.pr.ref}?`, `This records your approval on ${forgeLabel(data.forge)}.`, { confirmLabel: 'Approve', primary: true }))) return;
    if (await act('prApprove', target, { success: `Approved ${data.pr.ref}`, refresh: false })) {
      await load();
      await loadList();
    }
  }

  async function requestChanges() {
    const pr = data.pr;
    const selected = number;
    const values = await formDialog(`Request changes on ${pr.ref}`, [
      { name: 'body', label: 'What needs to change?', type: 'textarea', rows: 4 },
    ], { confirmLabel: 'Request changes', validate: (v) => v.body.trim() ? null : 'Explain what needs to change' });
    if (!values || number !== selected) return;
    if (await act('prRequestChanges', { number: selected, sha: pr.sha, body: values.body }, { success: `Requested changes on ${pr.ref}`, refresh: false })) await load();
  }

  async function merge() {
    const pr = data.pr;
    const selected = number;
    let status;
    let currentThreads;
    try {
      [status, currentThreads] = await Promise.all([api('prStatus', target), api('prThreads', target)]);
    } catch (err) {
      toast(`Could not check merge readiness: ${err.message}`, 'error');
      return;
    }
    if (number !== selected) return;
    if (!pr.sha || status.sha !== pr.sha || currentThreads.pr.sha !== pr.sha) {
      toast('The pull request changed. Reload and review it before completing.', 'error');
      await load();
      return;
    }
    ci = status;
    const openThreads = currentThreads.threads.filter((t) => t.resolvable && !t.resolved).length;
    const concerning = status.checks.filter((c) => !['success', 'succeeded', 'approved', 'skipped', 'neutral'].includes(String(c.status || '').toLowerCase()));
    const warnings = [
      ...(status.state === 'draft' ? ['This is a draft.'] : []),
      ...(openThreads ? [`${openThreads} unresolved conversation(s).`] : []),
      ...status.blockers,
      ...concerning.map((c) => `${c.name}: ${c.status || 'unknown'}.`),
      ...status.warnings.map((w) => `Could not verify ${w}`),
    ];
    const intro = [`Complete ${pr.ref}: ${pr.head} → ${pr.base}.`, 'Based on the currently loaded conversations and checks; the hosting service enforces its policies.', ...(warnings.length ? ['Warnings:', ...warnings] : ['No reported blockers.'])].join('\n');
    let method = 'merge';
    if (data.forge.type === 'github') {
      const v = await formDialog(`Complete ${data.pr.ref}`, [
        { name: 'method', label: 'Merge method', type: 'radio', value: 'merge', options: [
          { value: 'merge', label: 'Create a merge commit' },
          { value: 'squash', label: 'Squash and merge' },
          { value: 'rebase', label: 'Rebase and merge' },
        ] },
      ], { confirmLabel: 'Complete pull request', intro });
      if (!v) return;
      method = v.method;
    } else if (data.forge.type === 'gitlab') {
      const v = await formDialog(`Complete ${data.pr.ref}`, [
        { name: 'method', label: 'Merge option', type: 'radio', value: 'merge', options: [
          { value: 'merge', label: 'Merge normally' },
          { value: 'squash', label: 'Squash commits' },
        ] },
      ], { confirmLabel: 'Complete merge request', intro });
      if (!v) return;
      method = v.method;
    } else if (!(await confirmDialog(`Complete ${pr.ref}?`, intro, { confirmLabel: 'Complete pull request' }))) return;

    if (number !== selected) return;
    const result = await act('prMerge', { number: selected, method, sha: pr.sha }, { refresh: false });
    if (result) {
      toast(result.merged ? `Completed ${pr.ref}` : `Completion requested for ${pr.ref}; check its status on the host.`, result.merged ? 'success' : 'info');
      await back();
    }
  }

  async function newPR(branch = null) {
    const r = await modal({ title: `New ${word}`, wide: true, component: NewPullRequest, props: { branch } });
    if (r?.number != null) {
      await loadList();
      select(r.number);
    }
  }

  onMount(async () => {
    loadTemplates();
    try {
      savedFilters = loadReviewFilters(localStorage);
    } catch (err) {
      savedFilterError = `Could not load saved filters: ${err.message}`;
    }
    loadList();
    if (params.new) newPR(params.branch || null);
    // Older links (and the Stacks screen in earlier versions) name a local branch instead of a number.
    if (number == null && params.branch && !params.new) {
      try {
        const r = await api('prThreads', { branch: params.branch });
        number = r.pr.number;
      } catch (err) {
        error = err.message;
      }
    }
    if (number != null) load();
  });
  useRefresh(() => {
    if (number == null) loadList();
  });

  const STATE_KIND = { open: 'branch', draft: 'neutral' };
</script>

{#snippet setupHint(forge)}
  <div class="p-4 flex flex-col gap-2 items-start">
    {#if forge?.error}
      <ErrorBox message={forge.error} />
    {:else if forge && !forge.hasToken}
      <Empty text="Connect {forgeLabel(forge)} to see its {words}" sub="Add an access token for {forge.host} under Settings → Code hosting." />
    {/if}
    <button class="btn btn-sm" onclick={() => navigate('settings')}>Open Settings → Code hosting</button>
  </div>
{/snippet}

{#snippet filters()}
  <div class="flex flex-wrap gap-2">
    <input class="input input-sm flex-1 min-w-48" placeholder="Filter by repository, author, title, branch or number" bind:value={filter} />
    <select class="select select-sm" aria-label="Pull request status" bind:value={stateFilter}>
      <option value="all">All statuses</option><option value="open">Open</option><option value="draft">Draft</option>
    </select>
    <label class="label text-sm"><input type="checkbox" class="checkbox checkbox-sm" bind:checked={failedOnly} onchange={() => { if (failedOnly) loadFilterChecks(); }} /> Failed checks</label>
  </div>
  <div class="flex flex-wrap gap-2 mt-1">
    <select class="select select-sm" aria-label="Saved review filter" value={selectedFilter} onchange={(e) => applyFilter(e.currentTarget.value)}>
      <option value="">Saved filters…</option>
      {#each savedFilters as preset (preset.name)}<option value={preset.name}>{preset.name}</option>{/each}
    </select>
    <button class="btn btn-xs" disabled={!!savedFilterError} onclick={saveFilter}>Save filter</button>
    <button class="btn btn-xs" disabled={!selectedFilter || !!savedFilterError} onclick={deleteFilter}>Delete filter</button>
  </div>
  {#if savedFilterError}<div class="text-warning text-xs">{savedFilterError}</div>{/if}
  {#if failedOnly}
    <div class="text-xs opacity-70">{checksLoading ? 'Loading checks…' : 'Only known failing checks are shown; unavailable checks are excluded.'}
      {#if !checksLoading}<button class="link" onclick={loadFilterChecks}>Refresh checks</button>{/if}
      {#if Object.values(checkResults).some((r) => r.error || r.warning)}<span class="text-warning"> Some checks could not be verified.</span>{/if}
    </div>
  {/if}
{/snippet}

<div class="pane" data-review>
  <div class="pane-toolbar">
    {#if number != null}
      <button class="btn btn-ghost btn-sm" data-review-back title="All {words}" onclick={back}>← All</button>
      {#if data}
        <a class="link text-sm truncate" href={data.pr.url} target="_blank" rel="noopener" title="Open on {forgeLabel(data.forge)}">{data.pr.ref} {data.pr.title} ↗</a>
        <span class="badge badge-sm {unresolved ? 'badge-warning' : 'badge-success'} badge-soft whitespace-nowrap">{unresolved} unresolved</span>
        {#if drafts.length}<button class="btn btn-sm" disabled={submittingDrafts} onclick={() => { showGeneral(); }}>{drafts.length} drafts</button>{/if}
        <button class="btn btn-sm" onclick={composeComment}>Comment</button>
        <button class="btn btn-sm" onclick={() => modal({ title: 'Reviewers', component: Reviewers, props: { number, sha: data.pr.sha }, actions: [{ label: 'Close', primary: true }] })}>Reviewers</button>
        <button class="btn btn-sm" onclick={showImpact}>Impact</button>
        <button class="btn btn-sm" disabled={!data.pr.sha} onclick={() => navigate('docker', { number, sha: data.pr.sha })}>Run in Docker</button>
        <button class="btn btn-sm" disabled={!progressKey || !reviewedRevision} title="Compare with the revision you saved as reviewed" onclick={showUpdates}>Since review</button>
        <button class="btn btn-sm" disabled={!progressKey} title="Save this exact PR head as reviewed on this device" onclick={rememberRevision}>Remember reviewed</button>
        <button class="btn btn-sm" data-pr-approve onclick={approve}>Approve</button>
        <button class="btn btn-sm" data-pr-request-changes disabled={data.pr.state !== 'open'} onclick={requestChanges}>Request changes</button>
        <button class="btn btn-sm btn-primary" data-pr-merge onclick={merge}>Complete</button>
      {/if}
    {:else}
      <b>Review</b>
      {#if list?.prs}<span class="text-xs opacity-60">{list.prs.length} open {list.prs.length === 1 ? word : words}</span>{/if}
    {/if}
    <div class="flex-1"></div>
    {#if number == null && list?.forge?.hasToken && !list.forge.error}
      <button class="btn btn-sm btn-primary" data-new-pr-button onclick={() => newPR()}>+ New {word}</button>
    {/if}
    {#if number == null}<button class="btn btn-sm" onclick={toggleInbox}>{showInbox ? 'This repository' : 'Review inbox'}</button>{/if}
    <button class="btn btn-ghost btn-sm btn-square" title="Reload" onclick={() => (number != null ? load() : showInbox ? loadInbox() : loadList())}>⟳</button>
  </div>

  {#if number == null && showInbox}
    <div class="pane-scroll p-3 flex flex-col gap-3 max-w-5xl">
      <p class="text-sm opacity-70">Review requests from recently opened repositories. Refresh to check again.</p>
      {#if inboxError}<ErrorBox message={inboxError} />{/if}
      {@render filters()}
      {#each inbox || [] as group (group.repo.path)}
        <div class="rounded-box border border-base-300 p-3">
          <div class="font-semibold">{group.repo.name}</div>
          {#if group.error}
            <div class="text-warning text-sm">{group.error}</div>
          {:else}
            {#each group.prs.filter((pr) => matchesFilter(pr, group.repo.path, group.repo.name)) as pr (pr.number)}
              <div class="flex flex-wrap gap-2 items-center py-1 text-sm">
                <button class="link text-left" onclick={() => openRepo(group.repo.path, { view: 'review', params: { number: pr.number } })}>{pr.ref} {pr.title}</button>
                {#if pr.author}<span class="opacity-60">· {pr.author}</span>{/if}
                {#if /^https?:\/\//i.test(pr.url || '')}<a class="link opacity-70" href={pr.url} target="_blank" rel="noopener">Open on host ↗</a>{/if}
              </div>
            {:else}<div class="text-sm opacity-60">{group.prs.length ? 'No matching review requests.' : 'No pending review requests.'}</div>{/each}
            {#if group.truncated}<div class="text-warning text-xs">More results may be available on the host.</div>{/if}
          {/if}
        </div>
      {:else}
        {#if !inboxLoading && !inboxError}<Empty text="No recent repositories" />{/if}
      {/each}
      {#if inboxLoading}<Spinner label="Checking recent repositories…" />{/if}
    </div>
  {:else if number == null}
    <!-- All open pull requests -->
    <div class="pane-scroll">
      {#if listError}
        <div class="p-3"><ErrorBox message={listError} /></div>
      {:else if !list}
        <Spinner label="Loading {words}…" />
      {:else if list.forge?.error || !list.forge?.hasToken}
        {@render setupHint(list.forge)}
      {:else}
        <div class="p-3 pb-0 max-w-5xl">
          {@render filters()}
          <button class="btn btn-xs mt-2" onclick={() => showDependencies = !showDependencies}>{showDependencies ? 'List view' : 'Dependency view'}</button>
          {#if showDependencies}<p class="text-xs opacity-60">Inferred from open PR source and target branches; merge parents before children. Ambiguous branch names are not linked.</p>{/if}
        </div>
        <div class="p-3 flex flex-col max-w-5xl" data-pr-list>
          {#each (showDependencies ? dependencies : shown.map((pr) => ({ pr, depth: 0, parent: null, cycle: false }))) as row (row.pr.number)}
            {@const p = row.pr}
            <button class="flex items-center gap-3 px-3 py-2 text-left border-b border-base-300 hover:bg-base-content/5" style:padding-left="{12 + row.depth * 22}px" data-pr={p.number} onclick={() => select(p.number)}>
              {#if showDependencies && row.depth}<span class="opacity-50">└</span>{/if}
              <span class="font-mono text-sm opacity-70 w-14 flex-none">{p.ref}</span>
              <span class="flex-1 min-w-0">
                <span class="flex items-center gap-2">
                  <span class="font-semibold truncate">{p.title}</span>
                  {#if p.state === 'draft'}<Badge kind={STATE_KIND[p.state]}>draft</Badge>{/if}
                  {#if showDependencies && row.cycle}<Badge kind="danger">cyclic dependency</Badge>{/if}
                  {#if p.local}<Badge kind="head" title="You have this branch locally ({p.local})">local</Badge>{/if}
                </span>
                <span class="block text-xs opacity-60 truncate">
                  <span class="font-mono">{p.head}</span> → <span class="font-mono">{p.base}</span>
                  {#if p.author} · {p.author}{/if}
                  {#if p.updated} · <span title={fmtDate(p.updated)}>{relTime(p.updated)}</span>{/if}
                </span>
              </span>
              {#if p.unresolved}
                <span class="badge badge-sm badge-warning badge-soft whitespace-nowrap" title="Unresolved conversations">💬 {p.unresolved}</span>
              {:else if p.unresolved === 0}
                <span class="text-xs opacity-40 whitespace-nowrap" title="No unresolved conversations">💬 0</span>
              {/if}
            </button>
          {:else}
            <Empty text={list.prs.length ? 'No matches' : `No open ${words}`} sub={list.prs.length ? '' : `Open ${words} on ${forgeLabel(list.forge)} show up here.`} />
          {/each}
        </div>
      {/if}
    </div>
  {:else if loading}
    <Spinner />
  {:else if error}
    <div class="p-3 flex flex-col gap-2">
      <ErrorBox message={error} />
      {#if /token|Code hosting|GitHub, GitLab or Azure/.test(error)}
        <div><button class="btn btn-sm" onclick={() => navigate('settings')}>Open Settings → Code hosting</button></div>
      {/if}
    </div>
  {:else if data}
    {#if !data.headMatches}
      <div role="alert" class="alert alert-warning alert-soft rounded-none py-2" data-head-mismatch>
        <span class="flex-1">Your local <b>{data.diffHead}</b> is not the commit the {word} shows ({(data.pr.sha || '').slice(0, 7)}). Comments may sit on slightly different lines until you pull or push.</span>
      </div>
    {/if}
    <SplitPane key="review" initial={320}>
      {#snippet a()}
        <div class="pane-scroll">
          <div class="px-3 py-2 border-b border-base-300 text-xs opacity-70 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span><span class="font-mono">{data.pr.head}</span> → <span class="font-mono">{data.pr.base}</span></span>
            {#if data.pr.author}<span>· {data.pr.author}</span>{/if}
            {#if data.local}
              {#if app.overview?.status.branch.head !== data.local}
                <button class="btn btn-xs" title="Check out your local branch {data.local}" onclick={() => checkout(data.local)}>Check out {data.local}</button>
              {/if}
            {:else if !data.pr.fork}
              <button class="btn btn-xs" title="Create a local branch {data.pr.head} tracking {data.diffHead} and switch to it"
                onclick={async () => (await act('checkoutRemote', { remoteBranch: data.diffHead, localName: data.pr.head }, { success: `Checked out ${data.pr.head}` })) && load()}>Check out locally</button>
            {:else}
              <span>Fork pull request</span>
            {/if}
          </div>
          {#key `${app.repo}:${number}`}
            <ReviewVerification repo={app.repo} {number} head={data.pr.sha} base={data.pr.baseSha} diffHead={data.diffHeadSha} baseMatches={data.baseMatches} forge={data.forge} />
          {/key}
          {#key `${app.repo}:${number}:${data.pr.sha}:${data.pr.baseSha}:${mergeBase}`}
            <ReviewImpactMap repo={app.repo} head={data.pr.sha} base={data.pr.baseSha} {mergeBase}
              headMatches={data.headMatches && data.diffHeadSha === data.pr.sha} baseMatches={data.baseMatches}
              {files} onOpenDiff={showFile} />
          {/key}
          <div class="lrow {active === null ? 'active' : ''}" role="button" tabindex="-1" onclick={showGeneral}>
            <span>💬</span>
            <span class="flex-1">Conversation & other comments</span>
            {#if general.length}<span class="badge badge-sm">{general.length}</span>{/if}
          </div>
          <div class="section-head">Files changed ({files.length}){#if progressKey} · {files.filter((f) => reviewed.includes(f.path)).length} reviewed{/if}</div>
          {#each files as f (f.path)}
            {@const parts = splitPath(f.path)}
            {@const ts = perFile[f.path] || []}
            {@const open = ts.filter((t) => t.resolvable && !t.resolved).length}
            <div class="lrow {active === f.path ? 'active' : ''}" role="button" tabindex="-1" onclick={() => showFile(f.path)}>
              <StatusIcon s={f.status} />
              <span class="flex-1 min-w-0 truncate">{parts.name}<span class="file-dir"> {parts.dir}</span></span>
              {#if reviewed.includes(f.path)}<span class="text-success" title="Reviewed">✓</span>{/if}
              {#if ts.length}<span class="badge badge-xs {open ? 'badge-warning' : 'badge-ghost'}" title="{open} unresolved of {ts.length}">💬 {ts.length}</span>{/if}
              <span class="text-xs"><span class="text-success">+{f.added ?? 0}</span> <span class="text-error">−{f.deleted ?? 0}</span></span>
            </div>
          {:else}
            <div class="text-xs opacity-60 px-3 py-2">No changes between {data.diffBase} and {data.diffHead}</div>
          {/each}
        </div>
      {/snippet}
      {#snippet b()}
        <div class="pane-scroll">
          {#if active}
            <div class="pane-toolbar">
              <b class="truncate">{active}</b><span class="flex-1"></span>
              <button class="btn btn-xs" disabled={!progressKey} title={progressKey ? 'Saved locally for this exact diff' : 'Review progress requires the local diff to match the PR head'} onclick={() => toggleReviewed(active)}>
                {reviewed.includes(active) ? 'Mark unreviewed' : 'Mark reviewed'}
              </button>
            </div>
            <div class="px-3 py-1 text-xs opacity-60">{progressKey ? 'Click a line number to start a conversation.' : 'Line comments require the displayed diff to match the PR head and target. Fetch the branches and reload the review.'}</div>
            {#if /\.(?:[cm]?[jt]sx?)$/i.test(active) && data.headMatches && data.diffHeadSha === data.pr.sha && data.baseMatches && mergeBase}
              {#key `${app.repo}:${data.pr.sha}:${mergeBase}:${active}`}
                <ReviewCodeInsights repo={app.repo} path={active} head={data.pr.sha} base={mergeBase} oldPath={files.find((file) => file.path === active)?.oldPath || null} />
              {/key}
            {/if}
            {#if unplaced.length}
              <div class="p-2 flex flex-col gap-1 border-b border-base-300">
                <div class="text-xs opacity-60">Comments on lines not shown in this diff (the code may have changed):</div>
                {#each unplaced as t (t.id)}<ReviewThread thread={t} {target} showLocation onchange={() => load()} />{/each}
              </div>
            {/if}
            {#if !fileDiff}
              <Spinner />
            {:else if fileDiff.error}
              <ErrorBox message={fileDiff.error} />
            {:else}
              <DiffView diff={fileDiff.diff} opts={{ path: active }} bind:ctl />
            {/if}
          {:else}
            <div class="p-3 flex flex-col gap-2 max-w-3xl">
              {#if draftError}<ErrorBox message={draftError} />{/if}
              <details class="collapse collapse-arrow bg-base-200">
                <summary class="collapse-title text-sm font-semibold">Reviewer handoff</summary>
                <div class="collapse-content flex flex-col gap-2 text-sm">
                  <p class="opacity-70">Ranks active Git contributors by blamed lines in changed files at the target revision. Verify their identity, availability and whether they authored this PR before requesting review.</p>
                  <div><button class="btn btn-sm" disabled={reviewersLoading} onclick={suggestReviewers}>{reviewersLoading ? 'Analyzing…' : 'Suggest reviewers'}</button></div>
                  {#if reviewerError}<ErrorBox message={reviewerError} />{/if}
                  {#if reviewerSuggestions}
                    {#each reviewerSuggestions.people.slice(0, 10) as person (person.id)}
                      <div><b>{person.names.map((p) => p.name).join(' / ')}</b> · {person.lines} attributed lines <span class="opacity-60">({person.members.join(', ')})</span></div>
                    {:else}<p class="opacity-60">No active contributors were found for the analyzed files.</p>{/each}
                    {#if reviewerSuggestions.omitted || reviewerSuggestions.skipped.length}
                      <div class="text-warning">Incomplete: {reviewerSuggestions.omitted} files beyond the 100-file limit; {reviewerSuggestions.skipped.length} files could not be analyzed.
                        {#if reviewerSuggestions.skipped.length}<details><summary>Skipped files</summary>{#each reviewerSuggestions.skipped as file}<div>{file.path}: {file.reason}</div>{/each}</details>{/if}
                      </div>
                    {/if}
                  {/if}
                </div>
              </details>
              {#if drafts.length}
                <details class="collapse collapse-arrow bg-base-200" open>
                  <summary class="collapse-title text-sm font-semibold">Local draft comments ({drafts.length})</summary>
                  <div class="collapse-content flex flex-col gap-2">
                    {#each drafts as draft (draft.id)}
                      <div class="border border-base-300 rounded-box p-2 text-sm">
                        <div class="font-semibold">{draft.kind === 'general' ? 'General comment' : `${draft.path}:${draft.line} (${draft.side})`}{#if draft.sha !== data.pr.sha || draft.baseSha !== data.pr.baseSha} · outdated{/if}</div>
                        <pre class="whitespace-pre-wrap break-words">{draft.body}</pre>
                        <div class="flex gap-2 mt-1">
                          <button class="btn btn-xs" disabled={submittingDrafts} onclick={() => editDraft(draft)}>Edit</button>
                          <button class="btn btn-xs" disabled={submittingDrafts} onclick={() => updateDrafts(drafts.filter((d) => d.id !== draft.id))}>Remove</button>
                        </div>
                      </div>
                    {/each}
                    <div><button class="btn btn-sm btn-primary" disabled={submittingDrafts} onclick={submitDrafts}>Submit drafts</button></div>
                  </div>
                </details>
              {/if}
              <details class="collapse collapse-arrow bg-base-200" open>
                <summary class="collapse-title text-sm font-semibold">Checks and merge readiness</summary>
                <div class="collapse-content text-sm flex flex-col gap-1">
                  {#if ciError}
                    <ErrorBox message={ciError} />
                  {:else if !ci}
                    <span class="opacity-60">Loading checks…</span>
                  {:else}
                    {#each ci.blockers as blocker}<div class="text-warning">{blocker}</div>{/each}
                    {#each ci.warnings as warning}<div class="text-warning">Unavailable: {warning}</div>{/each}
                    {#each ci.checks as check}
                      <div>
                        {#if /^https?:\/\//i.test(check.url || '')}<a class="link" href={check.url} target="_blank" rel="noopener">{check.name} ↗</a>{:else}{check.name}{/if}
                        — {check.status || 'unknown'}{check.required === true ? ' (required)' : check.required === false ? ' (optional)' : ''}
                        {#if check.source}<button class="btn btn-xs" onclick={() => showCheckLog(check)}>View log</button>{/if}
                        {#each check.details || [] as detail}<div class="text-error text-xs">{detail}</div>{/each}
                      </div>
                    {:else}<span class="opacity-60">No checks reported.</span>{/each}
                  {/if}
                </div>
              </details>
              {#if data.pr.body?.trim()}
                <details class="collapse collapse-arrow bg-base-200">
                  <summary class="collapse-title text-sm font-semibold">Description</summary>
                  <div class="collapse-content whitespace-pre-wrap text-sm">{data.pr.body}</div>
                </details>
              {/if}
              {#each general as t (t.id)}
                <ReviewThread thread={t} {target} showLocation onchange={() => load()} />
              {:else}
                <Empty text="No general comments yet" />
              {/each}
              <div class="flex flex-col gap-1 mt-2">
                {#if templateError}<ErrorBox message={templateError} /><button class="btn btn-xs" onclick={loadTemplates}>Reload templates</button>{/if}
                <div class="flex flex-wrap gap-2">
                  <select class="select select-sm" aria-label="Shared review template" bind:value={selectedTemplate} disabled={!templates || !!templateError}>
                    <option value="">Choose shared template</option>
                    {#each templates?.items || [] as template (template.name)}<option value={template.name}>{template.name}</option>{/each}
                  </select>
                  <button class="btn btn-sm" disabled={!selectedTemplate || !!templateError} onclick={() => { const item = templates.items.find((t) => t.name === selectedTemplate); if (item) newComment = [newComment, item.body].filter(Boolean).join('\n\n'); }}>Insert</button>
                  <button class="btn btn-sm" disabled={!templates || !!templateError} onclick={saveTemplate}>Save template</button>
                  <button class="btn btn-sm" disabled={!selectedTemplate || !!templateError} onclick={deleteTemplate}>Delete template</button>
                </div>
                <textarea class="textarea w-full" rows="3" aria-label="Comment on {data.pr.ref}" placeholder="Add a comment to {data.pr.ref}…" bind:value={newComment} bind:this={commentInput}
                  onkeydown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && comment()}></textarea>
                <div class="flex gap-2"><button class="btn btn-sm btn-primary" disabled={!newComment.trim() || postingComment} onclick={comment}>{postingComment ? 'Posting…' : 'Post comment'}</button><button class="btn btn-sm" disabled={!newComment.trim() || !data.pr.sha || postingComment} onclick={draftGeneralComment}>Save draft</button></div>
              </div>
              <p class="text-xs opacity-60">Line comments appear inside each file's changes. Click a line number to start a conversation.</p>
            </div>
          {/if}
        </div>
      {/snippet}
    </SplitPane>
  {/if}
</div>
