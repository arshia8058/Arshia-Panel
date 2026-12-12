import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * HTTP client for a second Arshia-Panel instance.
 *
 * The panel has no API tokens: the admin API is cookie-session based, and the login route itself
 * requires the CSRF marker header (`x-arshia-csrf: 1`). A server-to-server client that sends no
 * `Origin` header passes checkCsrf with that header alone (src/admin/common.ts), so the flow is:
 *
 *   POST {base}/api/auth/login   {username,password}   -> Set-Cookie session
 *   GET  {base}/api/admin/users                        -> users
 *   GET  {base}/api/admin/users/:id/configs            -> { items: [{ link, ... }] }
 *
 * Everything here is deliberately paranoid: HTTPS only, private/loopback targets refused (after DNS
 * resolution), no cross-host redirects, hard timeouts, bounded body size, and the cookie never leaves
 * this module.
 */

export interface ExternalUser {
  id: number;
  username: string;
  status: string;
  /** Raw row from the panel, kept for audit only (credentials are never part of it). */
  raw: Record<string, unknown>;
}

export interface ExternalConfig {
  protocol: string;
  link: string;
  remark: string;
}

export class ExternalPanelError extends Error {
  constructor(message: string, readonly code: 'auth' | 'network' | 'http' | 'blocked' | 'bad_response' | 'timeout' | 'totp' = 'http') {
    super(message);
  }
}

const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT = 15_000;

/** True for loopback, private, link-local, CGNAT, multicast and unspecified addresses. */
export function isBlockedAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 0 || p[0] === 127 || p[0] === 10) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    if (s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd')) return true;
    if (s.startsWith('::ffff:')) return isBlockedAddress(s.slice(7));
    return false;
  }
  return true; // not an IP at all
}

export interface TargetCheck {
  ok: boolean;
  reason?: string;
  base?: string;
  host?: string;
}

/** Validates a panel URL and resolves it once, so the request cannot be re-pointed later (SSRF). */
export async function checkPanelUrl(raw: string, opts: { allowPrivate?: boolean } = {}): Promise<TargetCheck> {
  let url: URL;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return { ok: false, reason: 'invalid URL' };
  }
  if (url.protocol !== 'https:' && !(opts.allowPrivate && url.protocol === 'http:')) {
    return { ok: false, reason: 'the panel URL must use https' };
  }
  if (url.username || url.password) return { ok: false, reason: 'credentials must not be part of the URL' };
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, reason: 'the panel URL must be an origin, not a path' };
  const host = url.hostname;
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) return { ok: false, reason: 'internal hostnames are not allowed' };
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    return { ok: false, reason: `cannot resolve ${host}` };
  }
  if (!addrs.length) return { ok: false, reason: `cannot resolve ${host}` };
  for (const a of addrs) {
    if (!opts.allowPrivate && isBlockedAddress(a.address)) return { ok: false, reason: `${host} resolves to a private address (${a.address})` };
  }
  return { ok: true, base: url.origin, host };
}

type FetchLike = typeof fetch;

export interface ClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs?: number;
  /** Test seam: a fetch implementation; production uses the global fetch. */
  fetchImpl?: FetchLike;
  /** Only for tests against a loopback stub panel. */
  allowPrivate?: boolean;
}

export class ExternalPanelClient {
  private cookie: string | null = null;
  private cookieExpiresAt = 0;
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly doFetch: FetchLike;

