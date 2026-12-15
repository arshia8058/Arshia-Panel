import net from 'node:net';
import dnsMod from 'node:dns/promises';
import type { SecretBox } from '../security/crypto.js';
import { isPublicIp } from './publicurl.js';
import { COUNTRY_RE, countryName } from './geo.js';

export type IpIntelIpType = 'Residential' | 'Datacenter' | 'Hosting' | 'Business' | 'Mobile' | 'Unknown';

export interface IpIntelSource {
  name: string;
  checkedAt: number;
  confidence: number;
}

export interface IpIntelProviderResult {
  provider: string;
  country: string | null;
  city: string | null;
  asn: string | null;
  isp: string | null;
  org: string | null;
  networkRange: string | null;
  ipType: IpIntelIpType;
  fraudScore: number | null;
  abuseReports: number | null;
  blacklistLists: string[];
  reverseDns: string | null;
  extra: Record<string, unknown>;
}

export interface IpIntelReport {
  ip: string;
  version: 4 | 6 | null;
  country: string | null;
  countryName: string | null;
  city: string | null;
  asn: string | null;
  isp: string | null;
  org: string | null;
  networkRange: string | null;
  ipType: IpIntelIpType;
  datacenter: boolean | null;
  reverseDns: string | null;
  dnsConsistent: boolean | null;
  blacklist: { listed: boolean; lists: string[] };
  abuseReports: number | null;
  fraudScore: number | null; // external
  reputation: 'clean' | 'suspicious' | 'bad' | 'unknown';
  lastChecked: number;
  sources: IpIntelSource[];
  providerData: IpIntelProviderResult[];
  qualityScore: number;
  qualityReasons: string[];
  differences: string[];
  serverIp: boolean;
}

