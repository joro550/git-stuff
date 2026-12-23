<script>
  import { api } from '../lib/api.js';
  import ErrorBox from './ErrorBox.svelte';
  import { diagnosticBundle } from '../lib/diagnostics.js';

  let checks = $state.raw(null);
  let network = $state.raw(null);
  let error = $state(null);
  let running = $state(false);
  let checkingNetwork = $state(false);
  let bundle = $state(null);

  async function check() {
    running = true;
    error = null;
    bundle = null;
    try {
      const [health, forge] = await Promise.all([api('repoHealth'), api('forgeInfo')]);
      checks = [...health.checks, {
        name: 'Code hosting',
        ok: !forge.error && forge.hasToken,
        detail: forge.error || (forge.hasToken ? `${forge.type}: configured` : 'No access token configured'),
      }];
    } catch (err) {
      error = err.message;
    } finally {
      running = false;
    }
  }

  function prepareBundle() {
    try {
      bundle = JSON.stringify(diagnosticBundle(checks, navigator.userAgentData?.platform || navigator.platform), null, 2) + '\n';
    } catch (err) {
      error = err.message;
    }
  }

  function downloadBundle() {
    const url = URL.createObjectURL(new Blob([bundle], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gitstuff-diagnostics.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function checkNetwork() {
    checkingNetwork = true;
    error = null;
    try {
      network = await api('forgeDiagnostics');
    } catch (err) {
      error = err.message;
    } finally {
      checkingNetwork = false;
    }
  }
</script>

<div class="card card-border bg-base-200" id="health"><div class="card-body p-5 gap-3">
  <h3 class="card-title text-base">Repository health</h3>
  <p class="text-sm opacity-70">Check Git, repository access, commit identity and optional Git LFS. Network diagnostics contact the configured host without sending the token.</p>
  <div class="flex gap-2">
    <button class="btn btn-sm" disabled={running} onclick={check}>{running ? 'Checking…' : 'Run local checks'}</button>
    <button class="btn btn-sm" disabled={checkingNetwork} onclick={checkNetwork}>{checkingNetwork ? 'Checking…' : 'Check host connectivity'}</button>
  </div>
  {#if error}<ErrorBox message={error} />{/if}
  {#if checks}
    <ul class="text-sm">{#each checks as item (item.name)}<li><b class={item.ok ? 'text-success' : 'text-warning'}>{item.ok ? '✓' : '!'}</b> {item.name}: {item.detail}</li>{/each}</ul>
    <div><button class="btn btn-sm" onclick={prepareBundle}>Preview diagnostics bundle</button></div>
  {/if}
  {#if bundle}
    <p class="text-xs opacity-70">Only the information below is included. No paths, logs, settings, source code or tokens are exported.</p>
    <pre class="bg-base-100 p-2 text-xs whitespace-pre-wrap">{bundle}</pre>
    <div><button class="btn btn-sm" onclick={downloadBundle}>Download diagnostics</button></div>
  {/if}
  {#if network}<p class="text-sm">{network.reachable ? `Host reachable (HTTP ${network.status})` : `Host unreachable: ${network.hint}`}</p>{/if}
</div></div>
