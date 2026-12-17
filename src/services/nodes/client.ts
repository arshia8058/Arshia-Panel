import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Client for a *remote* Arshia-Panel. Every call goes through its real admin API — this panel never invents
 * a config or a user that the remote did not acknowledge.
 *
 * Security rules that are non-negotiable here:
 *  - HTTPS only, except loopback/private hosts when the operator explicitly allowed them (tests, LAN setups).
 *  - no credentials inside the URL, no fragments, no redirects followed (a redirect is how SSRF escapes the
 *    address check), every DNS answer is checked, not just the literal host.
 *  - the session cookie lives in memory for the duration of one call chain, never on disk, never in a log.
 */

export class NodeError extends Error {
  constructor(message: string, readonly kind: 'url' | 'network' | 'auth' | 'api' | 'timeout' = 'api') {
    super(message);
  }
}

export interface NodeEndpoint {
  url: string;
  username: string;
  password: string;
  /** Allow http:// and private addresses. Enabled by tests and by an explicit operator opt-in. */
  allowPrivate: boolean;
}

export interface RemoteSession {
  base: string;
  cookie: string;
}

export interface RemoteIdentity {
  version: string | null;
  role: string | null;
  permissions: string[];
  authenticated: boolean;
  /** The remote panel's own display name (`instanceName`), so a node is identified by the remote, not by us. */
  instanceName: string | null;
}

export interface RemoteConfig {
  protocol: string;
  link: string;
  remark?: string | null;
  transport?: string | null;
  security?: string | null;
  variant?: string | null;
}

/** What the remote panel reports about *itself* (`GET /api/admin/node-info`). */
export interface RemoteNodeInfo {
  instanceName: string | null;
  version: string | null;
  /** Origin the remote serves configs with (its own public address, as it sees it). */
  publicUrl: string | null;
  /** The remote's own detected country of its public address; null when it could not be determined. */
  country: { code: string | null; name: string | null; ip: string | null; state: 'ok' | 'unknown' | 'pending' };
  hosts: string[];
  users: number;
}

const MAX_BODY = 1 << 20; // 1 MiB: every admin answer we consume is far below this
const TIMEOUT_MS = 12_000;

function isPrivateAddress(ip: string): boolean {
  const v = ip.replace(/^\[|\]$/g, '');
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(v)) {
    const l = v.toLowerCase();
    return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:127.');
  }
  return false;
}

/** Parse and validate a node URL. Throws NodeError('url') with a message the UI can show as-is. */
export async function normaliseNodeUrl(raw: string, allowPrivate: boolean): Promise<string> {
  let u: URL;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new NodeError('آدرس پنل معتبر نیست / the panel address is not a valid URL', 'url');
  }
  if (u.username || u.password) throw new NodeError('آدرس نباید نام کاربری یا رمز داشته باشد / the URL must not embed credentials', 'url');
  if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) {
    throw new NodeError('پنل مقصد باید HTTPS باشد (http فقط برای آدرس خصوصی با اجازهٔ صریح) / the node must use HTTPS', 'url');
  }
  if (u.hash) u.hash = '';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const literal = net.isIP(host) ? host : null;
  let addresses: string[] = literal ? [literal] : [];
  if (!literal) {
    try {
      addresses = (await dns.lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new NodeError(`نام دامنه حل نشد: ${host} / the host name does not resolve`, 'url');
    }
  }
  if (!addresses.length) throw new NodeError('آدرس پنل به هیچ IP ای حل نمی‌شود / the host resolves to nothing', 'url');
  const priv = addresses.filter(isPrivateAddress);
  const allPrivate = addresses.every(isPrivateAddress);
  if (priv.length) {
    if (!allowPrivate) throw new NodeError(`آدرس خصوصی/لوکال مجاز نیست (${priv[0]}) / private and loopback addresses are not allowed`, 'url');
  }
  // http carries the password in clear text, so it is only ever allowed for an address that is fully private.
  if (u.protocol === 'http:' && !allPrivate) {
    throw new NodeError('http فقط برای آدرس کاملاً خصوصی مجاز است؛ برای این مقصد باید HTTPS باشد / http is only allowed for a private address; use HTTPS', 'url');
  }
  // Keep the path, drop a trailing slash: the remote routes are absolute.
  return u.origin + (u.pathname.replace(/\/+$/, ''));
}

