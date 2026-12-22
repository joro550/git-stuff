import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

// The Svelte app lives in web/ and is built into public/, which the Node server serves.
export default defineConfig({
  root: 'web',
  publicDir: false,
  plugins: [
    // Always write public/index.html with LF line endings, so a build on Windows (CRLF checkout)
    // is byte-identical to the one CI makes on Linux.
    {
      name: 'gitstuff-lf-index-html',
      // Done on the written file once the build is finished.
      apply: 'build',
      closeBundle() {
        const file = path.resolve(import.meta.dirname, 'public', 'index.html');
        // \r+ because removing the entry <script> tag from a CRLF file leaves "\r\r\n" behind.
        if (fs.existsSync(file)) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r+\n/g, '\n'));
      },
    },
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