interface CacheStore {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const TIMEOUT = 8000;
const OK_TTL = 30 * 60_000;
const FAIL_TTL = 5 * 60_000;
const KEY = 'ipintel:report:';
const KEYS_KEY = 'ipintel:keys';
const DNSBL = ['zen.spamhaus.org', 'bl.spamcop.net', 'b.barracudacentral.org'];

export function normaliseAsn(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return `AS${Math.trunc(v)}`;
  if (typeof v !== 'string') return null;
  const m = /(?:^|\s)AS(\d{1,10})(?:\s|$)/i.exec(v.trim()) ?? /^(?:AS)?(\d{1,10})$/i.exec(v.trim());
  return m ? `AS${m[1]}` : null;
}

function clean(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && s.length <= max ? s : null;
}

async function fetchJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<any> {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', 'user-agent': 'Arshia-Panel' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

type ProviderFn = (ip: string, ctx: { fetchImpl: typeof fetch; timeoutMs: number; key: string | null }) => Promise<IpIntelProviderResult | null>;

interface ProviderDef { id: string; label: string; requiresKey: boolean; run: ProviderFn; }

const providers: ProviderDef[] = [
  {
    id: 'ip-api', label: 'ip-api.com', requiresKey: false,
    run: async (ip, ctx) => {
      const url = `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,countryCode,regionName,city,lat,lon,isp,org,as,asname,reverse,mobile,proxy,hosting,query`;
      const j = await fetchJson(url, ctx.fetchImpl, ctx.timeoutMs);
      if (j?.status !== 'success') return null;
      const hosting = !!j.hosting;
      const mobile = !!j.mobile;
      const proxy = !!j.proxy;
      let ipType: IpIntelIpType = 'Unknown';
      if (mobile) ipType = 'Mobile';
      else if (hosting || proxy) ipType = 'Hosting';
      else if (j.isp) ipType = 'Residential';
      const lists: string[] = [];
      return {
        provider: 'ip-api.com',
        country: clean(j.countryCode, 2)?.toLowerCase() ?? null,
        city: clean(j.city),
        asn: normaliseAsn(j.as),
        isp: clean(j.isp),
        org: clean(j.org),
        networkRange: null,
        ipType,
        fraudScore: null,
        abuseReports: null,
        blacklistLists: lists,
        reverseDns: clean(j.reverse),
        extra: { region: clean(j.regionName), lat: j.lat, lon: j.lon, hosting, mobile, proxy, asname: clean(j.asname) }
      };
    }
  },
  {
    id: 'ipwho', label: 'ipwho.is', requiresKey: false,
    run: async (ip, ctx) => {
      const url = `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code,city,connection,asn`;
      const j = await fetchJson(url, ctx.fetchImpl, ctx.timeoutMs);
      if (!j?.success) return null;
      const conn = j.connection || {};
      const asnNum = conn.asn;
      const org = clean(conn.org);
      const isp = clean(conn.isp);
      let ipType: IpIntelIpType = 'Unknown';
      const t = String(conn.type || '').toLowerCase();
      if (t === 'mobile') ipType = 'Mobile';
      else if (t === 'hosting' || t === 'datacenter') ipType = 'Hosting';
      else if (t === 'business') ipType = 'Business';
      else if (t === 'residential') ipType = 'Residential';
      else if (isp) ipType = 'Residential';
      return {
        provider: 'ipwho.is',
        country: clean(j.country_code, 2)?.toLowerCase() ?? null,
        city: clean(j.city),
        asn: normaliseAsn(asnNum ?? org),
        isp,
        org,
        networkRange: null,
        ipType,
        fraudScore: null,
        abuseReports: null,
        blacklistLists: [],
        reverseDns: null,
        extra: { type: clean(conn.type), domain: clean(conn.domain) }
      };
    }
  },
  {
    id: 'ipapi-co', label: 'ipapi.co', requiresKey: false,
    run: async (ip, ctx) => {
      const url = `https://ipapi.co/${encodeURIComponent(ip)}/json/`;
      const j = await fetchJson(url, ctx.fetchImpl, ctx.timeoutMs);
      if (!j || j.error) return null;
      const org = clean(j.org);
      return {
        provider: 'ipapi.co',
        country: clean(j.country_code, 2)?.toLowerCase() ?? null,
        city: clean(j.city),
        asn: normaliseAsn(j.asn) ?? normaliseAsn(org),
        isp: null,
        org,
        networkRange: null,
        ipType: 'Unknown',
        fraudScore: null,
        abuseReports: null,
        blacklistLists: [],
        reverseDns: null,
        extra: { region: clean(j.region), postal: clean(j.postal), timezone: clean(j.timezone) }
      };
    }
  }
];

// Optional key-based providers
function ipqualityscoreProvider(key: string): ProviderDef {
  return {
    id: 'ipqualityscore', label: 'IPQualityScore', requiresKey: true,
    run: async (ip, ctx) => {
      const url = `https://ipqualityscore.com/api/json/ip/${encodeURIComponent(key)}/${encodeURIComponent(ip)}?strictness=1`;
      const j = await fetchJson(url, ctx.fetchImpl, ctx.timeoutMs);
      if (!j || j.success === false) return null;
      const fraud = typeof j.fraud_score === 'number' ? j.fraud_score : null;
      let ipType: IpIntelIpType = 'Unknown';
      if (j.mobile) ipType = 'Mobile';
      else if (j.is_crawler || j.proxy || j.vpn || j.tor) ipType = 'Datacenter';
      else if (j.hosting || j.datacenter) ipType = 'Hosting';
      else if (j.business) ipType = 'Business';
      else if (j.connection_type === 'Residential') ipType = 'Residential';
      const lists: string[] = [];
      if (j.blacklisted) lists.push('ipqualityscore');
      return {
        provider: 'IPQualityScore',
        country: clean(j.country_code, 2)?.toLowerCase() ?? null,
        city: clean(j.city),
        asn: normaliseAsn(j.ASN),
        isp: clean(j.ISP),
        org: clean(j.organization),
        networkRange: null,
        ipType,
        fraudScore: fraud,
        abuseReports: null,
        blacklistLists: lists,
        reverseDns: clean(j.reverse_dns),
        extra: { vpn: !!j.vpn, tor: !!j.tor, proxy: !!j.proxy, crawler: !!j.is_crawler, recent_abuse: !!j.recent_abuse }
      };
    }
  };
}

function proxycheckProvider(key: string): ProviderDef {
  return {
    id: 'proxycheck', label: 'ProxyCheck.io', requiresKey: true,
    run: async (ip, ctx) => {
      const k = key ? `&key=${encodeURIComponent(key)}` : '';
      const url = `https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&asn=1&node=1&risk=1&port=1&seen=1&days=7${k}`;
      const j = await fetchJson(url, ctx.fetchImpl, ctx.timeoutMs);
      const node = j?.[ip];
      if (!node || node.status === 'denied') return null;
      const risk = typeof node.risk === 'number' ? node.risk : (typeof node.risk === 'string' ? Number(node.risk) : null);
      let ipType: IpIntelIpType = 'Unknown';
      if (node.type === 'Mobile') ipType = 'Mobile';
      else if (node.type === 'Hosting' || node.proxy === 'yes') ipType = 'Hosting';
      else if (node.type === 'Business') ipType = 'Business';
      else if (node.type === 'Residential') ipType = 'Residential';
      const lists: string[] = [];
      if (node.proxy === 'yes') lists.push('proxycheck');
      return {
        provider: 'ProxyCheck.io',
        country: clean(node.isocode, 2)?.toLowerCase() ?? null,
        city: clean(node.city),
        asn: normaliseAsn(node.asn),
        isp: clean(node.provider),
        org: clean(node.provider),
        networkRange: null,
        ipType,
        fraudScore: risk,
        abuseReports: null,
        blacklistLists: lists,
        reverseDns: null,
        extra: { proxy: node.proxy, type: clean(node.type), operator: clean(node.operator) }
      };
    }
  };
}

export class IpIntelService {
  private mem = new Map<string, IpIntelReport>();
  private inflight = new Map<string, Promise<IpIntelReport>>();
  private fetchImpl: typeof fetch;
  private dns: typeof dnsMod;
  private box: SecretBox | null;
  private store: CacheStore;
  private log: (m: string) => void;
  private timeoutMs: number;

  constructor(opts: { store: CacheStore; box?: SecretBox | null; log?: (m: string) => void; fetchImpl?: typeof fetch; dnsImpl?: typeof dnsMod; timeoutMs?: number }) {
    this.store = opts.store;
    this.box = opts.box ?? null;
    this.log = opts.log ?? (() => undefined);
    this.fetchImpl = opts.fetchImpl ?? ((url: any, init?: any) => fetch(url, init));
    this.dns = opts.dnsImpl ?? dnsMod;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT;
  }

  private keys(): Record<string, string> {
    const raw = this.store.getState(KEYS_KEY);
    if (!raw) return {};
    try {
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(o)) {
        if (typeof v !== 'string') continue;
        try { out[k] = this.box ? this.box.decrypt(v) : v; } catch { out[k] = v; }
      }
      return out;
    } catch { return {}; }
  }

  setKeys(keys: Record<string, string>) {
    const enc: Record<string, string> = {};
    for (const [k, v] of Object.entries(keys)) {
      if (!v) continue;
      enc[k] = this.box ? this.box.encrypt(v) : v;
    }
    // merge with existing
    const cur = this.store.getState(KEYS_KEY);
    let base: Record<string, string> = {};
    try { if (cur) base = JSON.parse(cur); } catch {}
    const merged = { ...base, ...enc };
    // remove empties
    for (const k of Object.keys(merged)) if (!merged[k]) delete merged[k];
    this.store.setState(KEYS_KEY, JSON.stringify(merged));
  }

  getKeysMasked(): Record<string, boolean> {
    const k = this.keys();
    const out: Record<string, boolean> = {};
    for (const p of ['ipqualityscore', 'proxycheck', 'ipinfo']) out[p] = Boolean(k[p]);
    return out;
  }

  private activeProviders(): ProviderDef[] {
    const keys = this.keys();
    const list: ProviderDef[] = [...providers];
    if (keys.ipqualityscore) list.push(ipqualityscoreProvider(keys.ipqualityscore));
    if (keys.proxycheck) list.push(proxycheckProvider(keys.proxycheck));
    return list;
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) {
      await new Promise((r) => setTimeout(r, 300));
      return fn();
    }
  }

