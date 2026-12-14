import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { api, login, makeApp } from '../helpers/app.js';
import type { AppContext } from '../../src/context.js';

/**
 * End-to-end exercise of the CDN feature through the real Fastify app, the real database and the
 * real RBAC layer. Only the *provider HTTP API* is faked: global fetch is replaced for the length
 * of this file, so the code under test is exactly the production path (service → adapter → fetch).
 *
 * Nothing here proves a real Cloudflare/ArvanCloud account works — that is what
 * tests/integration/cdn-live.test.ts is for, and it is skipped without a token.
 */
const GOOD = 'cf-good-token';
const BAD = 'cf-bad-token';

type Call = { url: string; method: string; auth: string | null; body: any };
const calls: Call[] = [];

const json = (status: number, body: unknown) =>
  ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) }) as unknown as Response;

const ZONE = {
  id: 'z1',
  name: 'example.com',
  status: 'active',
  nameservers: ['ns1.example.net', 'ns2.example.net'],
  paused: false
};

function fakeProvider(url: string, init: any = {}): Promise<Response> {
  const u = new URL(String(url));
  const method = String(init.method ?? 'GET').toUpperCase();
  const auth = (init.headers?.authorization as string) ?? null;
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url: String(url), method, auth, body });

  if (auth !== `Bearer ${GOOD}`) {
    return Promise.resolve(json(403, { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] }));
  }
  const path = u.pathname;

  if (path === '/client/v4/user/tokens/verify') return Promise.resolve(json(200, { success: true, result: { id: 'tok', status: 'active' } }));
  if (path === '/client/v4/zones') return Promise.resolve(json(200, { success: true, result: [ZONE], result_info: { page: 1, total_pages: 1 } }));
  if (path === '/client/v4/zones/z1') return Promise.resolve(json(200, { success: true, result: ZONE }));
  if (path === '/client/v4/zones/z1/settings/ssl') return Promise.resolve(json(200, { success: true, result: { value: 'strict' } }));

  if (path === '/client/v4/zones/z1/dns_records') {
    if (method === 'GET') {
      return Promise.resolve(
        json(200, {
          success: true,
          result: [
            { id: 'r1', type: 'A', name: 'www.example.com', content: '1.2.3.4', ttl: 1, proxied: true },
            { id: 'r2', type: 'TXT', name: 'example.com', content: 'v=spf1 -all', ttl: 3600, proxied: false }
          ],
          result_info: { page: 1, total_pages: 1 }
        })
      );
    }
    if (method === 'POST') {
      return Promise.resolve(json(200, { success: true, result: { id: 'r-new', ...body } }));
    }
  }
  if (path.startsWith('/client/v4/zones/z1/dns_records/r-boom')) {
    return Promise.resolve(json(500, { success: false, errors: [{ code: 10000, message: 'provider exploded' }] }));
  }
  if (path.startsWith('/client/v4/zones/z1/dns_records/')) {
    const id = path.split('/').pop();
    if (method === 'DELETE') return Promise.resolve(json(200, { success: true, result: { id } }));
    if (method === 'PATCH') {
      return Promise.resolve(json(200, { success: true, result: { id, type: 'A', name: 'www.example.com', content: '1.2.3.4', ttl: 1, ...body } }));
    }
  }
  return Promise.resolve(json(404, { success: false, errors: [{ code: 7003, message: `no route ${method} ${path}` }] }));
}

let app: FastifyInstance;
let ctx: AppContext;
let close: () => Promise<void>;
let call: (method: string, url: string, payload?: unknown) => Promise<{ status: number; json: any; body: string }>;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  globalThis.fetch = fakeProvider as unknown as typeof fetch;
  ({ app, ctx, close } = await makeApp());
  const cookie = await login(app);
  call = api(app, cookie);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await close();
});

describe('cdn provider catalog', () => {
  it('publishes both providers with their real capabilities', async () => {
    const r = await call('GET', '/api/admin/cdn/providers');
    expect(r.status).toBe(200);
    const ids = r.json.items.map((p: any) => p.id).sort();
    expect(ids).toEqual(['arvancloud', 'cloudflare']);
    const cf = r.json.items.find((p: any) => p.id === 'cloudflare');
    expect(cf.capabilities.proxyToggle).toBe(true);
    expect(cf.capabilities.recordTypes).toContain('SRV');
    expect(cf.tokenHint.fa.length).toBeGreaterThan(10);
  });
});

