import { callJson, fail } from './http.js';
import type {
  CdnProvider,
  ProviderContext,
  ProviderRecord,
  ProviderZone,
  RecordInput,
  RecordType
} from './types.js';

/** ArvanCloud's current API host. The older api.arvancloud.ir no longer resolves. */
const BASE = 'https://napi.arvancloud.ir/cdn/4.0';

const headers = (ctx: ProviderContext) => ({ authorization: `apikey ${ctx.token}` });

/** Arvan answers { data, meta } (sometimes a bare array), and { message } on failure. */
function unwrap(r: { status: number; data: any }, what: string): any {
  const body = r.data;
  if (r.status >= 200 && r.status < 300) return body?.data !== undefined ? body.data : body;
  const message = typeof body?.message === 'string' ? body.message : `${what}: HTTP ${r.status}`;
  fail(r.status, message, typeof body?.errors === 'string' ? body.errors : undefined);
}

/** Arvan reports the NS a zone must use under one of these keys depending on the account type. */
function nameserversOf(z: any): string[] {
  const raw = z?.nsKeys ?? z?.nameservers ?? z?.ns_keys ?? z?.ns;
  const list: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') list.push(item);
      else if (item && typeof item.domain === 'string') list.push(item.domain);
      else if (item && typeof item.name === 'string') list.push(item.name);
    }
  } else if (typeof raw === 'string') {
    list.push(...raw.split(/[\s,]+/));
  }
  return [...new Set(list.map((n) => n.trim().toLowerCase()).filter(Boolean))].sort();
}

function zoneNameOf(z: any): string {
  return String(z?.domain ?? z?.name ?? z?.domain_name ?? '').toLowerCase();
}

function toZone(z: any): ProviderZone {
  const ssl = z?.ssl ?? z?.ssl_status ?? z?.certificate;
  const sslMode =
    typeof ssl === 'string' ? ssl
      : typeof ssl?.mode === 'string' ? ssl.mode
        : typeof z?.ssl_type === 'string' ? z.ssl_type
          : null;
  const status = String(z?.status ?? z?.domain_status ?? (z?.active === false ? 'pending' : 'active'));
  return {
    id: String(z?.id ?? zoneNameOf(z)),
    name: zoneNameOf(z),
    status,
    nameservers: nameserversOf(z),
    sslMode,
    paused: z?.suspend === true || z?.paused === true
  };
}

/** Arvan stores the value as an object per record type; flatten to the one string our UI edits. */
function contentOf(r: any): string {
  const v = r?.value ?? r?.content ?? r?.data;
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return '';
  const type = String(r?.type ?? '').toLowerCase();
  if (type === 'srv') {
    return [v.priority ?? 0, v.weight ?? 0, v.port ?? 0, v.target ?? ''].join(' ').trim();
  }
  const first =
    v.ip ?? v.host ?? v.text ?? v.cname ?? v.target ?? v.a ?? v.aaaa ?? v.mx ?? v.value ?? '';
  return typeof first === 'object' ? JSON.stringify(first) : String(first);
}

function fullName(name: string, zone: string): string {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n || n === '@') return zone;
  if (n === zone || n.endsWith(`.${zone}`)) return n;
  return `${n}.${zone}`;
}

function toRecord(r: any, zone: string): ProviderRecord {
  const type = String(r.type ?? '').toUpperCase() as RecordType;
  return {
    id: String(r.id),
    type,
    name: fullName(r.name, zone),
    content: contentOf(r),
    ttl: Number(r.ttl ?? 1200),
    proxied: r.cloud === true || r.proxied === true || r.cdn === true,
    priority: r.priority == null ? null : Number(r.priority)
  };
}

function recordBody(input: RecordInput, zone: string): Record<string, unknown> {
  const type = input.type.toLowerCase();
  const name = input.name.toLowerCase() === zone ? '@' : input.name.toLowerCase().replace(new RegExp(`\\.${zone}$`), '');
  const body: Record<string, unknown> = {
    type,
    name,
    ttl: input.ttl,
    cloud: input.proxied
  };
  if (type === 'a' || type === 'aaaa') body.value = { ip: input.content };
  else if (type === 'cname') body.value = { host: input.content };
  else if (type === 'txt') body.value = { text: input.content };
  else if (type === 'mx') {
    body.value = { host: input.content };
    body.priority = input.priority ?? 10;
  } else if (type === 'srv') {
    const [priority, weight, port, ...target] = input.content.trim().split(/\s+/);
    body.value = {
      priority: Number(priority ?? input.priority ?? 0),
      weight: Number(weight ?? 0),
      port: Number(port ?? 0),
      target: target.join(' ')
    };
    body.priority = Number(priority ?? input.priority ?? 0);
  } else body.value = { text: input.content };
  return body;
}

