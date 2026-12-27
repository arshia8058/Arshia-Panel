import net from 'node:net';
import { isPrivateAddress } from '../security/ssrf.js';

/**
 * Works out the address people should use to reach this instance (panel + /v1 API).
 *
 * There is no tunnel: the panel, subscriptions, every Xray config and MTProto are served directly on the
 * server's public IP and allocated port (same model as Amyrax Panel). The server binds 0.0.0.0, which is
 * not an address anyone can open, so after listening we resolve a public origin in this order
 * (mirrors Amyrax `resolvePublicHost`):
 *   FORCE_HOST → PUBLIC_BASE_URL → DOMAIN → platform domain (Railway / Render / Replit)
 *   → saved *domain* from an earlier authenticated admin visit
 *   → SERVER_IP / P_SERVER_IP (the host's allocated IP, only when it is a public IP)
 *   → saved public IP from an earlier admin visit
 *   → public-IP discovery (ipify / ifconfig.me / 1.1.1.1 trace, raced, 3.5 s)
 *   → 127.0.0.1 fallback (shown in the console with a warning; never used in client links).
 * Unspecified (0.0.0.0 / ::), loopback and private addresses are never accepted from detection or
 * learning; only an explicit FORCE_HOST may name a loopback address (useful for local tests).
 *
 * Discovery uses the plain global fetch with a short timeout: it never goes through the provider HTTP
 * client or its SSRF guard, and it runs after the server is already listening.
 */

export type PublicUrlSource =
  | 'FORCE_HOST'
  | 'PUBLIC_BASE_URL'
  | 'DOMAIN'
  | 'RAILWAY_PUBLIC_DOMAIN'
  | 'RENDER_EXTERNAL_URL'
  | 'REPLIT_DEV_DOMAIN'
  | 'SERVER_IP'
  | 'P_SERVER_IP'
  | 'saved'
  | 'learned'
  | 'discovered'
  | 'fallback';

export interface PublicUrl {
  /** scheme://host[:port] */
  origin: string;
  /** Full panel URL with trailing slash, e.g. http://1.2.3.4:24567/ or https://x.com/router/ */
  panelUrl: string;
  /** OpenAI-compatible base URL for clients: <panel>/v1 */
  apiBaseUrl: string;
  source: PublicUrlSource;
  /** Short human hint when the result is a guess (fallback). */
  warning?: string;
}

export type PortSource = 'PORT' | 'SERVER_PORT' | 'default';

export interface PortChoice {
  port: number;
  socketPath?: string;
  source: PortSource;
  /** Set when PORT and SERVER_PORT are both present and disagree. */
  conflict?: { PORT: string; SERVER_PORT: string };
}

export const DEFAULT_PORT = 3000;

function parsePortValue(raw: string | undefined): { port: number; socketPath?: string } | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return n > 0 && n < 65536 ? { port: n } : null;
  }
  // Passenger / iisnode hand over a unix socket or Windows named pipe instead of a number
  return { port: 0, socketPath: t };
}

/** Port precedence: PORT (number or socket/pipe) → SERVER_PORT (Pterodactyl allocation) → 3000. */
export function choosePort(env: NodeJS.ProcessEnv = process.env): PortChoice {
  const p = parsePortValue(env.PORT);
  const sp = parsePortValue(env.SERVER_PORT);
  const conflict =
    p && sp && !p.socketPath && !sp.socketPath && p.port !== sp.port ? { PORT: String(env.PORT).trim(), SERVER_PORT: String(env.SERVER_PORT).trim() } : undefined;
  if (p) return { ...p, source: 'PORT', conflict };
  if (sp && !sp.socketPath) return { ...sp, source: 'SERVER_PORT' };
  return { port: DEFAULT_PORT, source: 'default' };
}

export type Platform = 'pterodactyl' | 'railway' | 'render' | 'replit' | null;

export function detectPlatform(env: NodeJS.ProcessEnv = process.env): Platform {
  if (env.P_SERVER_UUID || env.P_SERVER_LOCATION || env.P_SERVER_ALLOCATION_LIMIT) return 'pterodactyl';
  if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID || env.RAILWAY_PUBLIC_DOMAIN) return 'railway';
  if (env.RENDER || env.RENDER_EXTERNAL_URL) return 'render';
  if (env.REPL_ID || env.REPLIT_DEV_DOMAIN || env.REPL_SLUG) return 'replit';
  return null;
}

