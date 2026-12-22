<script>
  import { ui, dismissToast, outputDialog } from '../lib/ui.svelte.js';
  import { linkify } from '../lib/format.js';
  const ALERT = { info: 'alert-info', success: 'alert-success', error: 'alert-error', warn: 'alert-warning' };
</script>

{#if ui.toasts.length}
  <div class="toast toast-end toast-bottom z-[1100]">
    {#each ui.toasts as t (t.id)}
      <div role="alert" class="alert {ALERT[t.type] ?? ALERT.info} alert-soft shadow-lg max-w-md items-start py-2.5">
        <div class="whitespace-pre-wrap break-words text-sm">{@html linkify(t.message)}</div>
        <div class="flex gap-1">
          {#if t.action}<button class="btn btn-xs btn-primary" onclick={() => { dismissToast(t.id); t.action.run(); }}>{t.action.label}</button>{/if}
          {#if t.details}<button class="btn btn-xs btn-ghost" onclick={() => outputDialog('Details', t.details)}>Details</button>{/if}
          <button class="btn btn-xs btn-ghost btn-circle" title="Dismiss" onclick={() => dismissToast(t.id)}>✕</button>
        </div>
      </div>
    {/each}
  </div>
{/if}