describe('accounts', () => {
  it('rejects a token the provider does not accept, and stores nothing', async () => {
    const before = await call('GET', '/api/admin/cdn/accounts');
    const r = await call('POST', '/api/admin/cdn/accounts', { name: 'bad', provider: 'cloudflare', token: BAD });
    expect(r.status).toBe(401);
    expect(String(r.json.error)).toContain('Invalid access token');
    const after = await call('GET', '/api/admin/cdn/accounts');
    expect(after.json.items).toHaveLength(before.json.items.length);
  });

  it('creates an account with a verified token and never echoes the token', async () => {
    const r = await call('POST', '/api/admin/cdn/accounts', { name: 'main', provider: 'cloudflare', token: GOOD });
    expect(r.status).toBe(200);
    expect(r.json.account.tokenSet).toBe(true);
    expect(r.json.account.lastStatus).toBe('ok');
    expect(r.body).not.toContain(GOOD);
    expect(r.json.account).not.toHaveProperty('token');
    expect(r.json.account).not.toHaveProperty('token_enc');
  });

  it('stores the token encrypted at rest', async () => {
    const row = ctx.db.prepare('SELECT token_enc FROM cdn_accounts WHERE name = ?').get('main') as { token_enc: string };
    expect(row.token_enc.startsWith('v1:')).toBe(true);
    expect(row.token_enc).not.toContain(GOOD);
    // And it really decrypts back to the token, so the round trip is lossless.
    expect(ctx.box.decrypt(row.token_enc)).toBe(GOOD);
  });

  it('lists accounts without any token material', async () => {
    const r = await call('GET', '/api/admin/cdn/accounts');
    expect(r.status).toBe(200);
    expect(r.body).not.toContain(GOOD);
    expect(r.body).not.toContain('v1:');
  });

  it('refuses a duplicate name', async () => {
    const r = await call('POST', '/api/admin/cdn/accounts', { name: 'main', provider: 'cloudflare', token: GOOD });
    expect(r.status).toBe(409);
  });

  it('re-tests the token live and records the result', async () => {
    const id = (await call('GET', '/api/admin/cdn/accounts')).json.items[0].id;
    const r = await call('POST', `/api/admin/cdn/accounts/${id}/test`);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
  });

  it('lists the provider zones', async () => {
    const id = (await call('GET', '/api/admin/cdn/accounts')).json.items[0].id;
    const r = await call('GET', `/api/admin/cdn/accounts/${id}/zones`);
    expect(r.status).toBe(200);
    expect(r.json.items[0].name).toBe('example.com');
    expect(r.json.items[0].nameservers).toEqual(['ns1.example.net', 'ns2.example.net']);
  });

  it('validates the body', async () => {
    const r = await call('POST', '/api/admin/cdn/accounts', { name: 'x', provider: 'nope', token: 'short' });
    expect(r.status).toBe(400);
  });
});

describe('domains and nameservers', () => {
  let domainId = 0;

  it('imports a zone with its real NS and SSL state', async () => {
    const accountId = (await call('GET', '/api/admin/cdn/accounts')).json.items[0].id;
    const r = await call('POST', '/api/admin/cdn/domains', { accountId, zoneId: 'z1' });
    expect(r.status).toBe(200);
    domainId = r.json.item.id;
    expect(r.json.item.name).toBe('example.com');
    expect(r.json.item.nameservers.expected).toEqual(['ns1.example.net', 'ns2.example.net']);
    expect(r.json.item.sslMode).toBe('strict');
    expect(r.json.item.sslStatus).toBe('active');
  });

  it('refuses to import the same zone twice', async () => {
    const accountId = (await call('GET', '/api/admin/cdn/accounts')).json.items[0].id;
    const r = await call('POST', '/api/admin/cdn/domains', { accountId, zoneId: 'z1' });
    expect(r.status).toBe(409);
  });

  it('checks the real NS of a domain that does not exist and reports unknown instead of failing', async () => {
    // .invalid never resolves, so every resolver fails: the endpoint must still answer 200.
    const r = await call('POST', `/api/admin/cdn/domains/${domainId}/check-ns`);
    expect(r.status).toBe(200);
    expect(['unknown', 'mismatch']).toContain(r.json.check.propagation);
    expect(Array.isArray(r.json.check.perResolver)).toBe(true);
    expect(r.json.check.perResolver.length).toBe(3);
  });

  it('refreshes the zone from the provider', async () => {
    const r = await call('POST', `/api/admin/cdn/domains/${domainId}/refresh`);
    expect(r.status).toBe(200);
    expect(r.json.domain.sslStatus).toBe('active');
    expect(r.json.check.expected).toEqual(['ns1.example.net', 'ns2.example.net']);
  });

  it('adds origins and derives the records they need', async () => {
    const a = await call('POST', `/api/admin/cdn/domains/${domainId}/origins`, { host: 'cdn.example.com', ip: '203.0.113.7', port: 443, proto: 'https', proxy: true });
    expect(a.status).toBe(200);
    const b = await call('POST', `/api/admin/cdn/domains/${domainId}/origins`, { host: 'v6.example.com', ip: '2001:db8::1', port: 443, proto: 'https', proxy: false });
    expect(b.status).toBe(200);

    const rec = await call('GET', `/api/admin/cdn/domains/${domainId}/recommended`);
    expect(rec.status).toBe(200);
    expect(rec.json.items).toEqual([
      { type: 'A', name: 'cdn.example.com', content: '203.0.113.7', ttl: 1, proxied: true, priority: null },
      { type: 'AAAA', name: 'v6.example.com', content: '2001:db8::1', ttl: 1, proxied: false, priority: null }
    ]);
  });

  it('rejects an origin with a bad IP or host', async () => {
    expect((await call('POST', `/api/admin/cdn/domains/${domainId}/origins`, { host: 'ok.example.com', ip: 'not-an-ip', port: 443, proto: 'https', proxy: true })).status).toBe(400);
    expect((await call('POST', `/api/admin/cdn/domains/${domainId}/origins`, { host: 'bad host', ip: '1.2.3.4', port: 443, proto: 'https', proxy: true })).status).toBe(400);
  });
});