export const PLATFORM_LABEL: Record<Exclude<Platform, null>, string> = {
  pterodactyl: 'Pterodactyl (Bot-Hosting و هاست‌های مشابه)',
  railway: 'Railway',
  render: 'Render',
  replit: 'Replit'
};

/** A real, routable public IP (v4 or v6). */
export function isPublicIp(v: string | undefined | null): v is string {
  if (!v) return false;
  const ip = v.trim();
  if (!net.isIP(ip)) return false;
  return !isPrivateAddress(ip);
}

const HOST_RE = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*|[0-9a-fA-F:]+)(?::\d{1,5})?$/;

/** True for a syntactically valid host[:port]; no scheme, path or credentials. */
export function isValidHostPort(v: string): boolean {
  return v.length > 0 && v.length <= 260 && HOST_RE.test(v);
}

function hostOnly(hostPort: string): string {
  if (hostPort.startsWith('[')) return hostPort.slice(1, hostPort.indexOf(']'));
  const colons = (hostPort.match(/:/g) || []).length;
  if (colons > 1) return hostPort; // bare IPv6
  return hostPort.split(':')[0];
}

/** Loopback / unspecified hosts are never useful as a public address. */
export function isLocalHost(hostPort: string): boolean {
  const h = hostOnly(hostPort).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::' || h === '::1') return true;
  if (net.isIPv4(h) && (h.startsWith('127.') || h.startsWith('0.'))) return true;
  return false;
}

/** 0.0.0.0 / :: — a bind address, never a reachable one (rejected even from FORCE_HOST). */
export function isUnspecifiedHost(hostPort: string): boolean {
  const h = hostOnly(hostPort).toLowerCase();
  return h === '0.0.0.0' || h === '::' || h === '::0' || /^0\./.test(h);
}

/**
 * A host clients on the internet can reach: a public IP, or a dotted DNS name that is not a
 * reserved/local suffix (same rule as Amyrax `NetworkSupport.publicHost`).
 */