  async analyze(ipRaw: string): Promise<IpIntelReport> {
    const ip = ipRaw.trim().replace(/^\[|\]$/g, '');
    if (!net.isIP(ip)) {
      throw new Error('invalid IP');
    }
    if (!isPublicIp(ip)) {
      const rep: IpIntelReport = {
        ip, version: (net.isIP(ip) as 4 | 6 | 0) === 0 ? null : (net.isIP(ip) as 4 | 6),
        country: null, countryName: null, city: null, asn: null, isp: null, org: null, networkRange: null,
        ipType: 'Unknown', datacenter: null, reverseDns: null, dnsConsistent: null,
        blacklist: { listed: false, lists: [] }, abuseReports: null, fraudScore: null, reputation: 'unknown',
        lastChecked: Date.now(), sources: [], providerData: [], qualityScore: 0,
        qualityReasons: ['Private or non-public address: not analyzed'], differences: [], serverIp: false
      };
      this.mem.set(ip, rep);
      return rep;
    }
    const cached = this.cached(ip);
    if (cached && !this.stale(cached)) return cached;
    const running = this.inflight.get(ip);
    if (running) return running;
    const p = this.doAnalyze(ip).finally(() => this.inflight.delete(ip));
    this.inflight.set(ip, p);
    return p;
  }

