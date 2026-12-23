<script>
  import { onMount } from 'svelte';
  import { api, act, blobUrl } from '../lib/api.js';
  import { app, useRefresh } from '../lib/state.svelte.js';
  import { navigate } from '../lib/router.svelte.js';
  import { contextMenu, copyText, confirmDialog, formDialog, modal, toast } from '../lib/ui.svelte.js';
  import { esc, relTime, fmtDate, fmtBytes } from '../lib/format.js';
  import { refNames } from '../lib/actions.js';
  import { highlightCode, highlightLines } from '../lib/syntax.js';
  import { isCodeTrusted, trustCode } from '../lib/code-trust.js';
  import { cachedInspection } from '../lib/inspection-cache.js';
  import { loadKnowledgePreferences, groupContributors } from '../lib/knowledge.js';
  import SplitPane from '../components/SplitPane.svelte';
  import Toggle from '../components/Toggle.svelte';
  import Badge from '../components/Badge.svelte';
  import ContentView from '../components/ContentView.svelte';
  import Spinner from '../components/Spinner.svelte';
  import Empty from '../components/Empty.svelte';
  import ErrorBox from '../components/ErrorBox.svelte';
  import CodeKnowledge from '../components/CodeKnowledge.svelte';
  import Investigations from '../components/Investigations.svelte';
  import StackTrace from '../components/StackTrace.svelte';
  import CodeInsights from '../components/CodeInsights.svelte';
  import WasiRepoScan from '../components/WasiRepoScan.svelte';

  let { params } = $props();
  const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

  let rev = $state(params.rev || 'HEAD');
  let revInput = $state(rev);
  let resolvedRev = $state(rev);
  let selected = $state(params.path || null);
  let blame = $state(params.blame === '1');
  let blameIgnoreWs = $state(false);
  let blameCopies = $state(false);
  let blameIgnoreRevs = $state(false);
  let query = $state('');
  let files = $state.raw(null);
  let treeError = $state(null);
  let expanded = $state(new Set(initialExpanded(params.path)));
  let view = $state.raw(null); // { loading | error | image | binary | content | blameHtml ... }
  let highlight = params.line ? +params.line : null;
  let knowledgePath = $state(null);
  let symbol = $state(null);
  let references = $state.raw(null);
  let referencesError = $state(null);
  let referencesLoading = $state(false);
  let trustedForReferences = isCodeTrusted(app.repo);
  let referencesRequest = 0;
  let operation = $state('references');
  let owners = $state.raw(null);
  let ownersError = $state(null);
  let ownersLoading = $state(false);
  let renameApplying = $state(false);
  let inspection = $state.raw(null);
  let inspectionError = $state(null);
  let inspectionLoading = $state(false);
  let inspectionCached = $state(false);
  let inspectionCacheWarning = $state(null);
  let inspectionRequest = 0;
  let coverage = $state.raw(null);
  let coverageError = $state(null);
  let coverageLoading = $state(false);
  let coverageRequest = 0;
  let trustDeclined = false;
  let trustPromise = null;
  let workspaceQuery = $state('');
  let contentRoot = $state();
  let hover = $state.raw(null);
  let hoverRequest = 0;
  let hoverPending = false;
  let hoverCache = new Map();
  const operationLabels = { references: 'references', definition: 'definitions', implementation: 'implementations', callers: 'callers', callees: 'callees', impact: 'affected callers', tests: 'potential test references' };

  function initialExpanded(p) {
    if (!p) return [];
    const parts = p.split('/');
    return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
  }

  function buildTree(paths) {
    const root = { name: '', path: '', dirs: new Map(), files: [] };
    for (const p of paths) {
      const parts = p.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { name: parts[i], path: parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [] });
        node = node.dirs.get(parts[i]);
      }
      node.files.push(p);
    }
    return root;
  }

  const tree = $derived(files ? buildTree(files) : null);
  const matches = $derived(files && query.trim() ? files.filter((f) => f.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 500) : null);
  const sortedDirs = (n) => [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));

  let treeRequest = 0;
  async function loadFiles(preserveAnalysis = false) {
    const requestedRev = rev;
    const my = ++treeRequest;
    treeError = null;
    try {
      const result = await api('listFiles', { rev: requestedRev });
      if (my !== treeRequest || rev !== requestedRev) return;
      resolvedRev = result.revision || requestedRev;
      files = result.files;
      if (selected) openFile(selected, preserveAnalysis);
    } catch (err) {
      if (my !== treeRequest || rev !== requestedRev) return;
      treeError = err.message;
      files = [];
      if (selected) view = { error: err.message };
    }
  }

  function changeRev() {
    rev = revInput.trim() || 'HEAD';
    if (rev !== 'WORKTREE' && operation === 'rename') operation = 'references';
    clearAnalysis();
    req++;
    if (selected) view = { loading: true };
    files = null;
    loadFiles();
  }

  function toggleDir(p) {
    const next = new Set(expanded);
    next.has(p) ? next.delete(p) : next.add(p);
    expanded = next;
  }

  let req = 0;
  function clearAnalysis() {
    symbol = null;
    dismissAnalysis();
    inspectionRequest++;
    inspection = null;
    inspectionError = null;
    inspectionLoading = false;
    inspectionCached = false;
    inspectionCacheWarning = null;
    coverage = null;
    coverageError = null;
    coverageLoading = false;
    coverageRequest++;
    hoverRequest++;
    hover = null;
    hoverCache = new Map();
  }

  function dismissAnalysis() {
    references = null;
    referencesError = null;
    owners = null;
    ownersError = null;
    ownersLoading = false;
    referencesRequest++;
    referencesLoading = false;
  }

  async function openFile(f, preserveAnalysis = false) {
    const preserve = preserveAnalysis && f === selected && !blame && knowledgePath === null && view?.content != null;
    const previous = preserve ? view.content : null;
    knowledgePath = null;
    if (!preserve) clearAnalysis();
    selected = f;
    const my = ++req;
    if (IMAGE_RE.test(f)) return (view = { image: blobUrl(resolvedRev, f) });
    if (!preserve) view = { loading: true };
    try {
      if (blame) {
        const r = await api('blame', { rev: resolvedRev, path: f, ignoreWs: blameIgnoreWs, detectCopies: blameCopies, ignoreRevs: blameIgnoreRevs });
        if (my === req) view = { blameHtml: blameHtml(r) };
      } else {
        const r = await api('fileAt', { rev: resolvedRev, path: f });
        if (my !== req) return;
        if (preserve && r.content === previous && !r.binary && !r.lfs && !r.tooLarge && !r.missing) return;
        if (preserve) clearAnalysis();
        if (r.lfs) view = { message: `Large file stored in Git LFS (${fmtBytes(r.lfs.size)})`, sub: r.lfs.oid ? `Only a pointer is kept in git (oid ${r.lfs.oid.slice(0, 12)}…). Open Submodules & LFS to download large files.` : '' };
        else if (r.binary) view = { message: `Binary file (${r.size} bytes)` };
        else if (r.tooLarge) view = { message: `File too large to display (${r.size} bytes)` };
        else if (r.missing) view = { message: 'File does not exist at this revision' };
        else {
          view = { content: r.content };
          if (supportedFile(f)) inspectFile(f, r.content, resolvedRev);
        }
      }
    } catch (err) {
      if (my === req) {
        if (preserve) clearAnalysis();
        view = { error: err.message };
      }
    }
  }

  function supportedFile(file) {
    return /\.(?:[cm]?[jt]sx?|py|cs)$/i.test(file)
      || /\.component\.html$/i.test(file)
      || /\.html$/i.test(file) && (files || []).some((name) => /(^|\/)angular\.json$/i.test(name));
  }

  async function ensureTrust(automatic = false) {
    if (trustedForReferences) return true;
    if (automatic && trustDeclined) return false;
    if (!trustPromise) {
      const repo = app.repo;
      trustPromise = confirmDialog('Analyze this repository?', 'Language servers read project files and may run project tooling. Historical Angular analysis links your installed dependencies into the snapshot, where tooling can access or modify them. Only continue if you trust this repository.', { confirmLabel: 'Analyze' })
        .then((trusted) => {
          trustedForReferences = !!trusted && app.repo === repo;
          if (trustedForReferences) trustCode(repo);
          trustDeclined = !trustedForReferences;
          return trustedForReferences;
        })
        .finally(() => { trustPromise = null; });
    }
    return trustPromise;
  }

  async function inspectFile(file, content, revision, force = false) {
    const my = ++inspectionRequest;
    inspectionLoading = true;
    inspectionError = null;
    inspectionCacheWarning = null;
    try {
      if (!(await ensureTrust(!force))) return;
      if (my !== inspectionRequest || selected !== file || resolvedRev !== revision || view?.content !== content) return;
      const repo = app.repo;
      const result = await cachedInspection({
        storage: sessionStorage, repo, revision, path: file, content, force,
        load: () => api('symbolReferences', { path: file, rev: revision, content, operation: 'inspect' }, { repo }),
      });
      if (my === inspectionRequest && app.repo === repo) {
        inspection = result.result;
        inspectionCached = result.cached;
        inspectionCacheWarning = result.warning;
      }
    } catch (err) {
      if (my === inspectionRequest) inspectionError = err.message;
    } finally {
      if (my === inspectionRequest) inspectionLoading = false;
    }
  }

  function goToLine(line) {
    const rows = [...(contentRoot?.querySelectorAll('.content-table tr') || [])];
    const row = rows.find((item) => Number(item.querySelector('td.ln')?.textContent) === line);
    if (!row) return;
    contentRoot.querySelector('.content-table tr.hl')?.classList.remove('hl');
    row.classList.add('hl');
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  async function showHover(point) {
    const my = ++hoverRequest;
    if (!point) { hover = null; return; }
    if (!trustedForReferences || !selected || view?.content == null) return;
    if (hoverPending) return;
    const file = selected;
    const revision = resolvedRev;
    const content = view.content;
    const key = `${point.line}:${point.column}`;
    hover = { ...point, loading: true };
    try {
      let result = hoverCache.get(key);
      if (!result) {
        hoverPending = true;
        result = await api('symbolReferences', { path: file, rev: revision, content, operation: 'hover', line: point.line, column: point.column });
        if (selected === file && resolvedRev === revision && view?.content === content) hoverCache.set(key, result);
      }
      if (my === hoverRequest && selected === file && resolvedRev === revision) hover = result.text ? { ...point, text: result.text } : null;
    } catch (err) {
      if (my === hoverRequest) hover = { ...point, error: err.message };
    } finally {
      hoverPending = false;
    }
  }

  async function searchWorkspace() {
    const query = workspaceQuery.trim();
    if (!query || !selected || view?.content == null || referencesLoading) return;
    const file = selected;
    const revision = resolvedRev;
    const content = view.content;
    if (!(await ensureTrust())) return;
    if (selected !== file || resolvedRev !== revision || view?.content !== content) return;
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('symbolReferences', { path: file, rev: revision, content, operation: 'workspace', query });
      if (my === referencesRequest) references = { ...result, query };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function loadCoverage() {
    if (!selected || view?.content == null || coverageLoading) return;
    const file = selected;
    const content = view.content;
    const revision = resolvedRev;
    const values = await formDialog('Load line coverage', [{ name: 'report', label: 'LCOV report path', value: 'coverage/lcov.info' }], {
      confirmLabel: 'Load',
      intro: 'The local source must match the displayed file. Coverage reports may be stale; report source paths must be relative to the repository root or absolute paths inside it.',
      validate: (v) => v.report.trim() ? null : 'Enter a report path',
    });
    if (!values) return;
    if (selected !== file || resolvedRev !== revision || view?.content !== content) { coverageError = 'The file changed; load coverage again.'; return; }
    const my = ++coverageRequest;
    coverageLoading = true;
    coverageError = null;
    coverage = null;
    try {
      const result = await api('fileCoverage', { path: file, content, report: values.report.trim() });
      if (my === coverageRequest) coverage = result.lines;
    } catch (err) {
      if (my === coverageRequest) coverageError = err.message;
    } finally {
      if (my === coverageRequest) coverageLoading = false;
    }
  }

  async function loadProjectInfo(action) {
    if (!selected || view?.content == null || referencesLoading) return;
    const file = selected;
    const revision = resolvedRev;
    const content = view.content;
    const repo = app.repo;
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api(action, { path: file, rev: revision, content }, { repo });
      if (my === referencesRequest && app.repo === repo) references = { ...result, operation: action };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function runTests(testPath = '') {
    if (rev !== 'WORKTREE' || referencesLoading) return;
    const repo = app.repo;
    let previous = '';
    try { previous = sessionStorage.getItem(`test-command:${repo}`) || ''; }
    catch (err) { toast(`Could not read the saved test command: ${err.message}`, 'warn'); }
    const values = await formDialog('Run project tests', [{ name: 'command', label: 'Command', value: previous }], {
      confirmLabel: 'Continue',
      intro: `Enter the complete command to run in the repository working tree.${testPath ? ` Related test: ${testPath}` : ''}\nThe command can execute arbitrary code and change files. Specify a test path in the command if your runner supports it.`,
      validate: (v) => v.command.trim() ? null : 'Enter a command',
    });
    if (!values) return;
    const command = values.command.trim();
    if (!(await confirmDialog('Run this command?', `Repository: ${repo}\n\n${command}\n\nThis executes project code and can modify files. It runs in the working tree, not the displayed historical revision.`, { confirmLabel: 'Run command', danger: true }))) return;
    if (app.repo !== repo || rev !== 'WORKTREE') { referencesError = 'The repository or revision changed; try again.'; return; }
    try { sessionStorage.setItem(`test-command:${repo}`, command); }
    catch (err) { toast(`Could not save the test command for this tab: ${err.message}`, 'warn'); }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('runProjectTests', { command }, { repo });
      if (my === referencesRequest && app.repo === repo) references = { operation: 'test-run', command, ...result };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function checkAccessibility() {
    if (rev !== 'WORKTREE' || !selected || view?.content == null || referencesLoading) return;
    const repo = app.repo;
    const file = selected;
    const content = view.content;
    if (!(await ensureTrust())) return;
    if (!(await confirmDialog('Run project accessibility lint?', `ESLint and its project configuration can execute code and change files. Run the installed project tooling on ${file}?`, { confirmLabel: 'Run lint', danger: true }))) return;
    if (app.repo !== repo || rev !== 'WORKTREE' || selected !== file || view?.content !== content) {
      referencesError = 'The file changed; reopen it and retry.';
      return;
    }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('angularAccessibility', { path: file, content }, { repo });
      if (my === referencesRequest && app.repo === repo) references = { operation: 'accessibility', ...result };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function showHistory() {
    if (!symbol || !inspection || referencesLoading) return;
    const item = inspection.symbols.filter((s) => (s.kind === 6 || s.kind === 12) && s.line <= symbol.line && s.endLine >= symbol.line)
      .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line))[0];
    if (!item) { referencesError = 'Select a method or function with an outline to view its history.'; return; }
    const my = ++referencesRequest;
    const file = selected;
    const revision = resolvedRev;
    const content = view.content;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('symbolHistory', { path: file, rev: revision, content, start: item.line, end: Math.max(item.line, item.endLine - (item.endColumn === 1 ? 1 : 0)) });
      if (my === referencesRequest) references = { ...result, operation: 'history', symbol: item.name };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function compareSymbol() {
    if (!symbol || !inspection || referencesLoading) return;
    const item = inspection.symbols.filter((s) => (s.kind === 6 || s.kind === 12) && s.line <= symbol.line && s.endLine >= symbol.line)
      .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line))[0];
    if (!item) { referencesError = 'Select a method or function with an outline to compare it.'; return; }
    const file = selected;
    const revision = resolvedRev;
    const content = view.content;
    const values = await formDialog('Compare symbol', [{ name: 'base', label: 'Other revision', value: 'HEAD' }], {
      confirmLabel: 'Compare',
      intro: 'Matches the same symbol name and container in the same file. Renamed or moved symbols are not followed.',
      validate: (v) => v.base.trim() ? null : 'Enter a revision',
    });
    if (!values) return;
    if (selected !== file || resolvedRev !== revision || view?.content !== content) {
      referencesError = 'The file changed; select the symbol again.';
      return;
    }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const base = values.base.trim();
      const other = await api('fileAt', { rev: base, path: file });
      if (other.content == null) throw new Error('The file is unavailable as text at the other revision');
      const outline = await api('symbolReferences', { rev: base, path: file, content: other.content, operation: 'outline' });
      const matches = outline.symbols.filter((s) => s.kind === item.kind && s.name === item.name && s.container === item.container);
      if (outline.truncated) throw new Error('The other revision’s outline is truncated; the match cannot be verified');
      if (matches.length !== 1) throw new Error(matches.length ? 'More than one matching symbol exists in the other revision' : 'No matching symbol was found in the other revision');
      const slice = (text, s) => text.split('\n').slice(s.line - 1, s.endLine - (s.endColumn === 1 ? 1 : 0)).join('\n');
      if (my === referencesRequest) references = {
        operation: 'compare-symbol', symbol: item.name, base, current: revision,
        before: slice(other.content, matches[0]), after: slice(content, item),
      };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  function selectCount(item) {
    symbol = { line: item.line, column: item.column, value: item.name };
    operation = 'references';
    findReferences();
  }

  async function findReferences() {
    if (!symbol || view?.content == null || referencesLoading) return;
    const current = symbol;
    const file = selected;
    const content = view.content;
    const action = operation;
    const revision = resolvedRev;
    const selectedRev = rev;
    if (!(await ensureTrust())) return;
    let newName;
    if (action === 'rename') {
      const values = await formDialog('Preview symbol rename', [{ name: 'newName', label: 'New name', value: current.value }], {
        confirmLabel: 'Preview',
        validate: (v) => v.newName && !/\s/.test(v.newName) ? null : 'Enter a name without whitespace',
      });
      if (!values) return;
      newName = values.newName;
    }
    if (selected !== file || rev !== selectedRev || resolvedRev !== revision || view?.content !== content) {
      referencesError = 'The file changed; select the symbol again.';
      return;
    }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    owners = null;
    ownersError = null;
    try {
      const result = await api('symbolReferences', { path: file, rev: revision, line: current.line, column: current.column, content, operation: action, newName });
      if (my === referencesRequest && rev === selectedRev && resolvedRev === revision) references = { ...result, symbol: current.value };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  async function applyRename() {
    if (!references?.previewId || renameApplying) return;
    const preview = references;
    if (!(await confirmDialog('Apply rename?', `Apply the displayed changes to ${preview.files.length} file(s)? Files are checked for changes before writing.`, { confirmLabel: 'Apply rename', danger: true }))) return;
    renameApplying = true;
    try {
      const result = await api('applySymbolRename', { previewId: preview.previewId });
      toast(`Renamed in ${result.files.length} file(s)`, 'success');
      await openFile(selected);
    } catch (err) {
      referencesError = `${err.message}. Create a new preview before retrying.`;
      references = null;
    } finally {
      renameApplying = false;
    }
  }

  async function loadOwners() {
    if (!references || ownersLoading) return;
    const my = referencesRequest;
    const paths = [...new Set([selected, ...references.references.map((item) => item.path)])];
    const revision = references.revision || 'HEAD';
    ownersLoading = true;
    ownersError = null;
    try {
      const prefs = loadKnowledgePreferences(localStorage, app.repo);
      const result = await api('reviewKnowledge', { rev: revision, paths });
      if (my === referencesRequest) owners = { ...result, people: groupContributors(result.contributors, prefs.aliases, prefs.inactive) };
    } catch (err) {
      if (my === referencesRequest) ownersError = err.message;
    } finally {
      if (my === referencesRequest) ownersLoading = false;
    }
  }

  async function compareApi() {
    if (!selected || view?.content == null || referencesLoading) return;
    const file = selected;
    const content = view.content;
    const revision = resolvedRev;
    const selectedRev = rev;
    const values = await formDialog('Compare public API', [{ name: 'base', label: 'Baseline revision', value: 'HEAD' }], {
      confirmLabel: 'Compare',
      intro: 'Compare explicit TypeScript function and public method signatures in this file.',
      validate: (v) => v.base.trim() ? null : 'Enter a baseline revision',
    });
    if (!values) return;
    if (selected !== file || rev !== selectedRev || resolvedRev !== revision || view?.content !== content) {
      referencesError = 'The file changed; reopen it and compare again.';
      return;
    }
    const my = ++referencesRequest;
    referencesLoading = true;
    referencesError = null;
    references = null;
    try {
      const result = await api('apiChanges', { path: file, content, rev: revision, base: values.base.trim() });
      if (my === referencesRequest && rev === selectedRev && resolvedRev === revision) references = { ...result, operation: 'api' };
    } catch (err) {
      if (my === referencesRequest) referencesError = err.message;
    } finally {
      if (my === referencesRequest) referencesLoading = false;
    }
  }

  function blameHtml(r) {
    const code = highlightLines(r.lines.map((line) => line.text).join('\n'), selected);
    const times = Object.values(r.commits).map((c) => c.time || 0);
    const min = Math.min(...times);
    const max = Math.max(...times);
    let prev = null;
    return r.lines.map((l, index) => {
      const c = r.commits[l.sha];
      const origin = `${l.sha}:${l.filename || ''}`;
      const first = origin !== prev;
      prev = origin;
      const age = max > min ? (c.time - min) / (max - min) : 1;
      const uncommitted = /^0+$/.test(l.sha);
      const when = c.time ? new Date(c.time * 1000).toISOString() : '';
      const info = first
        ? `<span class="b-sha" data-sha="${l.sha}">${uncommitted ? 'uncommitted' : l.sha.slice(0, 7)}</span> <span>${esc(c.author || '')}</span> <span class="opacity-50">${when ? esc(relTime(when)) : ''}</span>${l.filename && l.filename !== selected ? ` <span class="opacity-70">${esc(l.filename)}:${l.origLine}</span>` : ''}`
        : '';
      const title = uncommitted ? 'Not committed yet' : `${c.summary || ''}\n${c.author} — ${when ? fmtDate(when) : ''}\nOrigin: ${l.filename || selected}:${l.origLine}`;
      return `<tr class="${first ? 'b-first' : ''}"><td class="blame-info" title="${esc(title)}" style="--age:${age.toFixed(2)}">${info}</td><td class="ln">${l.line}</td><td class="code">${code[index] || ' '}</td></tr>`;
    }).join('');
  }

  function onBlameClick(e) {
    const s = e.target.closest('.b-sha');
    if (s && !/^0+$/.test(s.dataset.sha)) navigate('history', { sha: s.dataset.sha, ref: rev === 'WORKTREE' ? 'HEAD' : rev });
  }

  function fileMenu(e, f) {
    contextMenu(e, [
      { label: 'File history / play back', onClick: () => navigate('filehistory', { path: f, ref: rev === 'WORKTREE' ? undefined : rev }) },
      { label: 'Blame', onClick: () => { blame = true; openFile(f); } },
      { label: 'Code knowledge', onClick: () => { selected = f; knowledgePath = f; } },
      { label: 'Commits touching this file', onClick: () => navigate('history', { path: f }) },
      { label: 'Copy path', onClick: () => copyText(f) },
      rev === 'WORKTREE' ? { label: 'Open file', onClick: () => act('reveal', { path: f }, { refresh: false }) } : null,
    ]);
  }

  function dirMenu(e, d) {
    contextMenu(e, [
      { label: 'History of this folder', onClick: () => navigate('history', { path: d.path }) },
      { label: 'Code knowledge', onClick: () => { selected = null; knowledgePath = d.path; } },
      { label: 'Copy path', onClick: () => copyText(d.path) },
    ]);
  }

  onMount(loadFiles);
  useRefresh(() => { if (rev === 'WORKTREE') loadFiles(true); });
</script>

{#snippet fileItem(f, depth, full)}
  <div class="tree-item {f === selected ? 'active' : ''}" role="button" tabindex="-1" style:padding-left="{22 + depth * 14}px" title={f}
    onclick={() => openFile(f)} oncontextmenu={(e) => fileMenu(e, f)}>
    {full ? f : f.slice(f.lastIndexOf('/') + 1)}
  </div>
{/snippet}

{#snippet node(n, depth)}
  {#each sortedDirs(n) as d (d.path)}
    <div class="tree-item" role="button" tabindex="-1" style:padding-left="{8 + depth * 14}px" onclick={() => toggleDir(d.path)} oncontextmenu={(e) => dirMenu(e, d)}>
      <span class="inline-block w-3 opacity-50">{expanded.has(d.path) ? '▾' : '▸'}</span> 📁 {d.name}
      <button class="btn btn-ghost btn-xs ml-auto" title="Code knowledge for {d.path}" onclick={(e) => { e.stopPropagation(); selected = null; knowledgePath = d.path; }}>Knowledge</button>
    </div>
    {#if expanded.has(d.path)}{@render node(d, depth + 1)}{/if}
  {/each}
  {#each [...n.files].sort((a, b) => a.localeCompare(b)) as f (f)}{@render fileItem(f, depth, false)}{/each}
{/snippet}

{#snippet routeItems(routes, revision)}
  <ul class="pl-4 border-l border-base-300">
    {#each routes as route, i (i)}
      <li class="my-1">
        <button class="link text-left font-semibold" onclick={() => navigate('files', { rev: revision, path: route.path, line: route.line })}>{route.routePath || '(empty path)'}</button>
        {#if route.redirect} → {route.redirect}{/if}
        {#if route.component}
          <span> — component: </span>
          {#if route.component.path}<button class="link" onclick={() => navigate('files', { rev: revision, path: route.component.path, line: route.component.line })}>{route.component.label}</button>{:else}{route.component.label}{/if}
        {/if}
        {#each route.guards as guard}
          <span> — {guard.kind}: </span>
          {#if guard.path}<button class="link" onclick={() => navigate('files', { rev: revision, path: guard.path, line: guard.line })}>{guard.label}</button>{:else}{guard.label}{/if}
        {/each}
        {#if route.lazy}<div class="opacity-70 break-all">Lazy: {route.lazy}</div>{/if}
        {#if route.children.length}{@render routeItems(route.children, revision)}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

<SplitPane key="files" initial={320}>
  {#snippet a()}
    <div class="pane">
      <div class="pane-toolbar">
        <input class="input input-xs w-36" list="files-revs" title="Revision (branch, tag, SHA, or WORKTREE)" bind:value={revInput} onchange={changeRev} />
        <datalist id="files-revs"><option value="WORKTREE"></option><option value="HEAD"></option>{#each refNames() as n (n)}<option value={n}></option>{/each}</datalist>
        <input type="search" class="input input-xs flex-1" placeholder="Find file…" bind:value={query} />
        <button class="btn btn-xs" onclick={() => modal({ title: 'Investigations', wide: true, component: Investigations, props: { path: selected, revision: resolvedRev, line: symbol?.line || highlight, symbol: symbol?.value }, actions: [{ label: 'Close', primary: true }] })}>Investigations</button>
        <button class="btn btn-xs" onclick={() => modal({ title: 'Stack trace', wide: true, component: StackTrace, props: { revision: resolvedRev }, actions: [{ label: 'Close', primary: true }] })}>Stack trace</button>
        <button class="btn btn-xs" disabled={!files || !!treeError} onclick={() => modal({ title: 'WASI repository scan', wide: true, component: WasiRepoScan, props: { repo: app.repo, revision: resolvedRev }, actions: [{ label: 'Close', primary: true }] })}>WASI scan</button>
        <button class="btn btn-xs" title="Knowledge for the whole repository" onclick={() => { selected = null; knowledgePath = ''; }}>Knowledge</button>
      </div>
      <div class="pane-scroll py-1 text-[12.5px]">
        {#if treeError}
          <ErrorBox message={treeError} />
        {:else if !files}
          <Spinner />
        {:else if matches}
          {#each matches as f (f)}{@render fileItem(f, 0, true)}{:else}<Empty text="No files match" />{/each}
        {:else if !files.length}
          <Empty text="No files" />
        {:else}
          {@render node(tree, 0)}
        {/if}
      </div>
    </div>
  {/snippet}
  {#snippet b()}
    <div class="pane">
      <div class="pane-toolbar flex-wrap">
        {#if knowledgePath !== null}
          <b class="truncate">Knowledge: {knowledgePath || 'repository'}</b><span class="flex-1"></span>
          {#if selected}<button class="btn btn-xs" onclick={() => openFile(selected)}>Back to file</button>{/if}
        {:else if selected}
          <b class="min-w-0 truncate">{selected}</b>
          <Badge>{rev}</Badge>
          <div class="flex-1"></div>
          <Toggle label="Blame" bind:checked={blame} onchange={() => openFile(selected)} />
          {#if blame}
            <Toggle label="Ignore whitespace" bind:checked={blameIgnoreWs} onchange={() => openFile(selected)} />
            <Toggle label="Find copies" bind:checked={blameCopies} onchange={() => openFile(selected)} />
            <Toggle label="Ignore listed commits" bind:checked={blameIgnoreRevs} onchange={() => openFile(selected)} />
          {/if}
          {#if view?.content != null && !blame}
            <select class="select select-xs" aria-label="Code intelligence action" bind:value={operation} disabled={referencesLoading}>
              <option value="references">References</option>
              <option value="definition">Go to definition</option>
              <option value="implementation">Find implementations</option>
              <option value="callers">Callers</option>
              <option value="callees">Callees</option>
              <option value="impact">Change impact</option>
              <option value="graph">Call graph</option>
              <option value="tests">Relevant tests</option>
              {#if rev === 'WORKTREE'}<option value="rename">Rename preview</option>{/if}
            </select>
            <button class="btn btn-xs" disabled={!symbol || referencesLoading} title="Select a symbol in the file first" onclick={findReferences}>{referencesLoading ? 'Analyzing…' : 'Analyze symbol'}</button>
            <button class="btn btn-xs" disabled={!symbol || !inspection || referencesLoading} title="Track the selected method or function through Git history" onclick={showHistory}>Symbol history</button>
            <button class="btn btn-xs" disabled={!symbol || !inspection || referencesLoading} title="Compare this symbol with another revision" onclick={compareSymbol}>Compare symbol</button>
            <button class="btn btn-xs" disabled={referencesLoading || !/\.(ts|tsx)$/i.test(selected)} title="Compare explicit public TypeScript signatures against a revision" onclick={compareApi}>API changes</button>
            {#if /\.(?:[cm]?[jt]sx?)$/i.test(selected)}<button class="btn btn-xs" disabled={referencesLoading} onclick={() => loadProjectInfo('dependencyGraph')}>Dependencies</button>{/if}
            {#if /\.(?:[cm]?ts|html)$/i.test(selected)}<button class="btn btn-xs" disabled={referencesLoading} onclick={() => loadProjectInfo('angularExplorer')}>Angular explorer</button>{/if}
            {#if /\.(?:[cm]?ts|tsx)$/i.test(selected)}<button class="btn btn-xs" disabled={referencesLoading} onclick={() => loadProjectInfo('angularRoutes')}>Angular routes</button>{/if}
            {#if /(^|\/)package\.json$/i.test(selected)}<button class="btn btn-xs" disabled={referencesLoading} onclick={() => loadProjectInfo('packageVersions')}>Package versions</button>{/if}
            <button class="btn btn-xs" disabled={coverageLoading} onclick={loadCoverage}>{coverageLoading ? 'Loading coverage…' : 'Load coverage'}</button>
            {#if coverage}<button class="btn btn-xs" onclick={() => coverage = null}>Hide coverage</button>{/if}
            {#if rev === 'WORKTREE'}
              <button class="btn btn-xs" disabled={referencesLoading} onclick={() => runTests()}>Run tests</button>
              {#if /\.(html|ts)$/i.test(selected)}<button class="btn btn-xs" disabled={referencesLoading} onclick={checkAccessibility}>Accessibility lint</button>{/if}
            {/if}
          {/if}
          <button class="btn btn-xs" onclick={() => knowledgePath = selected}>Knowledge</button>
          <button class="btn btn-xs btn-soft btn-primary" onclick={() => navigate('filehistory', { path: selected, ref: rev === 'WORKTREE' ? undefined : rev })}>▶ Play history</button>
          <button class="btn btn-xs" onclick={() => navigate('history', { path: selected })}>Commits</button>
          <button class="btn btn-ghost btn-xs" title="Copy path" onclick={() => copyText(selected)}>⧉</button>
        {/if}
      </div>
      <div class="pane-scroll">
        {#if knowledgePath !== null}
          {#key `${rev}:${knowledgePath}`}<CodeKnowledge path={knowledgePath} {rev} onOpen={openFile} />{/key}
        {:else if !view}
          <Empty text="Select a file" />
        {:else if view.loading}
          <Spinner />
        {:else if view.error}
          <ErrorBox message={view.error} />
        {:else if view.message}
          <Empty text={view.message} sub={view.sub} />
        {:else if view.image}
          <div class="p-4 text-center"><img class="checker inline-block max-w-full max-h-[75vh] border border-base-300 rounded" src={view.image} alt={selected} /></div>
        {:else if view.blameHtml != null}
          <div class="diffview diff-single blame" role="presentation" onclick={onBlameClick}>
            <table class="diff-table">{@html view.blameHtml}</table>
          </div>
        {:else}
          {#if view.content != null}
            {#if /\.(?:[cm]?[jt]sx?)$/i.test(selected)}
              {#key `${app.repo}:${resolvedRev}:${selected}:${view.content}`}
                <CodeInsights path={selected} content={view.content} revision={resolvedRev} repo={app.repo} />
              {/key}
            {/if}
            {#if coverageError}<div class="p-2"><ErrorBox message={coverageError} /></div>{/if}
            {#if coverage}<p class="p-2 text-xs">LCOV line coverage: green = covered, red = uncovered. The report may be stale; unmarked lines have no coverage data.</p>{/if}
            <div class="p-2 text-xs opacity-70">Select a symbol and choose an analysis. {rev === 'WORKTREE' ? 'Results use the working tree.' : 'Results use an isolated snapshot of this revision; rename is available only in the working tree.'} Results depend on the language server's project analysis.</div>
            {#if supportedFile(selected)}
              <div class="px-2 pb-1 text-xs">
                <button class="btn btn-xs" disabled={inspectionLoading} onclick={() => inspectFile(selected, view.content, resolvedRev, true)}>Refresh analysis</button>
                <span class="opacity-70">{inspectionCached ? 'Using cached inspection. ' : ''}Inspections are cached for this browser tab; changes in other project files may require a refresh.</span>
              </div>
            {/if}
            {#if inspectionLoading}<div class="px-2 text-xs opacity-70">Loading outline, reference counts and diagnostics…</div>{/if}
            {#if inspectionError}<div class="p-2"><ErrorBox message={inspectionError} /></div>{/if}
            {#if inspectionCacheWarning}<div class="p-2"><ErrorBox message={inspectionCacheWarning} /></div>{/if}
            {#if inspection}
              <div class="p-2 border-b border-base-300 text-xs">
                {#if inspection.scope}<p class="opacity-70">{inspection.scope}</p>{/if}
                {#if !inspection.outlineAvailable}<p class="opacity-70">This language server does not provide an outline or inline reference counts.</p>
                {:else if !inspection.countsAvailable}<p class="opacity-70">This language server does not provide inline reference counts.</p>{/if}
                {#if inspection.countsTruncated}<p class="opacity-70">Inline counts are limited to the first 40 methods and functions.</p>{/if}
                {#if inspection.outlineAvailable}<details><summary class="cursor-pointer">Outline ({inspection.symbols.length}{inspection.truncated ? '+' : ''})</summary>
                  <ul class="max-h-48 overflow-auto">{#each inspection.symbols as item, i (i)}<li><button class="link text-left" onclick={() => goToLine(item.line)}>{item.container ? `${item.container}.` : ''}{item.name} — {item.line}:{item.column}</button></li>{:else}<li>No symbols reported.</li>{/each}</ul>
                </details>{/if}
                <details><summary class="cursor-pointer">Diagnostics ({inspection.diagnostics.length}{inspection.diagnosticsTruncated ? '+' : ''})</summary>
                  <ul class="max-h-48 overflow-auto">{#each inspection.diagnostics as problem, i (i)}<li><button class="link text-left" onclick={() => goToLine(problem.line)}>{problem.severity === 1 ? 'Error' : problem.severity === 2 ? 'Warning' : 'Info'} {problem.line}:{problem.column}: {problem.message}</button></li>{:else}<li>No diagnostics reported.</li>{/each}</ul>
                </details>
                <form class="flex gap-1 mt-1" onsubmit={(e) => { e.preventDefault(); searchWorkspace(); }}>
                  <input class="input input-xs" aria-label="Workspace symbol search" placeholder="Search symbols…" bind:value={workspaceQuery} />
                  <button class="btn btn-xs" disabled={!workspaceQuery.trim() || referencesLoading}>Search workspace</button>
                </form>
              </div>
            {/if}
            {#if referencesLoading || referencesError || references}
            <section class="sticky top-0 z-[2] bg-base-100 border-b border-base-300 shadow-sm max-h-[45vh] overflow-auto" aria-label="Code analysis results">
              <div class="sticky top-0 z-[1] flex items-center gap-2 px-2 py-1 bg-base-200 border-b border-base-300">
                <b class="text-xs">Code analysis</b>
                <span class="flex-1"></span>
                <button class="btn btn-ghost btn-xs" onclick={dismissAnalysis} aria-label="Close code analysis">✕</button>
              </div>
              {#if referencesLoading}<div class="p-2 text-xs">Analyzing…</div>{/if}
            {#if referencesError}<div class="p-2"><ErrorBox message={referencesError} /></div>{/if}
            {#if references}
              <div class="p-2 border-b border-base-300">
                {#if references.operation === 'api'}
                  <b>Potential API changes since {references.base.slice(0, 7)}</b>
                  <p class="text-xs opacity-70">TypeScript syntax comparison for this file only. Inferred types, inherited members, re-exports and external consumers are not analyzed.</p>
                  {#if references.reexports}<p>Re-exports were detected and are not compared.</p>{/if}
                  <ul>{#each references.changes as change (`${change.kind}:${change.name}`)}<li>{change.kind}: {change.name}</li>{:else}<li>No explicit signature changes found.</li>{/each}</ul>
                {:else if references.operation === 'angularRoutes'}
                  <b>Angular route map</b>
                  <p class="text-xs opacity-70">Static analysis only; dynamic routes and project boundaries may make this map incomplete.</p>
                  {#each references.notices as notice}<p class="text-xs">{notice}</p>{/each}
                  {#each references.groups as group, i (i)}
                    <div class="mt-2 text-xs">
                      <button class="link" onclick={() => navigate('files', { rev: references.revision, path: group.path, line: group.line })}>{group.path}:{group.line}</button>
                      {@render routeItems(group.routes, references.revision)}
                    </div>
                  {/each}
                {:else if references.operation === 'packageVersions'}
                  <b>Package versions</b>
                  <p class="text-xs opacity-70">Direct dependencies compared with {references.lock} (npm lockfile v{references.lockfileVersion}). Non-semver specifications cannot be verified; missing entries may reflect the lockfile or installation options.</p>
                  {#each references.notices as notice}<p class="text-xs">{notice}</p>{/each}
                  <div class="overflow-auto"><table class="table table-xs">
                    <thead><tr><th>Package</th><th>Section</th><th>Declared</th><th>Locked</th><th>Status</th></tr></thead>
                    <tbody>{#each references.dependencies as dependency, i (i)}
                      <tr><td>{dependency.name}</td><td>{dependency.section}</td><td>{dependency.declared}</td><td>{dependency.version || '—'}{dependency.link ? ' (link)' : ''}</td><td>{dependency.status}{dependency.recorded !== null && dependency.recorded !== dependency.declared ? `; lock recorded ${dependency.recorded}` : ''}</td></tr>
                    {:else}<tr><td colspan="5">No direct dependencies declared.</td></tr>{/each}</tbody>
                  </table></div>
                {:else if references.operation === 'dependencyGraph'}
                  <b>Dependencies: {selected}</b>
                  <p class="text-xs opacity-70">Static relative JavaScript/TypeScript imports only. Aliases, packages, dynamic patterns and unsupported languages are not resolved; {references.unresolved} relative import(s) could not be resolved. Cycles are limited to 30 and may be incomplete.</p>
                  {#each references.notices as notice}<p class="text-xs">{notice}</p>{/each}
                  <div class="grid grid-cols-2 gap-2 text-xs">
                    <div><b>Imports</b><ul>{#each references.imports as file}<li><button class="link text-left" onclick={() => navigate('files', { rev: references.revision, path: file })}>{file}</button></li>{:else}<li>None resolved.</li>{/each}</ul></div>
                    <div><b>Imported by</b><ul>{#each references.importers as file}<li><button class="link text-left" onclick={() => navigate('files', { rev: references.revision, path: file })}>{file}</button></li>{:else}<li>None resolved.</li>{/each}</ul></div>
                  </div>
                  <details><summary>Detected cycles ({references.cycles.length})</summary>{#each references.cycles as cycle}<p class="text-xs break-all">{cycle.join(' → ')}</p>{:else}<p class="text-xs">No cycles detected in scanned files.</p>{/each}</details>
                {:else if references.operation === 'angularExplorer'}
                  <b>Angular explorer</b>
                  <p class="text-xs opacity-70">Static metadata and template matches only; complex selectors, dynamic templates, project boundaries and module scope can make results incomplete or produce false positives.</p>
                  {#each references.notices as notice}<p class="text-xs">{notice}</p>{/each}
                  {#each references.targets as item, i (i)}
                    <div class="mt-2 text-xs">
                      <b>{item.kind}: {item.name}</b> {item.selector || '(dynamic selector)'}
                      <div><button class="link" onclick={() => navigate('files', { rev: references.revision, path: item.path, line: item.line })}>{item.path}:{item.line}</button></div>
                      {#if item.hasInlineTemplate}<p>Inline template in component file.</p>{/if}
                      {#if item.hasInlineStyles}<p>Inline styles in component file.</p>{/if}
                      {#if item.templatePath}<div>Template: {#if item.templateAvailable}<button class="link" onclick={() => navigate('files', { rev: references.revision, path: item.templatePath })}>{item.templatePath}</button>{:else}{item.templatePath} (unavailable){/if}</div>{/if}
                      {#each item.styles as style}<div>Style: {#if style.available}<button class="link" onclick={() => navigate('files', { rev: references.revision, path: style.path })}>{style.path}</button>{:else}{style.path} (unavailable){/if}</div>{/each}
                      {#each item.imports as file}<div>Import: <button class="link" onclick={() => navigate('files', { rev: references.revision, path: file })}>{file}</button></div>{/each}
                      {#if item.unresolvedImports}<p>{item.unresolvedImports} relative import(s) not resolved in the scanned TypeScript files.</p>{/if}
                    </div>
                  {/each}
                  <details open><summary>Approximate template usages ({references.usage.length})</summary><ul class="text-xs">{#each references.usage as usage, i (i)}<li><button class="link text-left" onclick={() => navigate('files', { rev: references.revision, path: usage.path, line: usage.line })}>{usage.name} — {usage.path}:{usage.line}</button></li>{:else}<li>No static matches found in scanned templates.</li>{/each}</ul></details>
                {:else if references.operation === 'test-run'}
                  <b>Test command: {references.command}</b>
                  <p>{references.reason || (references.code === 0 ? 'Command completed successfully.' : `Command failed (${references.signal || `exit code ${references.code}`}).`)}</p>
                  <p class="text-xs opacity-70">Output is limited to 1 MiB. Commands can change files; refresh the view afterward. Child processes may continue after a timeout.</p>
                  <pre class="whitespace-pre-wrap break-all text-xs max-h-80 overflow-auto">{references.stdout}{references.stderr ? `\n${references.stderr}` : ''}</pre>
                {:else if references.operation === 'accessibility'}
                  <b>Project accessibility lint</b>
                  <p class="text-xs opacity-70">Only enabled, recognized accessibility rules are shown; this is not a complete accessibility audit. {references.rules.length} rule(s) enabled.</p>
                  {#if references.warning}<p class="text-xs whitespace-pre-wrap">{references.warning}</p>{/if}
                  <ul>{#each references.diagnostics as problem, i (i)}<li><button class="link text-left" onclick={() => goToLine(problem.line)}>{problem.line}:{problem.column} {problem.message} ({problem.rule})</button></li>{:else}<li>No accessibility diagnostics reported by the enabled rules.</li>{/each}</ul>
                {:else if references.operation === 'compare-symbol'}
                  <b>Compare {references.symbol}</b>
                  <p class="text-xs opacity-70">Matched by name and container in the same file. The outline may exclude decorators and comments; renamed or moved symbols are not followed.</p>
                  <div class="grid grid-cols-2 gap-2">
                    <div class="min-w-0"><b>{references.base}</b><pre class="overflow-auto text-xs">{@html highlightCode(references.before, selected)}</pre></div>
                    <div class="min-w-0"><b>{references.current}</b><pre class="overflow-auto text-xs">{@html highlightCode(references.after, selected)}</pre></div>
                  </div>
                {:else if references.operation === 'workspace'}
                  <b>Workspace symbols: {references.query}</b>
                  {#if references.scope}<p class="text-xs opacity-70">{references.scope}</p>{/if}
                  {#if references.truncated || references.omitted}<p class="text-xs opacity-70">Results may be incomplete; {references.omitted} locations omitted.</p>{/if}
                  <ul>{#each references.symbols as result, i (i)}<li><button class="link text-left" onclick={() => navigate('files', { rev: references.revision || 'WORKTREE', path: result.path, line: result.line })}>{result.container ? `${result.container}.` : ''}{result.name} — {result.path}:{result.line}:{result.column}</button></li>{:else}<li>No symbols found.</li>{/each}</ul>
                {:else if references.operation === 'history'}
                  <b>History of {references.symbol}</b>
                  <p class="text-xs opacity-70">Git tracks the selected line range; moves and renames may be incomplete.{references.truncated ? ' Showing the first 50 commits.' : ''}</p>
                  <ul>{#each references.commits as commit (commit.sha)}<li><button class="link text-left" onclick={() => navigate('history', { sha: commit.sha })}>{commit.sha.slice(0, 8)} {commit.subject} — {commit.author} ({relTime(commit.date)})</button></li>{:else}<li>No history found.</li>{/each}</ul>
                {:else if references.operation === 'graph'}
                  <b>Call graph: {references.symbol}</b>
                  <p class="text-xs opacity-70">Direct callers and callees reported by the language server.{references.truncated ? ' Results are capped.' : ''} {references.scope || ''}</p>
                  <div class="flex items-start gap-2 my-2 text-xs">
                    <div class="flex flex-col gap-1"><b>Callers</b>{#each references.callers as item, i (i)}<button class="btn btn-xs" onclick={() => navigate('files', { rev: references.revision || 'WORKTREE', path: item.path, line: item.line })}>{item.name}</button>{:else}<span>None reported</span>{/each}</div>
                    <span>→</span><b class="border rounded p-1">{references.symbol}</b><span>→</span>
                    <div class="flex flex-col gap-1"><b>Callees</b>{#each references.callees as item, i (i)}<button class="btn btn-xs" onclick={() => navigate('files', { rev: references.revision || 'WORKTREE', path: item.path, line: item.line })}>{item.name}</button>{:else}<span>None reported</span>{/each}</div>
                  </div>
                {:else if references.operation === 'rename'}
                  <b>Rename preview: {references.symbol}</b>
                  {#if references.scope}<p>{references.scope}</p>{/if}
                  <p class="text-xs opacity-70">Review every edit. Preview expires after five minutes. File changes are checked before applying; concurrent changes can still cause a partial failure.</p>
                  {#each references.files as file (file.path)}
                    <div class="mt-2"><b>{file.path}</b>
                      <ul>{#each file.edits as edit, i (`${edit.line}:${edit.column}:${i}`)}
                        <li class="mb-1"><span>{edit.line}:{edit.column}</span><pre class="whitespace-pre-wrap break-all">- {@html highlightCode(edit.before, file.path)}
+ {@html highlightCode(edit.after, file.path)}</pre></li>
                      {/each}</ul>
                    </div>
                  {/each}
                  <button class="btn btn-sm btn-warning mt-2" disabled={renameApplying} onclick={applyRename}>{renameApplying ? 'Applying…' : 'Apply rename'}</button>
                {:else}
                <b>{references.truncated ? 'At least ' : ''}{references.references.length} {operationLabels[references.operation]} for {references.symbol}</b>
                {#if references.outside}<p>{references.outside} location(s) outside the repository or no longer available omitted.</p>{/if}
                {#if references.scope}<p>{references.scope}</p>{/if}
                <p class="text-xs opacity-70">{references.operation === 'tests' ? 'Tests are identified by file names and paths, not coverage. Direct references and up to two caller levels are considered.' : references.operation === 'impact' ? 'Up to two caller levels are shown; this is not an exhaustive dependency graph.' : 'References can include imports as well as calls. Dynamic or unresolved uses may be missing.'}</p>
                <ul>{#each references.references as ref, index (`${ref.path}:${ref.line}:${ref.column}:${index}`)}
                  <li style:padding-left="{Math.max(0, (ref.depth || 1) - 1) * 16}px"><button class="link text-left" onclick={() => navigate('files', { rev: references.revision || 'WORKTREE', path: ref.path, line: ref.line })}>{ref.name ? (references.operation === 'callees' ? `${ref.via} → ${ref.name} — ` : `${ref.name} → ${ref.via} — `) : ''}{ref.path}:{ref.line}:{ref.column}{ref.calls != null ? ` (${ref.calls} call sites)` : ''}</button>{#if references.operation === 'tests' && rev === 'WORKTREE'} <button class="btn btn-ghost btn-xs" onclick={() => runTests(ref.path)}>Run…</button>{/if}</li>
                {/each}</ul>
                <button class="btn btn-xs mt-2" disabled={ownersLoading} onclick={loadOwners}>{ownersLoading ? 'Loading knowledge…' : 'Show knowledge for these files'}</button>
                {#if ownersError}<ErrorBox message={ownersError} />{/if}
                {#if owners}
                  <p class="text-xs opacity-70">Based on Git blame at {references.revision ? references.revision.slice(0, 12) : 'HEAD, not current uncommitted changes'}. {owners.omitted} file(s) omitted; {owners.skipped.length} unavailable.</p>
                  <ul>{#each owners.people as person (person.id)}<li>{person.names[0]?.name || person.id}: {person.lines} attributed lines{person.inactive ? ' (inactive)' : ''}</li>{/each}</ul>
                {/if}
                {/if}
              </div>
            {/if}
            </section>
            {/if}
          {/if}
          <div bind:this={contentRoot}><ContentView text={view.content} path={selected} {highlight} counts={inspection?.counts || []} {coverage} onCount={selectCount} onHover={showHover} onSelect={(value) => symbol = value} /></div>
          {#if hover}
            <div class="fixed z-50 pointer-events-none max-w-lg max-h-60 overflow-auto rounded-box border border-base-300 bg-base-100 shadow-lg p-2 text-xs whitespace-pre-wrap" style:left="{Math.max(0, Math.min(hover.x + 12, window.innerWidth - 360))}px" style:top="{Math.max(0, Math.min(hover.y + 16, window.innerHeight - 200))}px" role="status">{hover.loading ? 'Loading type information…' : hover.error || hover.text}</div>
          {/if}
        {/if}
      </div>
    </div>
  {/snippet}
</SplitPane>