export function isPublicHostName(hostPort: string): boolean {
  const h = hostOnly(hostPort).toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  if (net.isIP(h)) return isPublicIp(h);
  return (
    h.length <= 253 &&
    h.includes('.') &&
    !/(^|\.)(localhost|local|internal|test|invalid|example|lan|home\.arpa)$/.test(h) &&
    h.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}

/**
 * A host a subscription user can actually dial for a raw-TCP service (MTProto, Sudoku): a public IP or a
 * dotted public DNS name. Loopback / private / reserved / single-label names are unreachable for a remote
 * user, so a link carrying one is dead on arrival and must not be issued at all.
 */
export function isReachableLinkHost(host: string | undefined | null): boolean {
  return !!host && isPublicHostName(host.trim());
}

export interface HttpsNameValue {
  /** Host name only (lower-case, no port, no trailing dot). */
  name: string;
  /** Port clients dial: the explicit port when one was given, else 443. Never silently reset to 443. */
  port: number;
  /** Path prefix in front of transport paths ('' when none), e.g. '/edge' for https://name/edge. */
  pathPrefix: string;
}

/**
 * Parse an HTTPS-name value (PUBLIC_DOMAIN / ALTARE_URL / learned origin / settings) keeping every part the
 * admin wrote: `panel.example.com`, `panel.example.com:8443`, `https://panel.example.com:8443/edge`.
 * A value that cannot be an HTTPS edge (http scheme, IP literal, credentials, query, bad port, no dot)
 * returns an error instead of being silently truncated to a bare host on :443 — that truncation produced
 * configs pointing at a port/path where nothing listens.
 */
export function parseHttpsNameValue(raw: string | undefined | null): { value: HttpsNameValue } | { error: string } | null {
  const s = (raw || '').trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return { error: `"${s}" is not a valid HTTPS name (expected e.g. panel.example.com or https://panel.example.com:8443)` };
  }
  if (u.protocol !== 'https:') return { error: `"${s}" uses ${u.protocol}// — the HTTPS name must be an https:// address, not http` };
  if (u.username || u.password) return { error: `"${s}" must not contain credentials` };
  if (u.search || u.hash) return { error: `"${s}" must not contain a query string or fragment` };
  const name = u.hostname.replace(/\.$/, '').toLowerCase();
  if (!name || net.isIP(name) || !name.includes('.')) return { error: `"${s}" is not a host name (the HTTPS name must be a dotted DNS name, not an IP or a single label)` };
  if (!name.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return { error: `"${s}" is not a valid host name` };
  const port = u.port ? Number(u.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: `"${s}" has an invalid port` };
  const pathPrefix = u.pathname.replace(/\/+$/, '');
  return { value: { name, port, pathPrefix: pathPrefix === '/' ? '' : pathPrefix } };
}

/** Host part of an origin (brackets stripped), or '' when it cannot be parsed. */
export function hostOfOrigin(origin: string): string {
  try {
    return new URL(origin).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function bracketV6(host: string): string {
  return net.isIPv6(host) ? `[${host}]` : host;
}

/** http://host:port, leaving the port out when it is the scheme default. */
export function originFor(host: string, port: number | undefined, scheme: 'http' | 'https' = 'http'): string {
  const h = bracketV6(host);
  const dflt = scheme === 'https' ? 443 : 80;
  return port && port !== dflt ? `${scheme}://${h}:${port}` : `${scheme}://${h}`;
}

/**
 * Parse a user-supplied host value. Accepts "example.com", "example.com:8443", "1.2.3.4",
 * or a URL "https://example.com[:port][/path]". Returns origin (+ optional path) or null.
 */
export function parseHostValue(raw: string, port: number | undefined): { origin: string; path: string } | null {
  const v = raw.trim().replace(/\/+$/, '');
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) {
    try {
      const u = new URL(v);
      if (u.username || u.password || u.search || u.hash) return null;
      const path = u.pathname.replace(/\/+$/, '');
      return { origin: `${u.protocol}//${u.host}`, path };
    } catch {
      return null;
    }
  }
  if (!isValidHostPort(v)) return null;
  // explicit host:port (not a bare IPv6)
  if (/^\[.*\]:\d+$/.test(v) || (/:\d+$/.test(v) && (v.match(/:/g) || []).length === 1)) return { origin: `http://${v}`, path: '' };
  return { origin: originFor(v, port, 'http'), path: '' };
}

export function buildPublicUrl(origin: string, basePath: string, source: PublicUrlSource, extraPath = '', warning?: string): PublicUrl {
  const o = origin.replace(/\/+$/, '');
  const p = (extraPath || basePath || '').replace(/\/+$/, '');
  const panelUrl = `${o}${p}/`;
  return { origin: o, panelUrl, apiBaseUrl: `${o}${p}/v1`, source, ...(warning ? { warning } : {}) };
}

// ---------------- public-IP discovery ----------------

export const IP_ENDPOINTS = ['https://api.ipify.org?format=text', 'https://ifconfig.me/ip', 'https://1.1.1.1/cdn-cgi/trace'] as const;

type FetchLike = (url: string, init: { signal: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; text(): Promise<string> }>;

export function extractIp(url: string, body: string): string | null {
  let t = body.trim();
  if (url.includes('/cdn-cgi/trace')) {
    const m = /^ip=(.+)$/m.exec(body);
    t = m ? m[1].trim() : '';
  }
  return isPublicIp(t) ? t : null;
}

/** Race the lookup services; first valid public IP wins and the others are aborted. */
export async function discoverPublicIp(opts: { fetch?: FetchLike; timeoutMs?: number; endpoints?: readonly string[] } = {}): Promise<string | null> {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init as RequestInit));
  const timeoutMs = opts.timeoutMs ?? 3500;
  const endpoints = opts.endpoints ?? IP_ENDPOINTS;
  const controllers = endpoints.map(() => new AbortController());
  const timers = controllers.map((c) => {
    const t = setTimeout(() => c.abort(), timeoutMs);
    t.unref?.();
    return t;
  });
  try {
    return await Promise.any(
      endpoints.map(async (url, i) => {
        const res = await doFetch(url, { signal: controllers[i].signal, headers: { 'user-agent': 'Arshia-Panel', accept: 'text/plain' } });
        if (!res.ok) throw new Error(`HTTP error from ${url}`);
        const ip = extractIp(url, await res.text());
        if (!ip) throw new Error(`no public ip from ${url}`);
        return ip;
      })
    );
  } catch {
    return null;
  } finally {
    timers.forEach(clearTimeout);
    controllers.forEach((c) => c.abort());
  }
}

// ---------------- resolver ----------------

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  /** Listening port (0/undefined for socket mode, where no port is added). */
  port?: number;
  basePath?: string;
  /** Origin learned from an earlier authenticated admin visit. */
  savedOrigin?: string | null;
  fetch?: FetchLike;
  timeoutMs?: number;
}

