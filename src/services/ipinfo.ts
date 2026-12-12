import net from 'node:net';
import { isPublicIp } from './publicurl.js';
import { COUNTRY_RE } from './geo.js';

/**
 * ISP / ASN / organisation of a source IP, looked up at runtime from free, key-less providers and cached per IP.
 *
 * Nothing here is guessed:
 *  - `isp` is filled only from a provider field that is an ISP/operator name (ipwho.is `connection.isp`,
 *    ip-api.com `isp`). `org` is kept separately: an organisation name is NOT presented as the operator.
 *  - `asn` is normalised to `AS<number>` and only kept when the answer really contains an AS number.
 *  - a private/loopback address is never looked up and never labelled with an operator.
 * The first successful provider wins; failures fall through to the next one. The cache lives in the settings
 * key/value store, so a restart does not hit the providers again.
 */
export interface IpInfo {
  ip: string;
  /** ISO 3166-1 alpha-2, lower case. */
  country: string | null;
  /** Operator / ISP name, only when a provider names it as such. */
  isp: string | null;
  /** Organisation that owns the address (may differ from the operator). */
  org: string | null;
  /** `AS<number>` or null. */
  asn: string | null;
  state: 'ok' | 'unknown' | 'pending';
  at: number | null;
}

interface CacheStore {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

interface ProviderAnswer {
  country?: string | null;
  isp?: string | null;
  org?: string | null;
  asn?: string | null;
}

const TIMEOUT = 5000;
const OK_TTL = 7 * 86_400_000;
const FAIL_TTL = 3600_000;
const KEY = 'ipinfo1:';
const ASN_RE = /^(?:AS)?(\d{1,10})$/i;

export function normaliseAsn(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return `AS${Math.trunc(v)}`;
  if (typeof v !== 'string') return null;
  // ip-api returns "AS12345 Org Name"; ipwho.is returns a number; ipapi.co returns "AS12345 Name"
  const m = /(?:^|\s)AS(\d{1,10})(?:\s|$)/i.exec(v.trim()) ?? ASN_RE.exec(v.trim());
  return m ? `AS${m[1]}` : null;
}

function clean(v: unknown, max = 120): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && s.length <= max ? s : null;
}

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { accept: 'application/json', 'user-agent': 'Arshia-Panel' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

type Provider = (ip: string) => Promise<ProviderAnswer | null>;

export const IP_INFO_PROVIDERS: Array<[string, Provider]> = [
  [
    'ipwho.is',
    async (ip) => {
      const j = await getJson(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code,connection.isp,connection.org,connection.asn`);
      if (!j?.success) return null;
      return {
        country: clean(j.country_code, 2),
        isp: clean(j.connection?.isp),
        org: clean(j.connection?.org),
        asn: normaliseAsn(j.connection?.asn)
      };
    }
  ],
  [
    'ip-api.com',
    async (ip) => {
      const j = await getJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,countryCode,isp,org,as`);
      if (j?.status !== 'success') return null;
      return { country: clean(j.countryCode, 2), isp: clean(j.isp), org: clean(j.org), asn: normaliseAsn(j.as) };
    }
  ],
  [
    'ipapi.co',
    async (ip) => {
      const j = await getJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`);
      if (!j || j.error) return null;
      // ipapi.co has no ISP field; `org` often starts with "AS<number> <name>"
      const org = clean(j.org);
      return { country: clean(j.country_code, 2), isp: null, org, asn: normaliseAsn(j.asn) ?? normaliseAsn(org) };
    }
  ]
];

export class IpInfoService {
  private mem = new Map<string, IpInfo>();
  private inflight = new Map<string, Promise<IpInfo>>();

  constructor(
    private readonly store: CacheStore,
    private readonly providers: Array<[string, Provider]> = IP_INFO_PROVIDERS,
    private readonly log: (m: string) => void = () => undefined
  ) {}

  /** Cached info right now; starts a background lookup when missing or stale. Never blocks. */
  peek(ip: string | null | undefined): IpInfo {
    const h = (ip || '').trim().replace(/^\[|\]$/g, '');
    if (!net.isIP(h) || !isPublicIp(h)) return unknown(h || null);
    const c = this.cached(h);
    if (!c) {
      void this.lookup(h).catch(() => undefined);
      return { ...unknown(h), state: 'pending' };
    }
    if (this.stale(c)) void this.lookup(h).catch(() => undefined);
    return c;
  }

  /** Waits for the answer (tests and the manual refresh); caches it. */
  lookup(ip: string): Promise<IpInfo> {
    const h = ip.trim();
    if (!net.isIP(h) || !isPublicIp(h)) return Promise.resolve(unknown(h));
    const running = this.inflight.get(h);
    if (running) return running;
    const p = this.doLookup(h).finally(() => this.inflight.delete(h));
    this.inflight.set(h, p);
    return p;
  }

  private async doLookup(ip: string): Promise<IpInfo> {
    // A failed lookup is cached with a timestamp too: otherwise it looks stale forever and every poll (8 s) would
    // query the providers again for the same unresolvable IP.
    let res: IpInfo = { ...unknown(ip), at: Date.now() };
    for (const [name, fn] of this.providers) {
      try {
        const a = await fn(ip);
        if (!a) continue;
        const country = a.country && COUNTRY_RE.test(a.country.toLowerCase()) ? a.country.toLowerCase() : null;
        if (!country && !a.isp && !a.org && !a.asn) continue;
        res = { ip, country, isp: a.isp ?? null, org: a.org ?? null, asn: a.asn ?? null, state: 'ok', at: Date.now() };
        break;
      } catch (e) {
        this.log(`ipinfo: ${name} failed for ${ip}: ${(e as Error).message}`);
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

  private cached(ip: string): IpInfo | null {
    const m = this.mem.get(ip);
    if (m) return m;
    try {
      const raw = this.store.getState(KEY + ip);
      if (raw) {
        const v = JSON.parse(raw) as IpInfo;
        if (v && v.ip === ip && (v.country === null || COUNTRY_RE.test(v.country))) {
          this.mem.set(ip, v);
          return v;
        }
      }
    } catch {
      /* corrupt cache entry: look up again */
    }
    return null;
  }

  private stale(v: IpInfo): boolean {
    return Date.now() - (v.at ?? 0) > (v.state === 'ok' ? OK_TTL : FAIL_TTL);
  }

  /** Number of cached entries (diagnostics). */
  cachedCount(): number {
    return this.mem.size;
  }
}

function unknown(ip: string | null): IpInfo {
  return { ip: ip ?? '', country: null, isp: null, org: null, asn: null, state: 'unknown', at: null };
}
