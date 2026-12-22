<script>
  // Settings card: connect GitHub / GitLab / Azure DevOps (access tokens are stored server-side, never shown again).
  import { onMount } from 'svelte';
  import { api } from '../lib/api.js';
  import { toast, confirmDialog } from '../lib/ui.svelte.js';
  import Badge from './Badge.svelte';

  let info = $state.raw(null);
  let hosts = $state.raw([]);
  let env = $state.raw({});
  let host = $state('');
  let type = $state('github');
  let token = $state('');
  let apiUrl = $state('');
  let testing = $state(false);
  let diagnosing = $state(false);
  let diagnostic = $state.raw(null);
  let diagnosticError = $state(null);

  async function load() {
    const [i, h] = await Promise.all([api('forgeInfo').catch((e) => ({ error: e.message })), api('forgeHosts', {}, { repo: null })]);
    info = i;
    hosts = h.hosts;
    env = h.env;
    if (!host) {
      host = i.host || 'github.com';
      type = i.type || guessType(host);
    }
  }

  const guessType = (h) => (h.includes('gitlab') ? 'gitlab' : h === 'dev.azure.com' || h.endsWith('.visualstudio.com') ? 'azure' : 'github');
  const LABEL = { github: 'GitHub', gitlab: 'GitLab', azure: 'Azure DevOps' };
  const PLACEHOLDER = {
    github: 'https://github.example.com/api/v3',
    gitlab: 'https://gitlab.example.com/api/v4',
    azure: 'https://dev.azure.com/your-org  or  https://tfs.example.com/tfs/DefaultCollection',
  };

  function onHostInput() {
    const g = guessType(host.trim().toLowerCase());
    if (g !== 'github') type = g;
  }
  onMount(load);

  async function save() {
    try {
      await api('forgeSave', { host: host.trim(), type, token: token.trim() || undefined, apiUrl: apiUrl.trim() || undefined }, { repo: null });
      token = '';
      toast(`Saved settings for ${host}`, 'success');
      await load();
      if (info?.host === host.trim()) test();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function test() {
    testing = true;
    try {
      const r = await api('forgeTest');
      toast(`Connected to ${r.host} as ${r.user}`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
    testing = false;
  }

  async function diagnose() {
    diagnosing = true;
    diagnosticError = null;
    diagnostic = null;
    try {
      diagnostic = await api('forgeDiagnostics');
    } catch (err) {
      diagnosticError = err.message;
    } finally {
      diagnosing = false;
    }
  }

  async function remove(h) {
    if (!(await confirmDialog(`Forget ${h}?`, 'Removes the saved token for this host.', { danger: true, confirmLabel: 'Forget' }))) return;
    await api('forgeRemove', { host: h }, { repo: null });
    load();
  }

  const tokenHelp = $derived(type === 'gitlab'
    ? 'GitLab → Preferences → Access tokens, scope "api".'
    : type === 'azure'
      ? 'Azure DevOps → User settings → Personal access tokens, scope "Code (Read & write)". Use host dev.azure.com (one token covers every organisation it is allowed for), or your-org.visualstudio.com / your server name.'
      : 'GitHub → Settings → Developer settings → Personal access tokens. Fine-grained: "Pull requests" and "Contents" read/write (and "Commit statuses"/"Checks" read for CI).');
  const envFound = $derived([env.github && 'GITHUB_TOKEN', env.gitlab && 'GITLAB_TOKEN', env.azure && 'AZURE_DEVOPS_TOKEN'].filter(Boolean));
</script>

<div class="card card-border bg-base-200"><div class="card-body p-5 gap-3">
  <h3 class="card-title text-base">Code hosting</h3>
  <p class="text-sm opacity-70">Connect GitHub, GitLab or Azure DevOps to open and track pull requests for stacked branches and to review comments inside gitstuff.</p>
  {#if info}
    <div class="text-sm flex flex-wrap items-center gap-2">
      {#if info.error}
        <span class="opacity-70">This repository: {info.error}</span>
      {:else}
        <span>This repository: <b>{info.repo}</b> on <b>{info.host}</b></span>
        <Badge kind={info.type === 'gitlab' ? 'tag' : info.type === 'azure' ? 'info' : 'neutral'}>{LABEL[info.type] || info.type}</Badge>
        {#if info.hasToken}<Badge kind="branch">token configured</Badge>{:else}<Badge kind="danger">no token</Badge>{/if}
        {#if info.hasToken}<button class="btn btn-xs" disabled={testing} onclick={test}>{testing ? 'Testing…' : 'Test connection'}</button>{/if}
        <button class="btn btn-xs" disabled={diagnosing} onclick={diagnose}>{diagnosing ? 'Checking…' : 'Network diagnostics'}</button>
      {/if}
    </div>
  {/if}
  {#if diagnosticError}
    <div role="alert" class="alert alert-error alert-soft text-sm">{diagnosticError}</div>
  {:else if diagnostic}
    <div role="status" class="alert {diagnostic.reachable ? 'alert-success' : 'alert-warning'} alert-soft text-sm">
      <div>
        <div>{diagnostic.reachable ? `Host reached (HTTP ${diagnostic.status}); authentication was not tested.` : `${diagnostic.codes.length ? diagnostic.codes.join(', ') + ': ' : ''}${diagnostic.hint}`}</div>
        <div>Proxy environment variables: {diagnostic.proxyConfigured ? 'configured' : 'not detected'}. Possible VPN interface: {diagnostic.possibleVpn ? 'detected' : 'not detected'}.</div>
        <div>System proxy and VPN settings may not be visible to the app.</div>
      </div>
    </div>
  {/if}

  <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
    <fieldset class="fieldset"><legend class="fieldset-legend">Host</legend><input class="input input-sm w-full" bind:value={host} oninput={onHostInput} placeholder="github.com" /></fieldset>
    <fieldset class="fieldset"><legend class="fieldset-legend">Type</legend>
      <select class="select select-sm w-full" bind:value={type}><option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="azure">Azure DevOps</option></select>
    </fieldset>
    <fieldset class="fieldset md:col-span-2"><legend class="fieldset-legend">Access token</legend>
      <input class="input input-sm w-full font-mono" type="password" autocomplete="off" bind:value={token} placeholder={hosts.some((h) => h.host === host && h.hasToken) ? '•••••• saved — type to replace' : 'paste a token'} />
    </fieldset>
  </div>
  <details class="text-sm">
    <summary class="cursor-pointer opacity-70">Self-hosted / API URL</summary>
    <fieldset class="fieldset mt-1"><legend class="fieldset-legend">{type === 'azure' ? 'Organisation / collection URL (optional)' : 'API base URL (optional)'}</legend>
      <input class="input input-sm w-full" bind:value={apiUrl} placeholder={PLACEHOLDER[type]} />
    </fieldset>
    {#if type === 'azure'}<p class="text-xs opacity-60 mt-1">Usually not needed: gitstuff reads the organisation and project from the remote URL. A different project or repository can be set per repository with <code>git config gitstuff.forge.repo "Project/repo"</code>.</p>{/if}
  </details>
  <p class="text-xs opacity-60">{tokenHelp} Tokens are saved in <code>~/.gitstuff.json</code> on this computer and never sent to the browser. You can also set GITHUB_TOKEN / GITLAB_TOKEN / AZURE_DEVOPS_TOKEN{envFound.length ? ` (found: ${envFound.join(', ')})` : ''}.</p>
  <div class="card-actions"><button class="btn btn-primary btn-sm" disabled={!host.trim()} onclick={save}>Save</button></div>

  {#if hosts.length}
    <table class="table table-sm">
      <tbody>
        {#each hosts as h (h.host)}
          <tr>
            <td>{h.host}</td>
            <td><Badge>{LABEL[h.type] || h.type}</Badge></td>
            <td class="text-xs opacity-70">{h.apiUrl || 'default API'}</td>
            <td>{#if h.hasToken}<Badge kind="branch">token saved</Badge>{:else}<span class="text-xs opacity-50">no token</span>{/if}</td>
            <td class="text-right"><button class="btn btn-ghost btn-xs text-error" onclick={() => remove(h.host)}>Forget</button></td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div></div>
