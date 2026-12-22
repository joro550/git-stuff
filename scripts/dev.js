// Development: runs the gitstuff API server and the Vite dev server (hot reload) in one process.
// Usage: npm run dev [-- <repo-path>]
import path from 'node:path';
import { createServer as createVite } from 'vite';
import { createServer } from '../src/server.js';
import { startNotifier } from '../src/notify.js';

const TOKEN = 'gitstuff-dev';
const repo = process.argv[2] ? path.resolve(process.argv[2]) : null;

const api = createServer({ token: TOKEN, initialRepo: repo });
let apiPort = null;
for (let p = 4580; p < 4600 && !apiPort; p++) {
  try {
    apiPort = await api.listen(p);
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
  }
}
if (!apiPort) throw new Error('No free port for the API server');
startNotifier();

// Vite exposes VITE_* variables from process.env to the client (import.meta.env).
process.env.VITE_GITSTUFF_TOKEN = TOKEN;
const vite = await createVite({
  configFile: path.resolve('vite.config.js'),
  server: {
    host: '127.0.0.1',
    // changeOrigin rewrites the Host header so the API server's DNS-rebinding guard accepts it.
    proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: true } },
  },
});
await vite.listen();
console.log(`API server on http://127.0.0.1:${apiPort} (dev token)`);
vite.printUrls();