async function readBody(res: Response): Promise<string> {
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BODY) throw new NodeError('پاسخ پنل مقصد بزرگ‌تر از حد مجاز است / the remote answer is too large');
  const text = await res.text();
  if (text.length > MAX_BODY) throw new NodeError('پاسخ پنل مقصد بزرگ‌تر از حد مجاز است / the remote answer is too large');
  return text;
}

async function call(session: RemoteSession, path: string, init: RequestInit = {}): Promise<{ status: number; body: any; text: string }> {
  let res: Response;
  try {
    res = await fetch(session.base + path, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: 'application/json',
        'user-agent': 'Arshia-Panel-Node/1 (+server-to-server)',
        cookie: session.cookie,
        ...(init.headers as Record<string, string> | undefined)
      }
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new NodeError('پنل مقصد در زمان مجاز پاسخ نداد / the remote timed out', 'timeout');
    throw new NodeError(`اتصال به پنل مقصد برقرار نشد: ${e?.message ?? e} / cannot reach the remote panel`, 'network');
  }
  if (res.status >= 300 && res.status < 400) throw new NodeError(`پنل مقصد ریدایرکت کرد (${res.status}) — ریدایرکت دنبال نمی‌شود`, 'api');
  const text = await readBody(res);
  let body: any = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { status: res.status, body, text };
}

function cookieFrom(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  const parts = raw.map((c) => c.split(';')[0].trim()).filter(Boolean);
  return parts.join('; ');
}

/** Log in to the remote panel. The session is never written to disk. */
export async function login(ep: NodeEndpoint): Promise<RemoteSession> {
  const base = await normaliseNodeUrl(ep.url, ep.allowPrivate);
  let res: Response;
  try {
    res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-arshia-csrf': '1', 'user-agent': 'Arshia-Panel-Node/1' },
      body: JSON.stringify({ username: ep.username, password: ep.password })
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new NodeError('پنل مقصد در زمان مجاز پاسخ نداد / the remote timed out', 'timeout');
    throw new NodeError(`اتصال به پنل مقصد برقرار نشد: ${e?.message ?? e}`, 'network');
  }
  if (res.status >= 300 && res.status < 400) throw new NodeError(`پنل مقصد ریدایرکت کرد (${res.status})`, 'api');
  const text = await readBody(res);
  if (res.status === 401 || res.status === 403) throw new NodeError('نام کاربری یا رمز پنل مقصد اشتباه است / the remote rejected these credentials', 'auth');
  if (res.status === 429) throw new NodeError('پنل مقصد نرخ درخواست را محدود کرده است؛ بعداً تلاش کنید / the remote is rate limiting', 'auth');
  if (res.status === 404) throw new NodeError('آدرس به یک Arshia-Panel پاسخ نمی‌دهد (404) / this URL is not an Arshia-Panel', 'api');
  if (!res.ok) throw new NodeError(`پنل مقصد خطا داد: HTTP ${res.status} ${text.slice(0, 160)}`, 'api');
  const cookie = cookieFrom(res);
  if (!cookie) throw new NodeError('پنل مقصد کوکی نشست نداد / the remote returned no session cookie', 'api');
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* some builds answer 200 with no body */ }
  if (body && body.totpRequired) throw new NodeError('این پنل ورود دومرحله‌ای دارد؛ برای اتصال نود باید TOTP خاموش باشد / this panel requires TOTP; node links need it disabled', 'auth');
  return { base, cookie };
}

export async function identity(session: RemoteSession): Promise<RemoteIdentity> {
  const r = await call(session, '/api/auth/status');
  if (r.status !== 200 || !r.body) throw new NodeError(`پاسخ /api/auth/status قابل خواندن نبود (HTTP ${r.status})`, 'api');
  return {
    version: typeof r.body.version === 'string' ? r.body.version : null,
    role: r.body.role ?? null,
    permissions: Array.isArray(r.body.permissions) ? r.body.permissions : [],
    authenticated: !!r.body.authenticated,
    instanceName: typeof r.body.instanceName === 'string' ? r.body.instanceName : null
  };
}

