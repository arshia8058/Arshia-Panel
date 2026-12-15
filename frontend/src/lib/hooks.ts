import { useCallback, useEffect, useRef, useState } from 'react';
import { get, onMutation } from './api';

/**
 * A tiny GET cache shared by every page. Without it each mount (every tab switch, every hash route) started from
 * an empty screen and re-fetched things it had fetched seconds ago — the main reason the panel felt slow while
 * similar panels feel instant. Stale-while-revalidate: a cached payload is painted immediately and refreshed in
 * the background; identical concurrent requests share one network call.
 */
interface CacheEntry {
  at: number;
  data: unknown;
}
const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<unknown>>();
/** Per-URL generation bumped whenever that URL's cache is invalidated; in-flight responses from an older generation are discarded. */
const keyGeneration = new Map<string, number>();
function bumpKey(key: string) {
  keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1);
}
/** Upper bound so a long session (many filtered lists, user detail pages) cannot grow memory without limit. */
const MAX_CACHE = 300;
function remember(key: string, entry: CacheEntry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drop cached GETs (all, or those starting with `prefix`) — called after every mutation. */
export function clearApiCache(prefix = '') {
  if (!prefix) {
    for (const k of cache.keys()) bumpKey(k);
    for (const k of pending.keys()) bumpKey(k);
    cache.clear();
    pending.clear();
    return;
  }
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) {
    bumpKey(k);
    cache.delete(k);
  }
  for (const k of [...pending.keys()]) if (k.startsWith(prefix)) {
    bumpKey(k);
    pending.delete(k);
  }
}

// any successful mutation invalidates the GET cache (a create/delete/toggle must never leave stale data behind)
onMutation(() => clearApiCache());

export function peekApi<T>(url: string): T | null {
  return (cache.get(url)?.data as T) ?? null;
}

/**
 * Fetch JSON with optional polling. Keeps the previous data on network errors
 * (like the Amyrax panel) so the screen does not go blank during short outages.
 */
export function useApi<T>(url: string | null, opts: { interval?: number; ttl?: number } = {}) {
  const ttl = opts.ttl ?? 3000;
  const [data, setData] = useState<T | null>(() => (url ? ((cache.get(url)?.data as T) ?? null) : null));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!url && !(url && cache.has(url)));
  const alive = useRef(true);

  const load = useCallback(
    async (force = false): Promise<T | null> => {
      if (!url) return null;
      const hit = cache.get(url);
      if (!force && hit) {
        if (alive.current) {
          setData(hit.data as T);
          setLoading(false);
        }
        if (Date.now() - hit.at < ttl) return hit.data as T; // fresh enough, no request at all
      }
      let p = pending.get(url);
      const requestGen = keyGeneration.get(url) ?? 0;
      let applied = true;
      if (!p || force) {
        if (force) pending.delete(url);
        if (!pending.get(url)) {
          const run = get<T>(url)
            .then((d) => {
              // discard responses from a request that started before an invalidation
              if (requestGen !== (keyGeneration.get(url) ?? 0)) {
                applied = false;
                return d;
              }
              remember(url, { at: Date.now(), data: d });
              return d;
            })
            .finally(() => {
              if (pending.get(url) === run) pending.delete(url);
            });
          pending.set(url, run);
          p = run;
        }
        p = pending.get(url)!;
      }
      try {
        const d = (await p) as T;
        if (alive.current && applied && requestGen === (keyGeneration.get(url) ?? 0)) {
          setData(d);
          setError(null);
        }
        return d;
      } catch (e) {
        if (alive.current && (e as Error).name !== 'AbortError') setError((e as Error).message);
        // a stale value beats a blank screen
        return hit ? (hit.data as T) : null;
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    [url, ttl]
  );

  useEffect(() => {
    alive.current = true;
    setLoading(!!url && !(url && cache.has(url)));
    void load();
    return () => {
      alive.current = false;
    };
  }, [load, url]);

  useEffect(() => {
    if (!opts.interval || !url) return;
    // polling always goes to the network, and only while the tab is on screen
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, opts.interval);
    return () => clearInterval(t);
  }, [opts.interval, load, url]);

  return { data, error, loading, reload: () => load(true), setData };
}

export function useHashRoute(): [string, (r: string) => void] {
  const read = () => (window.location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard');
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [route, (r: string) => (window.location.hash = `#/${r}`)];
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
