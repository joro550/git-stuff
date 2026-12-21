import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

// The Svelte app lives in web/ and is built into public/, which the Node server serves.
export default defineConfig({
  root: 'web',
  publicDir: false,
  plugins: [
    tailwindcss(),
    svelte({
      onwarn(warning, handler) {
        // This is a desktop-style tool with many clickable rows; a11y lint noise isn't actionable here.
        if (warning.code.startsWith('a11y')) return;
        // Views and dialogs seed editable local state from their initial props on purpose.
        // App.svelte remounts a view (via {#key}) whenever its route params change, so this is safe.
        if (warning.code === 'state_referenced_locally') return;
        handler(warning);
      },
    }),
  ],
  build: {
    outDir: '../public',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
});