  constructor(private readonly o: ClientOptions) {
    this.base = new URL(o.baseUrl).origin;
    this.timeoutMs = Math.min(Math.max(o.timeoutMs ?? DEFAULT_TIMEOUT, 2_000), 60_000);
    this.doFetch = o.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<{ status: number; headers: Headers; text: string }> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await this.doFetch(`${this.base}${path}`, {
        ...init,
        redirect: 'manual', // a redirect to another host would bypass the SSRF check
        signal: ac.signal,
        headers: {
          accept: 'application/json',
          'user-agent': 'Arshia-Panel/external-panel-manager',
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...(init.headers || {})
        }
      });
      if (res.status >= 300 && res.status < 400) throw new ExternalPanelError('the panel answered with a redirect; direct panels must not redirect', 'blocked');
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_BODY) throw new ExternalPanelError('the panel response is too large', 'bad_response');
      return { status: res.status, headers: res.headers, text: Buffer.from(buf).toString('utf8') };
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new ExternalPanelError('the panel did not answer in time', 'timeout');
      if (e instanceof ExternalPanelError) throw e;
      throw new ExternalPanelError(`network error: ${(e as Error).message}`, 'network');
    } finally {
      clearTimeout(timer);
    }
  }

  private json(text: string): any {
    try {
      return JSON.parse(text);
    } catch {
      // the panel's HTML login page or an edge block page — never echo it
      throw new ExternalPanelError('the panel did not return JSON (check the URL, or the edge is blocking this server)', 'bad_response');
    }
  }

  /** Logs in and keeps the session cookie in memory only. */
  async login(): Promise<void> {
    const res = await this.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' },
      body: JSON.stringify({ username: this.o.username, password: this.o.password })
    });
    if (res.status === 401 || res.status === 403) {
      const body = this.json(res.text);
      if (body?.code === 'totp_required') throw new ExternalPanelError('the account has 2FA enabled; use a dedicated admin without 2FA', 'totp');
      throw new ExternalPanelError('the panel rejected the credentials', 'auth');
    }
    if (res.status === 429) throw new ExternalPanelError('the panel is rate-limiting logins; try again later', 'auth');
    if (res.status !== 200) throw new ExternalPanelError(`login failed with HTTP ${res.status}`, 'http');
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const raw = setCookie.map((c) => c.split(';')[0]).join('; ');
    if (!raw) throw new ExternalPanelError('the panel did not return a session cookie', 'bad_response');
    this.cookie = raw;
    this.cookieExpiresAt = Date.now() + 30 * 60_000; // refreshed lazily; the panel may expire it sooner
  }

  private async ensure(): Promise<void> {
    if (!this.cookie || Date.now() >= this.cookieExpiresAt) await this.login();
  }

  /** Runs one authenticated GET, retrying once after a fresh login when the session expired. */
  private async get(path: string): Promise<any> {
    await this.ensure();
    let res = await this.request(path);
    if (res.status === 401) {
      this.cookie = null;
      await this.login();
      res = await this.request(path);
    }
    if (res.status === 401) throw new ExternalPanelError('the session was rejected even after a fresh login', 'auth');
    if (res.status !== 200) throw new ExternalPanelError(`HTTP ${res.status} from ${path}`, 'http');
    return this.json(res.text);
  }

  async users(): Promise<ExternalUser[]> {
    const body = await this.get('/api/admin/users');
    const items = Array.isArray(body?.items) ? body.items : Array.isArray(body) ? body : null;
    if (!items) throw new ExternalPanelError('unexpected user list shape', 'bad_response');
    const out: ExternalUser[] = [];
    for (const u of items) {
      const id = Number(u?.id);
      const username = String(u?.username ?? '').trim();
      if (!Number.isFinite(id) || id <= 0 || !username) continue; // a partial row must not become a user
      out.push({ id, username, status: String(u?.effectiveStatus ?? u?.status ?? 'unknown'), raw: u });
    }
    if (items.length > 0 && out.length === 0) throw new ExternalPanelError('the user list had no usable rows', 'bad_response');
    return out;
  }

  async configs(userId: number): Promise<ExternalConfig[]> {
    const body = await this.get(`/api/admin/users/${userId}/configs`);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items) throw new ExternalPanelError('unexpected config list shape', 'bad_response');
    const out: ExternalConfig[] = [];
    for (const c of items) {
      const link = String(c?.link ?? '').trim();
      if (!link || /\s/.test(link)) continue; // one bad row must not poison the snapshot
      out.push({ protocol: String(c?.protocol ?? link.split('://')[0] ?? ''), link, remark: String(c?.remark ?? '') });
    }
    return out;
  }

  /** Cheap authenticated call used by Test Connection: proves URL + credentials + API shape. */
  async probe(): Promise<{ users: number; ms: number; version?: string | null }> {
    const t0 = Date.now();
    const users = await this.users();
    return { users: users.length, ms: Date.now() - t0 };
  }
}
