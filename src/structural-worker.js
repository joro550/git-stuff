import { parentPort, workerData } from 'node:worker_threads';
import { searchStructuralInWorker } from './structural-search.js';

try {
  parentPort.postMessage({ result: await searchStructuralInWorker(workerData.cwd, workerData.params) });
} catch (err) {
  parentPort.postMessage({ error: err.message });
}