export interface RemoteUserRow {
  id: number;
  username: string;
  effectiveStatus: string;
  quotaBytes: number;
  used: number;
  expireAt: number | null;
  createdAt: number;
  allowedProtocols: string[];
}

/** The remote's own user list — never our database. */
export async function fetchUsers(session: RemoteSession, opts: { page?: number; pageSize?: number; search?: string } = {}): Promise<{ items: RemoteUserRow[]; total: number }> {
  const qs = new URLSearchParams({ page: String(opts.page ?? 1), pageSize: String(Math.min(opts.pageSize ?? 50, 200)) });
  if (opts.search) qs.set('search', opts.search);
  const r = await call(session, `/api/admin/users?${qs.toString()}`);
  if (r.status >= 400 || !Array.isArray(r.body?.items)) throw new NodeError(`پنل مقصد لیست کاربران را نداد: ${r.body?.error ?? r.text.slice(0, 160)}`, 'api');
  return {
    items: (r.body.items as any[]).map((u) => ({
      id: Number(u.id),
      username: String(u.username ?? ''),
      effectiveStatus: String(u.effectiveStatus ?? u.status ?? 'unknown'),
      quotaBytes: Number(u.quotaBytes ?? 0),
      used: Number(u.used ?? 0),
      expireAt: u.expireAt ?? null,
      createdAt: Number(u.createdAt ?? 0),
      allowedProtocols: Array.isArray(u.allowedProtocols) ? u.allowedProtocols.map(String) : []
    })),
    total: Number(r.body.total ?? 0)
  };
}

export interface RemoteUserInput {
  username: string;
  password: string;
  allowedProtocols: string[];
  quotaBytes: number;
  expireAt: number | null;
}

export interface UpsertResult {
  id: number | null;
  created: boolean;
  /** The remote already has this username under an id we did not know: adopt that id, never create a duplicate. */
  conflictUsername?: boolean;
}

