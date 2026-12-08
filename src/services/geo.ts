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

export class GeoService {
  private mem = new Map<string, GeoCountry>();
  private inflight = new Map<string, Promise<GeoCountry>>();

  constructor(private readonly store: CacheStore, private readonly providers: Array<[string, Provider]> = PROVIDERS, private readonly log: (m: string) => void = () => undefined) {}

  /** Cached country for a host or IP right now (never blocks; starts a lookup when missing or stale). */
  peek(host: string | null | undefined): GeoCountry {
    const h = (host || '').trim().toLowerCase();
    if (!h) return { code: null, name: null, ip: null, state: 'unknown', at: null };
    const c = this.cached(h);
    if (!c || this.stale(c)) void this.lookup(h).catch(() => undefined);
    return c ?? { code: null, name: null, ip: null, state: 'pending', at: null };
  }

  private stale(c: GeoCountry) {
    return !c.at || Date.now() - c.at > (c.state === 'ok' ? OK_TTL : FAIL_TTL);
  }

  private cached(h: string): GeoCountry | null {
    const m = this.mem.get(h);
    if (m) return m;
    try {
      const raw = this.store.getState(`geo:${h}`);
      if (raw) {
        const v = JSON.parse(raw) as GeoCountry;
        if (v && (v.code === null || COUNTRY_RE.test(v.code))) {
          this.mem.set(h, v);
          return v;
        }
      }
    } catch {
      /* corrupt cache entry: look up again */
    }
    return null;
  }

  /** Resolves the host to a public IP and asks the providers; the result (also "unknown") is cached. */
  lookup(host: string): Promise<GeoCountry> {
    const h = host.trim().toLowerCase();
    const running = this.inflight.get(h);
    if (running) return running;
    const p = this.doLookup(h).finally(() => this.inflight.delete(h));
    this.inflight.set(h, p);
    return p;
  }

  private async doLookup(h: string): Promise<GeoCountry> {
    let ip: string | null = net.isIP(h) ? h : null;
    if (!ip) {
      try {
        const all = await dns.lookup(h, { all: true });
        ip = all.map((a) => a.address).find((a) => isPublicIp(a)) ?? null;
      } catch {
        ip = null;
      }
    }
    let res: GeoCountry = { code: null, name: null, ip, state: 'unknown', at: Date.now() };
    if (ip && isPublicIp(ip)) {
      for (const [name, fn] of this.providers) {
        try {
          const r = await fn(ip);
          const code = r?.code?.toLowerCase();
          if (code && COUNTRY_RE.test(code)) {
            res = { code, name: r!.name, ip, state: 'ok', at: Date.now() };
            break;
          }
        } catch (e) {
          this.log(`geo: ${name} failed for ${ip}: ${(e as Error).message}`);
        }
      }
    }
    this.mem.set(h, res);
    try {
      this.store.setState(`geo:${h}`, JSON.stringify(res));
    } catch {
      /* read-only db: memory cache only */
    }
    return res;
  }
}