function envFlagOff(v: string | undefined): boolean {
  return !!v && ['0', 'false', 'no', 'off', 'disable', 'disabled'].includes(v.trim().toLowerCase());
}

/** Resolve without any network access (everything except discovery). Returns null when discovery is needed. */
export function resolveStatic(o: ResolveOptions): PublicUrl | null {
  const env = o.env ?? process.env;
  const port = o.port || undefined;
  const base = o.basePath ?? '';

  const fromValue = (name: PublicUrlSource, raw: string | undefined, defaultScheme?: 'https'): PublicUrl | null => {
    if (!raw || !raw.trim()) return null;
    let v = raw.trim();
    if (defaultScheme && !/^https?:\/\//i.test(v)) v = `${defaultScheme}://${v}`;
    const parsed = parseHostValue(v, port);
    if (!parsed) return null;
    const h = hostOfOrigin(parsed.origin);
    // 0.0.0.0 / :: are bind addresses — never usable. Only an explicit FORCE_HOST may be loopback/private.
    if (!h || isUnspecifiedHost(h)) return null;
    if (name !== 'FORCE_HOST' && !isPublicHostName(h)) return null;
    return buildPublicUrl(parsed.origin, base, name, parsed.path || '');
  };

  const saved = o.savedOrigin && /^https?:\/\/[^/\s]+$/.test(o.savedOrigin) && isPublicHostName(hostOfOrigin(o.savedOrigin)) ? o.savedOrigin : null;
  const savedIsDomain = !!saved && !net.isIP(hostOfOrigin(saved));
  const allocated = (v: string | undefined, src: PublicUrlSource) => (port && isPublicIp(v) ? buildPublicUrl(originFor(v.trim(), port), base, src) : null);

  return (
    fromValue('FORCE_HOST', env.FORCE_HOST) ??
    fromValue('PUBLIC_BASE_URL', env.PUBLIC_BASE_URL) ??
    fromValue('DOMAIN', env.DOMAIN) ??
    fromValue('RAILWAY_PUBLIC_DOMAIN', env.RAILWAY_PUBLIC_DOMAIN, 'https') ??
    fromValue('RENDER_EXTERNAL_URL', env.RENDER_EXTERNAL_URL, 'https') ??
    fromValue('REPLIT_DEV_DOMAIN', env.REPLIT_DEV_DOMAIN, 'https') ??
    // Amyrax: a domain the admin opened the panel with beats the host's allocated IP; a saved IP does not.
    (savedIsDomain ? buildPublicUrl(saved!, base, 'saved') : null) ??
    allocated(env.SERVER_IP, 'SERVER_IP') ??
    allocated(env.P_SERVER_IP, 'P_SERVER_IP') ??
    (saved ? buildPublicUrl(saved, base, 'saved') : null)
  );
}

export const FALLBACK_WARNING =
  'IP عمومی پیدا نشد؛ تا تنظیم FORCE_HOST (IP عمومی سرور) لینک کانفیگ ساخته نمی‌شود. / Public IP not detected — set FORCE_HOST to the server public IP; config links stay disabled until then.';

export async function resolvePublicUrl(o: ResolveOptions): Promise<PublicUrl> {
  const env = o.env ?? process.env;
  const s = resolveStatic(o);
  if (s) return s;
  const port = o.port || undefined;
  const base = o.basePath ?? '';
  if (port && !envFlagOff(env.PUBLIC_IP_DISCOVERY)) {
    const ip = await discoverPublicIp({ fetch: o.fetch, timeoutMs: o.timeoutMs });
    if (ip) return buildPublicUrl(originFor(ip, port), base, 'discovered');
  }
  return buildPublicUrl(originFor('127.0.0.1', port), base, 'fallback', '', FALLBACK_WARNING);
}

// ---------------- client link endpoint ----------------

export interface LinkHostInput {
  /** Settings → Network → link host ('' = auto). */
  linkHost: string;
  /** Settings → Network → link port (0 = auto). */
  linkPort: number;
  linkTls: boolean;
  /** Current resolved public URL. */
  publicUrl: PublicUrl | null;
  /** Port the single-port gateway actually listens on. */
  listenPort: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * The host/port/TLS put into every generated config and subscription (Amyrax `linkEndpoint`):
 *   host  = Settings link host → resolved public URL host (FORCE_HOST / domain / allocated / detected IP)
 *   port  = LINK_PORT env → Settings link port → port of the public URL (443/80 by scheme) → listen port
 *   tls   = LINK_TLS env → Settings link TLS → https public URL
 * Returns null instead of ever emitting 0.0.0.0 / ::, or a loopback/private address that was only a
 * fallback — clients cannot use those. An explicit FORCE_HOST (or link host) is honored as given.
 */
export function linkEndpoint(i: LinkHostInput): { host: string; port: number; tls: boolean } | null {
  const env = i.env ?? process.env;
  let host = i.linkHost.trim().replace(/^\[|\]$/g, '');
  let port = i.linkPort;
  let tls = i.linkTls;
  if (host) {
    if (isUnspecifiedHost(host)) return null;
  } else {
    const pub = i.publicUrl;
    if (!pub || pub.source === 'fallback') return null;
    let u: URL;
    try {
      u = new URL(pub.origin);
    } catch {
      return null;
    }
    host = u.hostname.replace(/^\[|\]$/g, '');
    if (!host || isUnspecifiedHost(host)) return null;
    if (pub.source !== 'FORCE_HOST' && !isPublicHostName(host)) return null;
    if (!port) port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    tls = tls || u.protocol === 'https:';
  }
  const envPort = Number(env.LINK_PORT);
  if (env.LINK_PORT && Number.isInteger(envPort) && envPort > 0 && envPort < 65536) port = envPort;
  if (env.LINK_TLS !== undefined && env.LINK_TLS.trim() !== '') tls = ['1', 'true', 'yes', 'on'].includes(env.LINK_TLS.trim().toLowerCase());
  if (!port) port = i.listenPort || (tls ? 443 : 80);
  return { host, port, tls };
}

/** Origin for a subscription URL, built from the same endpoint as the configs. */
export function linkOrigin(e: { host: string; port: number; tls: boolean }): string {
  return originFor(e.host, e.port, e.tls ? 'https' : 'http');
}

// ---------------- learning from admin visits ----------------

/**
 * Origin the admin's browser used, from Host / X-Forwarded-Host and the forwarded protocol.
 * Only called for authenticated admin requests. Returns null for loopback / private / invalid values.
 */
export function originFromRequest(headers: Record<string, string | string[] | undefined>, protocol: string): string | null {
  const first = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h)?.split(',')[0]?.trim() || '';
  const host = first(headers['x-forwarded-host']) || first(headers.host);
  if (!host || !isValidHostPort(host) || isLocalHost(host) || !isPublicHostName(host)) return null;
  const fproto = first(headers['x-forwarded-proto']).toLowerCase();
  const scheme = fproto === 'https' || protocol === 'https' ? 'https' : 'http';
  let h = host.toLowerCase();
  if ((scheme === 'https' && h.endsWith(':443')) || (scheme === 'http' && h.endsWith(':80'))) h = h.replace(/:\d+$/, '');
  return `${scheme}://${h}`;
}

/** Headers a reverse proxy / CDN edge adds. The single-port gateway hands admin HTTP connections to the panel
 *  untouched, so on a direct IP:port visit none of these are present. */
export const PROXY_HEADERS = ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'x-forwarded-port', 'forwarded', 'via', 'x-real-ip', 'cf-ray', 'cf-connecting-ip', 'cdn-loop', 'cf-visitor', 'true-client-ip'];

