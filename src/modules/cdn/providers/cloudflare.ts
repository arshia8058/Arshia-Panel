import { callJson, fail } from './http.js';
import type {
  CdnProvider,
  ProviderContext,
  ProviderRecord,
  ProviderZone,
  RecordInput,
  RecordType
} from './types.js';

const BASE = 'https://api.cloudflare.com/client/v4';

const headers = (ctx: ProviderContext) => ({ authorization: `Bearer ${ctx.token}` });

/** Cloudflare wraps everything in { success, result, errors }. Unwrap or throw with its own message. */
function unwrap(r: { status: number; data: any }, what: string): any {
  const body = r.data;
  if (r.status >= 200 && r.status < 300 && body?.success !== false) return body?.result;
  const first = Array.isArray(body?.errors) ? body.errors[0] : null;
  const message = first?.message ? String(first.message) : `${what}: HTTP ${r.status}`;
  fail(r.status, message, first?.code != null ? `code ${first.code}` : undefined);
}

function pageInfo(body: any): { page: number; totalPages: number } {
  const p = body?.result_info ?? {};
  return { page: Number(p.page ?? 1), totalPages: Number(p.total_pages ?? 1) };
}

function toZone(z: any): ProviderZone {
  return {
    id: String(z.id),
    name: String(z.name),
    status: String(z.status ?? 'unknown'),
    nameservers: Array.isArray(z.nameservers) ? z.nameservers.map((n: string) => n.toLowerCase()).sort() : [],
    sslMode: typeof z.ssl_mode === 'string' ? z.ssl_mode : null,
    paused: Boolean(z.paused)
  };
}

function toRecord(r: any): ProviderRecord {
  const type = String(r.type).toUpperCase() as RecordType;
  return {
    id: String(r.id),
    type,
    name: String(r.name).toLowerCase(),
    content: String(r.content ?? ''),
    ttl: Number(r.ttl ?? 1),
    proxied: Boolean(r.proxied),
    priority: r.priority == null ? null : Number(r.priority)
  };
}

/** Cloudflare needs SRV/MX priorities both as a field and, for SRV, inside the content string. */
function recordBody(input: RecordInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: input.type,
    name: input.name,
    ttl: input.ttl,
    content: input.content
  };
  if (input.type === 'MX') body.priority = input.priority ?? 10;
  if (input.type === 'SRV') {
    // content is "priority weight port target"; Cloudflare wants it structured under `data`.
    const [priority, weight, port, ...target] = input.content.trim().split(/\s+/);
    body.data = {
      priority: Number(priority ?? input.priority ?? 0),
      weight: Number(weight ?? 0),
      port: Number(port ?? 0),
      target: target.join(' ')
    };
  }
  // Proxy (the orange cloud) exists only for A/AAAA/CNAME.
  if (input.type === 'A' || input.type === 'AAAA' || input.type === 'CNAME') body.proxied = input.proxied;
  return body;
}

export const cloudflare: CdnProvider = {
  id: 'cloudflare',
  label: 'Cloudflare',
  docsUrl: 'https://dash.cloudflare.com/profile/api-tokens',
  tokenHint: {
    fa: 'توکن با دسترسی Zone:Read و DNS:Edit بساز (My Profile → API Tokens).',
    en: 'Create a token with Zone:Read and DNS:Edit (My Profile → API Tokens).'
  },
  capabilities: {
    proxyToggle: true,
    sslStatus: true,
    nameservers: true,
    priority: true,
    recordTypes: ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV']
  },

  async verifyToken(ctx) {
    const r = await callJson(ctx, { url: `${BASE}/user/tokens/verify`, headers: headers(ctx) });
    const result = unwrap(r, 'verify');
    if (result?.status !== 'active') fail(200, `وضعیت توکن: ${result?.status ?? 'نامشخص'}`, 'token not active');
    return { ok: true, account: result?.id ? String(result.id) : undefined };
  },

  async listZones(ctx) {
    const out: ProviderZone[] = [];
    for (let page = 1; page <= 50; page++) {
      const r = await callJson(ctx, { url: `${BASE}/zones?per_page=50&page=${page}`, headers: headers(ctx) });
      const body = r.data;
      const zones = unwrap(r, 'listZones');
      if (!Array.isArray(zones)) break;
      for (const z of zones) out.push(toZone(z));
      const { page: cur, totalPages } = pageInfo(body);
      if (cur >= totalPages || zones.length === 0) break;
    }
    return out;
  },

  async getZone(ctx, zoneId) {
    const r = await callJson(ctx, { url: `${BASE}/zones/${encodeURIComponent(zoneId)}`, headers: headers(ctx) });
    const zone = toZone(unwrap(r, 'getZone'));
    // The zone object does not always carry ssl_mode; read the setting when the token allows it.
    try {
      const s = await callJson(ctx, { url: `${BASE}/zones/${encodeURIComponent(zoneId)}/settings/ssl`, headers: headers(ctx) });
      const value = unwrap(s, 'sslMode')?.value;
      if (typeof value === 'string') zone.sslMode = value;
    } catch {
      /* a token without SSL:Read still lists the zone; sslMode stays null instead of failing the page */
    }
    return zone;
  },

  async listRecords(ctx, zoneId) {
    const out: ProviderRecord[] = [];
    for (let page = 1; page <= 100; page++) {
      const r = await callJson(ctx, {
        url: `${BASE}/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=100&page=${page}`,
        headers: headers(ctx)
      });
      const body = r.data;
      const records = unwrap(r, 'listRecords');
      if (!Array.isArray(records)) break;
      for (const rec of records) out.push(toRecord(rec));
      const { page: cur, totalPages } = pageInfo(body);
      if (cur >= totalPages || records.length === 0) break;
    }
    return out;
  },

  async createRecord(ctx, zoneId, input) {
    const r = await callJson(ctx, {
      method: 'POST',
      url: `${BASE}/zones/${encodeURIComponent(zoneId)}/dns_records`,
      headers: headers(ctx),
      body: recordBody(input)
    });
    return toRecord(unwrap(r, 'createRecord'));
  },

  async updateRecord(ctx, zoneId, recordId, input) {
    const r = await callJson(ctx, {
      method: 'PATCH',
      url: `${BASE}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx),
      body: recordBody(input)
    });
    return toRecord(unwrap(r, 'updateRecord'));
  },

  async deleteRecord(ctx, zoneId, recordId) {
    const r = await callJson(ctx, {
      method: 'DELETE',
      url: `${BASE}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx)
    });
    unwrap(r, 'deleteRecord');
  },

  async setProxy(ctx, zoneId, recordId, proxied) {
    const r = await callJson(ctx, {
      method: 'PATCH',
      url: `${BASE}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      headers: headers(ctx),
      body: { proxied }
    });
    return toRecord(unwrap(r, 'setProxy'));
  }
};