  private async doAnalyze(ip: string): Promise<IpIntelReport> {
    const version = (net.isIP(ip) as 4 | 6 | 0);
    const v = version === 0 ? null : version;
    const providers = this.activeProviders();
    const results: IpIntelProviderResult[] = [];
    const checkedAt = Date.now();
    // run providers in parallel with concurrency limit (simple)
    const conc = 3;
    const queue = [...providers];
    const runOne = async (p: ProviderDef) => {
      try {
        const r = await this.withRetry(() => p.run(ip, { fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs, key: null }));
        if (r) results.push(r);
      } catch (e) {
        this.log(`ipintel: ${p.id} failed for ${ip}: ${(e as Error).message}`);
      }
    };
    // batch
    for (let i = 0; i < queue.length; i += conc) {
      await Promise.all(queue.slice(i, i + conc).map(runOne));
    }

    // reverse DNS
    let reverseDns: string | null = null;
    try {
      const names = await this.dns.reverse(ip);
      reverseDns = names && names.length ? names[0] : null;
    } catch {
      reverseDns = null;
    }
    // if providers gave reverse dns, prefer non-null
    for (const r of results) if (!reverseDns && r.reverseDns) reverseDns = r.reverseDns;

    // DNS consistency
    let dnsConsistent: boolean | null = null;
    if (reverseDns) {
      try {
        const addrs = await this.dns.lookup(reverseDns, { all: true });
        const list = Array.isArray(addrs) ? addrs.map((a: any) => a.address) : [addrs];
        dnsConsistent = list.includes(ip);
      } catch {
        dnsConsistent = false;
      }
    }

    // blacklist via DNSBL (IPv4 only)
    const lists: string[] = [];
    if (net.isIPv4(ip)) {
      const parts = ip.split('.').reverse().join('.');
      for (const zone of DNSBL) {
        try {
          await this.dns.resolve4(`${parts}.${zone}`);
          lists.push(zone);
        } catch {
          /* not listed */
        }
      }
    }
    // merge provider blacklist lists
    const allLists = new Set(lists);
    for (const r of results) for (const l of r.blacklistLists) allLists.add(l);
    const blacklistLists = [...allLists];

    // aggregate country/city by majority
    const countryVotes = new Map<string, number>();
    for (const r of results) if (r.country) countryVotes.set(r.country, (countryVotes.get(r.country) ?? 0) + 1);
    let country: string | null = null;
    const ranked = [...countryVotes.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) country = ranked[0][0];

    const cityVotes = new Map<string, number>();
    for (const r of results) if (r.city) cityVotes.set(r.city, (cityVotes.get(r.city) ?? 0) + 1);
    const cityRanked = [...cityVotes.entries()].sort((a, b) => b[1] - a[1]);
    const city = cityRanked.length ? cityRanked[0][0] : null;

    // ASN: first non-null
    const asn = results.map((r) => r.asn).find((a) => a) ?? null;
    const isp = results.map((r) => r.isp).find((a) => a) ?? null;
    const org = results.map((r) => r.org).find((a) => a) ?? null;
    const networkRange = results.map((r) => r.networkRange).find((a) => a) ?? null;

    // ipType: majority among providers
    const typeVotes = new Map<string, number>();
    for (const r of results) if (r.ipType !== 'Unknown') typeVotes.set(r.ipType, (typeVotes.get(r.ipType) ?? 0) + 1);
    const typeRanked = [...typeVotes.entries()].sort((a, b) => b[1] - a[1]);
    let ipType: IpIntelIpType = typeRanked.length ? (typeRanked[0][0] as IpIntelIpType) : 'Unknown';
    // hosting/datacenter keyword fallback
    if (ipType === 'Unknown' && org) {
      const low = org.toLowerCase();
      if (/hosting|datacenter|data center|cloud|server|vps|dedicated/.test(low)) ipType = 'Hosting';
    }

    const datacenter = ipType === 'Hosting' || ipType === 'Datacenter' ? true : (ipType === 'Unknown' ? null : false);

    // external fraud score: min? use max among providers that gave
    const fraudScores = results.map((r) => r.fraudScore).filter((n): n is number => typeof n === 'number');
    const fraudScore = fraudScores.length ? Math.max(...fraudScores) : null;

    const abuseReportsArr = results.map((r) => r.abuseReports).filter((n): n is number => typeof n === 'number');
    const abuseReports = abuseReportsArr.length ? Math.max(...abuseReportsArr) : null;

    // reputation
    let reputation: IpIntelReport['reputation'] = 'unknown';
    if (blacklistLists.length > 0 || (abuseReports ?? 0) > 0) reputation = 'bad';
    else if (fraudScore !== null && fraudScore >= 75) reputation = 'bad';
    else if (fraudScore !== null && fraudScore >= 40) reputation = 'suspicious';
    else if (results.length > 0) reputation = 'clean';

    // differences
    const differences: string[] = [];
    const countries = new Set(results.map((r) => r.country).filter(Boolean));
    if (countries.size > 1) differences.push(`Country differs between providers: ${[...countries].join(', ')}`);
    const types = new Set(results.map((r) => r.ipType).filter((t) => t !== 'Unknown'));
    if (types.size > 1) differences.push(`IP type differs: ${[...types].join(', ')}`);

    // quality score
    let score = 100;
    const reasons: string[] = [];
    if (blacklistLists.length > 0) {
      const pen = Math.min(60, blacklistLists.length * 40);
      score -= pen;
      reasons.push(`Blacklist listings: ${blacklistLists.join(', ')} (-${pen})`);
    }
    if (abuseReports && abuseReports > 0) {
      const pen = Math.min(30, abuseReports * 5);
      score -= pen;
      reasons.push(`Abuse reports: ${abuseReports} (-${pen})`);
    }
    if (dnsConsistent === false) {
      score -= 15;
      reasons.push('Reverse DNS inconsistent (-15)');
    }
    if (differences.length > 0) {
      score -= 10;
      reasons.push('Provider data differs (-10)');
    }
    const missing: string[] = [];
    if (!country) missing.push('country');
    if (!asn) missing.push('asn');
    if (!isp && !org) missing.push('isp/org');
    if (missing.length) {
      const pen = Math.min(20, missing.length * 5);
      score -= pen;
      reasons.push(`Missing data: ${missing.join(', ')} (-${pen})`);
    }
    if (fraudScore !== null && fraudScore >= 75) {
      score -= 10;
      reasons.push(`High external fraud score ${fraudScore} (-10)`);
    }
    score = Math.max(0, Math.min(100, score));
    if (reasons.length === 0) reasons.push('No negative factors detected');

    const report: IpIntelReport = {
      ip,
      version: v,
      country,
      countryName: country ? countryName(country) : null,
      city,
      asn,
      isp,
      org,
      networkRange,
      ipType,
      datacenter,
      reverseDns,
      dnsConsistent,
      blacklist: { listed: blacklistLists.length > 0, lists: blacklistLists },
      abuseReports,
      fraudScore,
      reputation,
      lastChecked: checkedAt,
      sources: results.map((r) => ({ name: r.provider, checkedAt, confidence: 0.7 })),
      providerData: results,
      qualityScore: score,
      qualityReasons: reasons,
      differences,
      serverIp: false
    };

    this.mem.set(ip, report);
    try {
      this.store.setState(KEY + ip, JSON.stringify(report));
    } catch { /* read-only */ }
    return report;
  }

  private cached(ip: string): IpIntelReport | null {
    const m = this.mem.get(ip);
    if (m) return m;
    try {
      const raw = this.store.getState(KEY + ip);
      if (raw) {
        const v = JSON.parse(raw) as IpIntelReport;
        if (v && v.ip === ip) {
          this.mem.set(ip, v);
          return v;
        }
      }
    } catch { /* corrupt */ }
    return null;
  }

  private stale(v: IpIntelReport): boolean {
    return Date.now() - (v.lastChecked ?? 0) > OK_TTL;
  }

  cachedCount(): number { return this.mem.size; }
}
