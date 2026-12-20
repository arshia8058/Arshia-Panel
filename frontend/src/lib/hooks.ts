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

/** Drop cached GETs (all, or those starting with `prefix`). */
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

const pathOf = (key: string) => key.split('?')[0];
/** First three path segments: /api/admin/nodes/3 -> /api/admin/nodes, /api/auth/login -> /api/auth/login. */
function resourcePrefix(url: string): string {
  const seg = pathOf(url).split('/').filter(Boolean);
  return '/' + seg.slice(0, 3).join('/');
}

/**
 * Targeted invalidation after a successful mutation — the whole cache is NOT cleared.
 * Mapping (deliberately simple):
 *  - every cached GET whose path shares the mutation's resource prefix (/api/admin/<resource>)
 *    is dropped, so PUT /api/admin/nodes/3 drops GET /api/admin/nodes and /api/admin/nodes/3/users?…;
 *  - any /api/admin/* mutation also drops /api/admin/dashboard (its aggregates span resources);
 *  - an /api/auth/* mutation also drops /api/auth/status (and only auth mutations do).
 * Anything else stays cached; stale-while-revalidate (ttl) refreshes it on next mount anyway.
 */
function invalidateForMutation(_method: string, url: string) {
  const prefixes = [resourcePrefix(url)];
  if (url.startsWith('/api/admin/')) prefixes.push('/api/admin/dashboard');
  if (url.startsWith('/api/auth/')) prefixes.push('/api/auth/status');
  const hit = (key: string) => {
    const p = pathOf(key);
    return prefixes.some((pre) => p === pre || p.startsWith(pre + '/'));
  };
  for (const k of [...cache.keys()]) if (hit(k)) {
    bumpKey(k);
    cache.delete(k);
  }
  for (const k of [...pending.keys()]) if (hit(k)) {
    bumpKey(k);
    pending.delete(k);
  }
}

onMutation(invalidateForMutation);

export function peekApi<T>(url: string): T | null {
  return (cache.get(url)?.data as T) ?? null;
}

/**
 * Fetch JSON with optional polling. Keeps the previous data on network errors
 * (like the Amyrax panel) so the screen does not go blank during short outages.
 *
 * Stale-response safety: each hook instance carries a generation counter that is bumped when its
 * url changes or it unmounts. A response is applied to state only if the generation captured when
 * the load started is still current — so a slow answer for the previous url can never overwrite
 * the new url's data. The shared pending fetch itself is never aborted (other hooks may be
 * waiting on it); its result is simply ignored by hooks that have moved on.
 */
export function useApi<T>(url: string | null, opts: { interval?: number; ttl?: number } = {}) {
  const ttl = opts.ttl ?? 3000;
  const [data, setData] = useState<T | null>(() => (url ? ((cache.get(url)?.data as T) ?? null) : null));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!url && !(url && cache.has(url)));
  const alive = useRef(true);
  const genRef = useRef(0);
  const prevUrlRef = useRef<string | null | undefined>(undefined);
  /** The load currently in flight for this hook, so poll ticks never overlap a slow request. */
  const inFlightRef = useRef<{ url: string; gen: number; keyGen: number; promise: Promise<T | null> } | null>(null);

  const load = useCallback(
    (force = false): Promise<T | null> => {
      if (!url) return Promise.resolve(null);
      const gen = genRef.current;
      const isCurrent = () => alive.current && gen === genRef.current;
      // Already loading this url in this generation: hand back the same promise
      // (poll ticks and manual reloads alike) instead of starting a parallel request.
      // Exception: if a mutation invalidated this url since that load started, its response
      // will be discarded — a reload must then start a fresh request, not join the stale one.
      const flying = inFlightRef.current;
      if (flying && flying.url === url && flying.gen === gen && flying.keyGen === (keyGeneration.get(url) ?? 0)) return flying.promise;

      const promise = (async (): Promise<T | null> => {
        const hit = cache.get(url);
        if (!force && hit) {
          if (isCurrent()) {
            setData(hit.data as T);
            setLoading(false);
          }
          if (Date.now() - hit.at < ttl) return hit.data as T; // fresh enough, no request at all
        }
        let p = pending.get(url);
        const requestGen = keyGeneration.get(url) ?? 0;
        let applied = true;
        if (!p) {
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
        try {
          const d = (await p) as T;
          if (isCurrent() && applied && requestGen === (keyGeneration.get(url) ?? 0)) {
            setData(d);
            setError(null);
          }
          return d;
        } catch (e) {
          if (isCurrent() && (e as Error).name !== 'AbortError') setError((e as Error).message);
          // a stale value beats a blank screen
          return hit ? (hit.data as T) : null;
        } finally {
          if (isCurrent()) setLoading(false);
        }
      })();

      inFlightRef.current = { url, gen, keyGen: keyGeneration.get(url) ?? 0, promise };
      void promise.finally(() => {
        if (inFlightRef.current?.promise === promise) inFlightRef.current = null;
      });
      return promise;
    },
    [url, ttl]
  );

  useEffect(() => {
    alive.current = true;
    if (prevUrlRef.current !== url) {
      // url changed (or first mount): invalidate any response still in flight for the old url
      // and reset to the new url's cached data (or empty) instead of showing the old url's data.
      prevUrlRef.current = url;
      genRef.current++;
      const hit = url ? cache.get(url) : undefined;
      setData(hit ? (hit.data as T) : null);
      setError(null);
      setLoading(!!url && !hit);
    }
    void load();
    return () => {
      alive.current = false;
      genRef.current++;
    };
  }, [load, url]);

  useEffect(() => {
    if (!opts.interval || !url) return;
    // polling always goes to the network, and only while the tab is on screen;
    // load() returns the in-flight promise if the previous tick has not finished yet.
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
