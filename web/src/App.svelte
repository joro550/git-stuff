<script>
  import { onMount } from 'svelte';
  import { api } from './lib/api.js';
  import { app } from './lib/state.svelte.js';
  import { ui, toast } from './lib/ui.svelte.js';
  import { route, navigate, syncFromHash } from './lib/router.svelte.js';
  import { openRepo, refreshAll, refreshOverview } from './lib/session.js';
  import { initTheme } from './lib/theme.js';
  import { NAV_FLAT } from './lib/nav.js';
  import { openPalette, branchSwitcher } from './lib/commands.js';
  import { undoLast } from './lib/undo.js';
  import { connectNotifications } from './lib/notify.svelte.js';

  import Sidebar from './components/Sidebar.svelte';
  import Topbar from './components/Topbar.svelte';
  import Banner from './components/Banner.svelte';
  import Dialogs from './components/Dialogs.svelte';
  import Toasts from './components/Toasts.svelte';
  import ContextMenu from './components/ContextMenu.svelte';
  import ErrorBox from './components/ErrorBox.svelte';
  import Spinner from './components/Spinner.svelte';

  import Welcome from './views/Welcome.svelte';
  import Changes from './views/Changes.svelte';
  import History from './views/History.svelte';
  import Branches from './views/Branches.svelte';
  import Stacks from './views/Stacks.svelte';
  import Worktrees from './views/Worktrees.svelte';
  import Stashes from './views/Stashes.svelte';
  import Tags from './views/Tags.svelte';
  import Remotes from './views/Remotes.svelte';
  import Files from './views/Files.svelte';
  import FileHistory from './views/FileHistory.svelte';
  import Search from './views/Search.svelte';
  import Compare from './views/Compare.svelte';
  import Reflog from './views/Reflog.svelte';
  import Insights from './views/Insights.svelte';
  import Console from './views/Console.svelte';
  import Activity from './views/Activity.svelte';
  import Settings from './views/Settings.svelte';
  import Bisect from './views/Bisect.svelte';
  import Review from './views/Review.svelte';
  import Modules from './views/Modules.svelte';
  import Docker from './views/Docker.svelte';

  const VIEWS = {
    changes: Changes, history: History, branches: Branches, stacks: Stacks, worktrees: Worktrees, stashes: Stashes, tags: Tags,
    remotes: Remotes, files: Files, filehistory: FileHistory, search: Search, compare: Compare, reflog: Reflog,
    insights: Insights, console: Console, activity: Activity, settings: Settings, bisect: Bisect, review: Review, modules: Modules, docker: Docker,
  };

  let booted = $state(false);
  // "home" (the multi-repo dashboard) is available with or without an open repository.
  const view = $derived(route.view === 'home' || !app.repo ? 'home' : VIEWS[route.view] ? route.view : 'changes');
  const View = $derived(view === 'home' ? Welcome : VIEWS[view]);
  // Remount the view when the route, its params or the repository changes.
  const viewKey = $derived(`${view}|${route.n}|${JSON.stringify(route.params)}|${app.repo}`);

  $effect(() => {
    if (view !== 'home') localStorage.setItem('lastView', view);
  });
  $effect(() => {
    document.body.classList.toggle('busy', app.busy > 0);
  });

  function onhashchange() {
    const r = syncFromHash();
    if (r.repo) openRepo(r.repo);
  }

  function onkeydown(e) {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'k') {
      e.preventDefault();
      openPalette();
    } else if ((e.ctrlKey || e.metaKey) && k === 'b' && app.repo) {
      e.preventDefault();
      branchSwitcher();
    } else if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey && !typing && app.repo && !ui.dialogs.length) {
      e.preventDefault();
      undoLast();
    } else if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && app.repo && !ui.dialogs.length) {
      if (e.key === 'r') refreshAll();
      else if (/^[1-9]$/.test(e.key)) navigate(NAV_FLAT[+e.key - 1][0]);
    }
  }

  onMount(() => {
    initTheme();
    connectNotifications();
    const timer = setInterval(() => {
      // Live updates make polling unnecessary; poll only while the change feed is down.
      if (document.visibilityState === 'visible' && app.repo && !app.busy && !app.live) refreshOverview();
    }, 15000);
    (async () => {
      let info = {};
      try {
        info = await api('bootstrap', {}, { repo: null });
        app.platform = info.platform;
      } catch (err) {
        toast(err.message, 'error');
      }
      const r = syncFromHash();
      const candidate = r.repo || localStorage.getItem('lastRepo') || info.initialRepo;
      if (candidate) {
        if (r.repo) history.replaceState(null, '', location.pathname + location.search);
        const target = r.view && r.view !== 'welcome' && r.view !== 'home' ? r.view : undefined;
        await openRepo(candidate, { view: target, params: r.params });
        if (r.view === 'home') navigate('home');
      }
      booted = true;
    })();
    return () => clearInterval(timer);
  });
</script>

<svelte:window {onhashchange} {onkeydown} onfocus={() => refreshAll()} />

<div class="flex h-screen">
  {#if app.repo}<Sidebar {view} />{/if}
  <main class="flex flex-1 flex-col min-w-0">
    {#if app.repo && app.overview}
      <Topbar />
      <Banner />
    {/if}
    <section class="view" data-view={booted ? view : 'booting'}>
      {#if !booted}
        <Spinner />
      {:else}
        {#key viewKey}
          <svelte:boundary>
            <View params={route.params} />
            {#snippet failed(error, reset)}
              <div data-render-error>
                <ErrorBox message="Failed to render view: {error?.message || error}" />
                <div class="px-3"><button class="btn btn-sm" onclick={reset}>Retry</button></div>
              </div>
            {/snippet}
          </svelte:boundary>
        {/key}
      {/if}
    </section>
  </main>
</div>

<Dialogs />
<Toasts />
<ContextMenu />