/** Headers a proxy/CDN adds, removed when the peer is not a trusted proxy. */
export function stripProxyHeaders<T extends Record<string, unknown>>(headers: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) if (!PROXY_HEADERS.includes(k.toLowerCase())) out[k] = v;
  return out as T;
}

const v4 = (ip: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
};

const inV4Cidr = (ip: string, cidr: string): boolean => {
  const [net, bitsRaw] = cidr.split('/');
  const a = v4(ip);
  const b = v4(net);
  if (!a || !b) return false;
  const bits = Number(bitsRaw);
  if (!(bits >= 0 && bits <= 32)) return false;
  const na = ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
  const nb = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (na & mask) === (nb & mask);
};

/**
 * Is the peer that opened this request a proxy we are willing to believe? Forwarded headers are only honoured
 * when it is — otherwise anyone could claim an HTTPS name or a host of their choosing and the panel would learn it.
 * `trustProxy` is Fastify's setting (default 'loopback'): false, true, a hop count, or a list of IPs/CIDRs/keywords.
 */
export function peerIsTrustedProxy(peer: string | undefined, trustProxy: boolean | number | string): boolean {
  if (trustProxy === false) return false;
  if (trustProxy === true) return true;
  const ip = (peer || '').replace(/^::ffff:/i, '');
  if (!ip) return false;
  const loopback = ip === '::1' || ip.startsWith('127.');
  const linklocal = ip.startsWith('169.254.') || /^fe[89ab]/i.test(ip);
  const uniquelocal = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || /^f[cd]/i.test(ip) || !v4(ip);
  // a hop count cannot be evaluated per connection here: only accept it from a local/private peer
  if (typeof trustProxy === 'number') return loopback || linklocal || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || ip === '::1';
  for (const raw of String(trustProxy).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (raw === 'loopback' && loopback) return true;
    if (raw === 'linklocal' && linklocal) return true;
    if ((raw === 'uniquelocal' || raw === 'private') && uniquelocal) return true;
    if (raw === ip) return true;
    if (raw.includes('/') && inV4Cidr(ip, raw)) return true;
  }
  return false;
}

