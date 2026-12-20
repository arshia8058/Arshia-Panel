export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string | null) {
    super(message);
  }
}

/**
 * Mount point of the app (e.g. "/router" when served under a sub-URL, "" at the domain root).
 * The server injects it into index.html as <meta name="arshia-base">.
 */
export const BASE: string = (() => {
  const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="arshia-base"]')?.getAttribute('content') : null;
  return (meta ?? '/').replace(/\/+$/, '');
})();

/** Prefix an absolute app path ("/api/...") with the mount point. */
export const withBase = (url: string) => (url.startsWith('/') ? BASE + url : url);

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
export function onUnauthorized(fn: Listener) {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

export async function api<T = any>(
  method: string,
  url: string,
  body?: unknown,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') headers['x-arshia-csrf'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  // A hung connection must not spin forever. Mutations get longer: node test/save can
  // legitimately take a remote login + discovery round-trip.
  const timeoutMs = opts.timeoutMs ?? (method === 'GET' ? 20_000 : 35_000);
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
  // Combine the caller's signal with our timeout signal.
  const onCallerAbort = () => ctrl.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort(opts.signal.reason);
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  let res: Response;
  try {
    res = await fetch(withBase(url), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal
    });
  } catch (e) {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
    if (timedOut) throw new ApiError(0, 'پاسخ سرور طول کشید؛ دوباره تلاش کنید');
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'ارتباط با سرور برقرار نشد');
  }
  // The timeout stays armed while the body streams in, not just until the headers arrive.
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    if (timedOut) throw new ApiError(0, 'پاسخ سرور طول کشید؛ دوباره تلاش کنید');
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'ارتباط با سرور برقرار نشد');
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
  let data: any = null;
  let validJson = true;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    validJson = false;
    data = text;
  }
  // A 200 response with a broken JSON body must be an error, not data: pages expect an object.
  if (res.ok && text && !validJson) throw new ApiError(res.status, 'پاسخ نامعتبر از سرور');
  if (!res.ok) {
    if (res.status === 401 && url.startsWith('/api/admin')) unauthorizedListeners.forEach((l) => l());
    const msg = (data && (data.error?.message ?? data.error)) || `خطای ${res.status}`;
    throw new ApiError(res.status, typeof msg === 'string' ? msg : JSON.stringify(msg), data?.code ?? null);
  }
  if (method !== 'GET') mutationListeners.forEach((l) => l(method, url));
  return data as T;
}

type MutationListener = (method: string, url: string) => void;
const mutationListeners = new Set<MutationListener>();
/** Notified after every successful non-GET with (method, url), so cached GETs can be dropped selectively (see hooks). */
export function onMutation(fn: MutationListener) {
  mutationListeners.add(fn);
  return () => mutationListeners.delete(fn);
}

export const get = <T = any>(url: string, signal?: AbortSignal) => api<T>('GET', url, undefined, { signal });
export const post = <T = any>(url: string, body?: unknown, opts?: { signal?: AbortSignal; timeoutMs?: number }) => api<T>('POST', url, body ?? {}, opts);
export const put = <T = any>(url: string, body?: unknown, opts?: { signal?: AbortSignal; timeoutMs?: number }) => api<T>('PUT', url, body ?? {}, opts);
export const del = <T = any>(url: string, opts?: { signal?: AbortSignal; timeoutMs?: number }) => api<T>('DELETE', url, undefined, opts);
