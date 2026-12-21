<script>
  import { ui } from '../lib/ui.svelte.js';
  import Modal from './Modal.svelte';

  function onkeydown(e) {
    if (e.key === 'Escape' && ui.dialogs.length) {
      e.stopPropagation();
      ui.dialogs[ui.dialogs.length - 1].close(undefined);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#each ui.dialogs as d (d.id)}
  <Modal {d} />
{/each}