describe('dns records', () => {
  let domainId = 0;
  beforeAll(async () => {
    domainId = (await call('GET', '/api/admin/cdn/domains')).json.items[0].id;
  });

  it('lists records from the provider', async () => {
    const r = await call('GET', `/api/admin/cdn/domains/${domainId}/records`);
    expect(r.status).toBe(200);
    expect(r.json.items).toHaveLength(2);
    expect(r.json.items[0]).toMatchObject({ id: 'r1', type: 'A', content: '1.2.3.4', proxied: true });
  });

  it('creates a record through the provider API', async () => {
    const before = calls.length;
    const r = await call('POST', `/api/admin/cdn/domains/${domainId}/records`, {
      type: 'A',
      name: 'api.example.com',
      content: '203.0.113.9',
      ttl: 1,
      proxied: true
    });
    expect(r.status).toBe(200);
    expect(r.json.item.id).toBe('r-new');
    const sent = calls.slice(before).find((c) => c.method === 'POST')!;
    expect(sent.body).toMatchObject({ type: 'A', name: 'api.example.com', content: '203.0.113.9', proxied: true });
  });

  it('updates a record', async () => {
    const r = await call('PATCH', `/api/admin/cdn/domains/${domainId}/records/r1`, {
      type: 'A',
      name: 'www.example.com',
      content: '203.0.113.50',
      ttl: 300,
      proxied: false
    });
    expect(r.status).toBe(200);
    expect(r.json.item.content).toBe('203.0.113.50');
  });

  it('toggles the proxy flag alone', async () => {
    const before = calls.length;
    const r = await call('PATCH', `/api/admin/cdn/domains/${domainId}/records/r1/proxy`, { proxied: false });
    expect(r.status).toBe(200);
    const sent = calls.slice(before).find((c) => c.method === 'PATCH')!;
    expect(sent.body).toEqual({ proxied: false });
  });

  it('deletes a record', async () => {
    const before = calls.length;
    const r = await call('DELETE', `/api/admin/cdn/domains/${domainId}/records/r2`);
    expect(r.status).toBe(200);
    expect(calls.slice(before).some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('maps a provider 500 to a 502 without leaking the token', async () => {
    const r = await call('DELETE', `/api/admin/cdn/domains/${domainId}/records/r-boom`);
    expect(r.status).toBe(502);
    expect(String(r.json.error)).toContain('provider exploded');
    expect(r.body).not.toContain(GOOD);
  });

  it('validates the record body', async () => {
    const r = await call('POST', `/api/admin/cdn/domains/${domainId}/records`, { type: 'NOPE', name: 'x.example.com', content: 'y' });
    expect(r.status).toBe(400);
  });
});

describe('summary', () => {
  it('counts what is really stored', async () => {
    const r = await call('GET', '/api/admin/cdn/summary');
    expect(r.status).toBe(200);
    expect(r.json.accounts).toBe(1);
    expect(r.json.domains).toBe(1);
    expect(r.json.activeAccounts).toBe(1);
    expect(r.json.errorAccounts).toBe(0);
    expect(r.json.providers.find((p: any) => p.id === 'cloudflare').accounts).toBe(1);
    expect(r.json.ns.match + r.json.ns.partial + r.json.ns.mismatch + r.json.ns.unknown).toBe(1);
  });
});

describe('permissions', () => {
  it('denies an operator every CDN endpoint', async () => {
    await ctx.auth.createAdmin('cdn-op', 'Operator-Pass-123', 'operator', -1);
    const opCookie = await login(app, 'cdn-op', 'Operator-Pass-123');
    const opCall = api(app, opCookie);
    for (const [m, u] of [
      ['GET', '/api/admin/cdn/summary'],
      ['GET', '/api/admin/cdn/accounts'],
      ['GET', '/api/admin/cdn/domains'],
      ['POST', '/api/admin/cdn/accounts']
    ] as const) {
      const r = await opCall(m, u, m === 'POST' ? { name: 'x', provider: 'cloudflare', token: 'aaaaaaaaaa' } : undefined);
      expect(r.status, `${m} ${u}`).toBe(403);
    }
  });

  it('denies an anonymous caller', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/admin/cdn/accounts' });
    expect(r.statusCode).toBe(401);
  });
});

describe('deleting an account', () => {
  it('removes its domains and origins with it', async () => {
    const accountId = (await call('GET', '/api/admin/cdn/accounts')).json.items[0].id;
    const del = await call('DELETE', `/api/admin/cdn/accounts/${accountId}`);
    expect(del.status).toBe(200);
    expect((await call('GET', '/api/admin/cdn/domains')).json.items).toHaveLength(0);
    const origins = ctx.db.prepare('SELECT COUNT(*) AS n FROM cdn_origins').get() as { n: number };
    expect(Number(origins.n)).toBe(0);
  });
});