export const arvancloud: CdnProvider = {
  id: 'arvancloud',
  label: 'ArvanCloud',
  docsUrl: 'https://www.arvancloud.ir/fa/dev/api',
  tokenHint: {
    fa: 'از پنل ابر آروان → تنظیمات حساب → کلیدهای API یک کلید بساز (دسترسی CDN/DNS).',
    en: 'Create a key in ArvanCloud → account settings → API keys (CDN/DNS access).'
  },
  capabilities: {
    proxyToggle: true,
    sslStatus: true,
    nameservers: true,
    priority: true,
    recordTypes: ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV']
  },

  async verifyToken(ctx) {
    // /domains is the cheapest authenticated endpoint; it also proves the CDN scope is granted.
    const r = await callJson(ctx, { url: `${BASE}/domains?per_page=1`, headers: headers(ctx) });
    unwrap(r, 'verify');
    return { ok: true };
  },

  async listZones(ctx) {
    const out: ProviderZone[] = [];
    for (let page = 1; page <= 50; page++) {
      const r = await callJson(ctx, { url: `${BASE}/domains?page=${page}&per_page=50`, headers: headers(ctx) });
      const body = r.data;
      const zones = unwrap(r, 'listZones');
      if (!Array.isArray(zones)) break;
      for (const z of zones) out.push(toZone(z));
      const lastPage = Number(body?.meta?.last_page ?? body?.meta?.total_pages ?? 1);
      if (page >= lastPage || zones.length === 0) break;
    }
    return out;
  },

  async getZone(ctx, zoneId) {
    const r = await callJson(ctx, { url: `${BASE}/domains/${encodeURIComponent(zoneId)}`, headers: headers(ctx) });
    const zone = toZone(unwrap(r, 'getZone'));
    if (!zone.nameservers.length) {
      // Older accounts expose the NS only through the dedicated endpoint.
      try {
        const ns = await callJson(ctx, { url: `${BASE}/domains/${encodeURIComponent(zoneId)}/nameservers`, headers: headers(ctx) });
        const data = unwrap(ns, 'nameservers');
        zone.nameservers = nameserversOf({ nsKeys: data });
      } catch {
        /* no dedicated endpoint on this account: the zone object is all we have */
      }
    }
    return zone;
  },

  async listRecords(ctx, zoneId) {
    const r = await callJson(ctx, {
      url: `${BASE}/domains/${encodeURIComponent(zoneId)}/dns-records?per_page=200`,
      headers: headers(ctx)
    });
    const records = unwrap(r, 'listRecords');
    if (!Array.isArray(records)) return [];
    return records.map((rec: any) => toRecord(rec, zoneId.toLowerCase()));
  },

  async createRecord(ctx, zoneId, input) {
    const r = await callJson(ctx, {
      method: 'POST',
      url: `${BASE}/domains/${encodeURIComponent(zoneId)}/dns-records`,
      headers: headers(ctx),
      body: recordBody(input, zoneId.toLowerCase())
    });
    return toRecord(unwrap(r, 'createRecord'), zoneId.toLowerCase());
  },

  async updateRecord(ctx, zoneId, recordId, input) {
    const r = await callJson(ctx, {
      method: 'PUT',
      url: `${BASE}/domains/${encodeURIComponent(zoneId)}/dns-records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx),
      body: recordBody(input, zoneId.toLowerCase())
    });
    return toRecord(unwrap(r, 'updateRecord'), zoneId.toLowerCase());
  },

  async deleteRecord(ctx, zoneId, recordId) {
    const r = await callJson(ctx, {
      method: 'DELETE',
      url: `${BASE}/domains/${encodeURIComponent(zoneId)}/dns-records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx)
    });
    unwrap(r, 'deleteRecord');
  },

  async setProxy(ctx, zoneId, recordId, proxied) {
    const r = await callJson(ctx, {
      method: 'PATCH',
      url: `${BASE}/domains/${encodeURIComponent(zoneId)}/dns-records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx),
      body: { cloud: proxied }
    });
    return toRecord(unwrap(r, 'setProxy'), zoneId.toLowerCase());
  }
};