/** Create (or update, when remoteId is known) the mirrored account. Returns the remote id. */
export async function upsertUser(session: RemoteSession, input: RemoteUserInput, remoteId?: number | null): Promise<UpsertResult> {
  // The remote's admin API speaks `quotaGb` (it converts to bytes itself), not our internal byte count: sending
  // `quotaBytes` silently meant "quota 0 = unlimited" for every account this panel ever created on a node.
  // `expireAt` is absolute and accepted on both create and update, so no relative `days` is needed.
  const payload = {
    username: input.username,
    password: input.password,
    allowedProtocols: input.allowedProtocols,
    quotaGb: input.quotaBytes > 0 ? input.quotaBytes / 1024 ** 3 : 0,
    expireAt: input.expireAt ?? null
  };
  if (remoteId) {
    const r = await call(session, `/api/admin/users/${remoteId}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify(payload) });
    if (r.status === 404) return { id: null, created: false }; // the remote lost it: the caller recreates
    if (r.status >= 400) throw new NodeError(`پنل مقصد ویرایش کاربر را رد کرد: ${r.body?.error ?? r.body?.message ?? r.text.slice(0, 160)}`, 'api');
    return { id: remoteId, created: false };
  }
  const r = await call(session, '/api/admin/users', { method: 'POST', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify(payload) });
  // A 409 is not a failure of the node: the account exists there under an id we never recorded (the panel was
  // linked after the account was made, or an earlier sync died between creating and storing). The caller
  // resolves the id by username and updates that account — the alternative was a permanent error state.
  if (r.status === 409) return { id: null, created: false, conflictUsername: true };
  if (r.status >= 400 || !r.body?.id) throw new NodeError(`پنل مقصد ساخت کاربر را رد کرد: ${r.body?.error ?? r.body?.message ?? r.text.slice(0, 160)}`, 'api');
  return { id: Number(r.body.id), created: true };
}

/** Exact-username lookup on the remote, used to adopt an account that already exists there. */
export async function findUserByUsername(session: RemoteSession, username: string): Promise<RemoteUserRow | null> {
  const r = await fetchUsers(session, { search: username, pageSize: 50 });
  // search is a LIKE on the remote: an exact, case-insensitive match is the only safe adoption target.
  return r.items.find((u) => u.username.toLowerCase() === username.toLowerCase()) ?? null;
}

export async function removeUser(session: RemoteSession, remoteId: number): Promise<void> {
  const r = await call(session, `/api/admin/users/${remoteId}`, { method: 'DELETE', headers: { 'x-arshia-csrf': '1' } });
  if (r.status >= 400 && r.status !== 404) throw new NodeError(`پنل مقصد حذف کاربر را رد کرد: ${r.body?.error ?? r.body?.message ?? r.text.slice(0, 160)}`, 'api');
}

/**
 * The remote's self-description. This is the discovery call: it names the instance, its public origin and the
 * country the remote itself detected for that origin. A panel too old to serve it answers 404, which the caller
 * treats as "unknown" instead of failing the node.
 */
export async function nodeInfo(session: RemoteSession): Promise<RemoteNodeInfo | null> {
  const r = await call(session, '/api/admin/node-info');
  if (r.status === 404) return null; // older release: no discovery endpoint, fall back to /api/auth/status
  if (r.status === 403) return null; // the linked account is an operator without servers.manage
  if (r.status >= 400 || !r.body) throw new NodeError(`پنل مقصد اطلاعات نود را نداد (HTTP ${r.status})`, 'api');
  const c = r.body.country ?? {};
  const state = c.state === 'ok' || c.state === 'unknown' || c.state === 'pending' ? c.state : 'unknown';
  return {
    instanceName: typeof r.body.instanceName === 'string' ? r.body.instanceName : null,
    version: typeof r.body.version === 'string' ? r.body.version : null,
    publicUrl: typeof r.body.publicUrl === 'string' && r.body.publicUrl ? r.body.publicUrl : null,
    country: {
      code: typeof c.code === 'string' && /^[a-z]{2}$/i.test(c.code) ? c.code.toLowerCase() : null,
      name: typeof c.name === 'string' && c.name ? c.name : null,
      ip: typeof c.ip === 'string' && c.ip ? c.ip : null,
      state
    },
    hosts: Array.isArray(r.body.hosts) ? r.body.hosts.map(String).filter(Boolean) : [],
    users: Number(r.body.users ?? 0)
  };
}

/** The remote's real configs for this account. Nothing here is synthesised. */
export async function fetchConfigs(session: RemoteSession, remoteId: number): Promise<RemoteConfig[]> {
  const r = await call(session, `/api/admin/users/${remoteId}/configs`);
  if (r.status === 404) throw new NodeError('کاربر روی پنل مقصد پیدا نشد / the remote does not know this user', 'api');
  if (r.status >= 400 || !r.body?.items) throw new NodeError(`پنل مقصد کانفیگ‌ها را نداد: ${r.body?.message ?? r.text.slice(0, 160)}`, 'api');
  return (r.body.items as any[])
    .filter((i) => i && typeof i.link === 'string' && i.link)
    .map((i) => ({ protocol: String(i.protocol ?? ''), link: String(i.link), remark: i.remark ?? null, transport: i.transport ?? null, security: i.security ?? null, variant: i.variant ?? null }));
}

/** Full connectivity test: URL policy → login → real API answer → identity (+ the remote's self-description). */
export async function testConnection(ep: NodeEndpoint): Promise<RemoteIdentity & { url: string; info: RemoteNodeInfo | null }> {
  const session = await login(ep);
  const id = await identity(session);
  if (!id.authenticated) throw new NodeError('پنل مقصد نشست را قبول نکرد / the remote did not accept the session', 'auth');
  let info: RemoteNodeInfo | null = null;
  try {
    info = await nodeInfo(session);
  } catch {
    /* an old remote or an operator account without servers.manage: identity alone is enough to connect */
  }
  return { ...id, url: session.base, info };
}