export function viaProxy(headers: Record<string, string | string[] | undefined>): boolean {
  return PROXY_HEADERS.some((h) => headers[h] !== undefined && headers[h] !== '');
}

/**
 * Origin of a *direct* admin visit (browser → this server's IP or A name on the panel port), usable as the address
 * of the built-in Direct server. A visit through a reverse proxy or CDN edge (the Altare / Cloudflare HTTPS name)
 * says nothing about the direct address: its Host is the edge name and its port the edge's (80/443), so learning
 * it had put `edge-name:80` (no TLS) into every "Direct" config. Returns null for those, and for a Host whose port
 * is not one the panel is really reachable on (listen port, or the configured public link port behind NAT).
 */
export function directOriginFromRequest(
  headers: Record<string, string | string[] | undefined>,
  protocol: string,
  o: { listenPort?: number | null; linkPort?: number | null; httpsName?: string | null }
): string | null {
  if (viaProxy(headers)) return null;
  const origin = originFromRequest({ host: headers.host }, protocol);
  if (!origin) return null;
  return isDirectOrigin(origin, o) ? origin : null;
}

/** A saved / learned origin that can serve as the direct address: http, not the HTTPS (edge) name, on a real port. */
export function isDirectOrigin(origin: string, o: { listenPort?: number | null; linkPort?: number | null; httpsName?: string | null }): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (o.httpsName && host === o.httpsName.toLowerCase()) return false;
  const port = u.port ? Number(u.port) : 80;
  const ok = [o.listenPort, o.linkPort].filter((p): p is number => !!p);
  return ok.length === 0 || ok.includes(port);
}

/** Sources that a learned admin origin is allowed to replace at runtime. */
const LEARNABLE_OVER: PublicUrlSource[] = ['saved', 'learned', 'discovered', 'fallback'];

/** Keeps the current public URL and the origin learned from admin visits (persisted via the callbacks). */
export class PublicUrlService {
  private current: PublicUrl | null = null;
  private saved: string | null;

  constructor(
    private readonly basePath: string,
    private readonly persist: { load(): string | null; save(origin: string): void }
  ) {
    this.saved = persist.load();
  }

  get savedOrigin(): string | null {
    return this.saved;
  }

  get value(): PublicUrl | null {
    return this.current;
  }

  set(v: PublicUrl) {
    this.current = v;
  }

  /** Forget a saved origin that is not a usable direct address (e.g. an edge name learned by 1.2.x / 1.3.0). */
  discard(): string | null {
    const old = this.saved;
    if (!old) return null;
    this.saved = null;
    try {
      this.persist.save('');
    } catch {
      /* best effort */
    }
    if (this.current && (this.current.source === 'learned' || this.current.source === 'saved') && this.current.origin === old) this.current = null;
    return old;
  }

  /** Record the origin of an authenticated admin request. Returns true when it was new. */
  learn(origin: string | null): boolean {
    if (!origin || origin === this.saved) return false;
    this.saved = origin;
    try {
      this.persist.save(origin);
    } catch {
      /* best effort */
    }
    if (!this.current || LEARNABLE_OVER.includes(this.current.source)) this.current = buildPublicUrl(origin, this.basePath, 'learned');
    return true;
  }
}
