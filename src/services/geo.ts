import dns from 'node:dns/promises';
import net from 'node:net';
import { isPublicIp } from './publicurl.js';

/** Country of a server's public address, looked up at runtime (no GeoIP database is bundled). */
export interface GeoCountry {
  /** ISO 3166-1 alpha-2, lower case ("nl"); null = unknown (private address, lookup failed, not resolved yet). */
  code: string | null;
  /** English country name when the provider gave one. */
  name: string | null;
  /** Public IP the country was looked up for. */
  ip: string | null;
  /** Lookup state: ok | unknown (looked up, no answer) | pending (not looked up yet). */
  state: 'ok' | 'unknown' | 'pending';
  at: number | null;
}

interface CacheStore {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const OK_TTL = 7 * 86_400_000;
const FAIL_TTL = 3600_000;
const TIMEOUT = 5000;

type Provider = (ip: string) => Promise<{ code: string; name: string | null } | null>;

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { accept: 'application/json', 'user-agent': 'Arshia-Panel' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Free, key-less providers, tried in order; each answer is validated (two-letter code). */
export const PROVIDERS: Array<[string, Provider]> = [
  ['ipwho.is', async (ip) => { const j = await getJson(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code,country`); return j?.success && j.country_code ? { code: j.country_code, name: j.country || null } : null; }],
  ['api.country.is', async (ip) => { const j = await getJson(`https://api.country.is/${encodeURIComponent(ip)}`); return j?.country ? { code: j.country, name: null } : null; }],
  ['ipapi.co', async (ip) => { const j = await getJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`); return j?.country_code && !j.error ? { code: j.country_code, name: j.country_name || null } : null; }]
];

export const COUNTRY_RE = /^[a-z]{2}$/;

/** Emoji flag for a two-letter code (regional indicator pair); '' for unknown. */
export function emojiFlag(code: string | null | undefined): string {
  if (!code || !COUNTRY_RE.test(code)) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** English country name for a code, from the runtime's ICU data, so flag and name always agree. */
export function countryName(code: string | null): string | null {
  if (!code || !COUNTRY_RE.test(code)) return null;
  try {
    const n = new Intl.DisplayNames(['en'], { type: 'region' }).of(code.toUpperCase());
    return n && n.toUpperCase() !== code.toUpperCase() ? n : code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

/** Cache key version: 1.2.x / 1.3.0 cached per *host name* for 7 days (a name that pointed at a CDN edge kept its
 *  wrong country after the address was fixed). v2 caches per IP; old `geo:` entries are never read. */
const KEY = 'geo2:';
const HOST_TTL = 10 * 60_000;

export class GeoService {
  private mem = new Map<string, GeoCountry>();
  private inflight = new Map<string, Promise<GeoCountry>>();
  /** host name → its public IP (re-resolved every 10 min so a changed A record is followed). */
  private hosts = new Map<string, { ip: string | null; at: number }>();
  private resolving = new Set<string>();

  constructor(
    private readonly store: CacheStore,
    private readonly providers: Array<[string, Provider]> = PROVIDERS,
    private readonly log: (m: string) => void = () => undefined,
    private readonly resolve: (h: string) => Promise<string[]> = async (h) => (await dns.lookup(h, { all: true })).map((a) => a.address)
  ) {}

  /** Cached country for a host or IP right now (never blocks; starts a lookup when missing or stale). */
  peek(host: string | null | undefined): GeoCountry {
    const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return { code: null, name: null, ip: null, state: 'unknown', at: null };
    let ip: string | null;
    if (net.isIP(h)) ip = h;
    else {
      const e = this.hosts.get(h);
      if (!e || Date.now() - e.at > HOST_TTL) void this.resolveHost(h).catch(() => undefined);
      if (!e) return { code: null, name: null, ip: null, state: 'pending', at: null };
      ip = e.ip;
    }
    if (!ip || !isPublicIp(ip)) return { code: null, name: null, ip, state: 'unknown', at: Date.now() };
    const c = this.cached(ip);
    if (!c || this.stale(c)) void this.lookup(ip).catch(() => undefined);
    return c ?? { code: null, name: null, ip, state: 'pending', at: null };
  }

  private async resolveHost(h: string) {
    if (this.resolving.has(h)) return;
    this.resolving.add(h);
    try {
      let ip: string | null = null;
      try {
        ip = (await this.resolve(h)).find((a) => isPublicIp(a)) ?? null;
      } catch {
        ip = this.hosts.get(h)?.ip ?? null; // keep the last answer on a transient DNS failure
      }
      this.hosts.set(h, { ip, at: Date.now() });
      if (ip) await this.lookup(ip).catch(() => undefined);
    } finally {
      this.resolving.delete(h);
    }
  }

  private stale(c: GeoCountry) {
    return !c.at || Date.now() - c.at > (c.state === 'ok' ? OK_TTL : FAIL_TTL);
  }

  private cached(ip: string): GeoCountry | null {
    const m = this.mem.get(ip);
    if (m) return m;
    try {
      const raw = this.store.getState(KEY + ip);
      if (raw) {
        const v = JSON.parse(raw) as GeoCountry;
        if (v && v.ip === ip && (v.code === null || COUNTRY_RE.test(v.code))) {
          this.mem.set(ip, v);
          return v;
        }
      }
    } catch {
      /* corrupt cache entry: look up again */
    }
    return null;
  }

  /** Country of a host or IP, waiting for DNS and the providers (used by tests and the warm-up). */
  async lookupHost(host: string): Promise<GeoCountry> {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!net.isIP(h)) {
      await this.resolveHost(h);
      const ip = this.hosts.get(h)?.ip ?? null;
      if (!ip) return { code: null, name: null, ip: null, state: 'unknown', at: Date.now() };
      return this.cached(ip) ?? this.lookup(ip);
    }
    return this.lookup(h);
  }

  /** Asks every provider at once; the result (also "unknown") is cached per IP. */
  lookup(ip: string): Promise<GeoCountry> {
    const running = this.inflight.get(ip);
    if (running) return running;
    const p = this.doLookup(ip).finally(() => this.inflight.delete(ip));
    this.inflight.set(ip, p);
    return p;
  }

  /**
   * Consensus of the providers: the code given by most of the providers that answered wins only when no other code
   * got as many votes; a tie between different countries is "unknown" (never a guessed country). A single answer
   * (the others failed / rate-limited) is accepted. The name comes from the code, so flag and name agree.
   */
  private async doLookup(ip: string): Promise<GeoCountry> {
    let res: GeoCountry = { code: null, name: null, ip, state: 'unknown', at: Date.now() };
    if (isPublicIp(ip)) {
      const answers = await Promise.all(
        this.providers.map(async ([name, fn]) => {
          try {
            const code = (await fn(ip))?.code?.trim().toLowerCase();
            if (code && COUNTRY_RE.test(code)) return code;
            this.log(`geo: ${name} gave no country for ${ip}`);
          } catch (e) {
            this.log(`geo: ${name} failed for ${ip}: ${(e as Error).message}`);
          }
          return null;
        })
      );
      const votes = new Map<string, number>();
      for (const c of answers) if (c) votes.set(c, (votes.get(c) ?? 0) + 1);
      const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
      if (ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) {
        res = { code: ranked[0][0], name: countryName(ranked[0][0]), ip, state: 'ok', at: Date.now() };
      } else if (ranked.length > 1) {
        this.log(`geo: providers disagree for ${ip} (${ranked.map(([c, n]) => `${c}×${n}`).join(', ')}); country unknown`);
      }
    }
    this.mem.set(ip, res);
    try {
      this.store.setState(KEY + ip, JSON.stringify(res));
    } catch {
      /* read-only db: memory cache only */
    }
    return res;
  }
}
