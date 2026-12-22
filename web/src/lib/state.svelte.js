// Global reactive app state + a tiny event bus.
import { onMount } from 'svelte';

export const app = $state({
  repo: null, // absolute path of the repository top-level
  overview: null, // result of the `overview` RPC
  refs: [], // cached list of refs for pickers
  platform: 'unknown',
  busy: 0, // number of in-flight mutating actions
  live: false, // connected to the server's change feed (file watching)
});

const listeners = {};

export function on(event, fn) {
  (listeners[event] ||= new Set()).add(fn);
  return () => {
    listeners[event].delete(fn);
  };
}

export function emit(event, payload) {
  for (const fn of listeners[event] || []) {
    try {
      fn(payload);
    } catch (err) {
      console.error(err);
    }
  }
}

/** Call `fn` whenever the repository changed (after a git action, window focus, manual refresh). */
export function useRefresh(fn) {
  onMount(() => on('refresh', fn));
}

export function prefs(key, fallback) {
  try {
    const v = localStorage.getItem(`pref:${key}`);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

export function setPref(key, value) {
  localStorage.setItem(`pref:${key}`, JSON.stringify(value));
}
