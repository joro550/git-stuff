<script>
  /** Draggable two-pane layout; the left size is persisted per `key`. */
  let { key = '', initial = 380, min = 200, a, b } = $props();
  let size = $state((key && +localStorage.getItem(`split:${key}`)) || initial);
  let wrap = $state();

  function down(e) {
    e.preventDefault();
    const start = e.clientX;
    const startSize = size;
    document.body.classList.add('dragging');
    const move = (ev) => {
      size = Math.min(Math.max(min, startSize + (ev.clientX - start)), wrap.clientWidth - min);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('dragging');
      if (key) localStorage.setItem(`split:${key}`, String(Math.round(size)));
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }
</script>

<div class="split" bind:this={wrap}>
  <div class="split-a" style:flex-basis="{size}px">{@render a()}</div>
  <div class="split-handle" role="separator" onmousedown={down}></div>
  <div class="split-b">{@render b()}</div>
</div>
