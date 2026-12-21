// Per-user settings file (~/.gitstuff.json): recent repositories and code-hosting tokens.
// GITSTUFF_HOME overrides the folder (used by tests).
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const storeFile = () => path.join(process.env.GITSTUFF_HOME || os.homedir(), '.gitstuff.json');

export async function loadStore() {
  try {
    return JSON.parse(await fsp.readFile(storeFile(), 'utf8'));
  } catch {
    return { recent: [], settings: {} };
  }
}

export async function saveStore(state) {
  // The file can hold access tokens, so keep it private to the user (no-op on Windows).
  await fsp.writeFile(storeFile(), JSON.stringify(state, null, 2), { mode: 0o600 });
}
