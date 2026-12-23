const pending = new Map();
const generations = new Map();
const prefix = 'gitstuff:inspection:';

async function fingerprint(content) {
  const bytes = new TextEncoder().encode(content);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function cachedInspection({ storage, repo, revision, path, content, force = false, load }) {
  const key = prefix + JSON.stringify([repo, revision, path]);
  const hash = await fingerprint(content);
  const current = pending.get(key);
  if (!force && current?.hash === hash) return current.promise;

  let warning = null;
  if (force) {
    try {
      storage.removeItem(key);
    } catch (err) {
      warning = `Could not clear the previous inspection: ${err.message}`;
    }
  }
  if (!force) {
    try {
      const saved = storage.getItem(key);
      if (saved !== null) {
        const entry = JSON.parse(saved);
        if (entry?.hash === hash && entry.result && typeof entry.result === 'object') {
          if (current) generations.set(key, (generations.get(key) || 0) + 1);
          return { result: entry.result, cached: true, warning: null };
        }
      }
    } catch (err) {
      warning = `Could not read the inspection cache: ${err.message}`;
    }
  }

  const generation = (generations.get(key) || 0) + 1;
  generations.set(key, generation);
  const promise = (async () => {
    const result = await load();
    if (generations.get(key) === generation) {
      try {
        storage.setItem(key, JSON.stringify({ hash, result }));
      } catch (err) {
        warning = `Could not save this inspection in the browser session: ${err.message}`;
      }
    }
    return { result, cached: false, warning };
  })();
  pending.set(key, { hash, promise });
  try {
    return await promise;
  } finally {
    if (pending.get(key)?.promise === promise) pending.delete(key);
  }
}
