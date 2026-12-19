import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

/**
 * Advanced user creation (independent Protocol / Domain-scheme / Security / Transport selection)
 * and operator config quotas (PART 1–4). Everything is checked against the real config generation
 * of the running panel, not against a hardcoded matrix.
 */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  process.env.PUBLIC_DOMAIN = 'panel.test';
  t.ctx.core.learnHttpsName('panel.test');
  call = api(t.app, await login(t.app));
  // this suite describes the explicit 'both' behaviour (direct + HTTPS for WS); the default with an HTTPS name
  // now routes WS/HTTPUpgrade/XHTTP to the HTTPS name only — opt back in so the existing assertions still hold
  const r = await call('PUT', '/api/admin/settings/network', { transportRoutes: { ws: 'both' } });
  expect(r.status).toBe(200);
});
afterAll(async () => {
  delete process.env.PUBLIC_DOMAIN;
  await t.close();
});

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

describe('config catalog (real, from the running server)', () => {
  it('lists every dimension with the real number of configs behind each value', async () => {
    const r = await call('GET', '/api/admin/config-catalog');
    expect(r.status).toBe(200);
    const c = r.json;
    for (const key of ['protocols', 'schemes', 'securities', 'transports']) expect(Array.isArray(c[key])).toBe(true);
    const value = (kind: string, v: string) => c[kind].find((x: any) => x.value === v);
    expect(value('protocols', 'vless').configs).toBeGreaterThan(0);
    expect(value('protocols', 'vmess').configs).toBeGreaterThan(0);
    expect(value('protocols', 'trojan').configs).toBeGreaterThan(0);
    expect(value('protocols', 'shadowsocks').configs).toBeGreaterThan(0);
    expect(value('transports', 'ws').configs).toBeGreaterThan(0);
    expect(value('transports', 'grpc').configs).toBeGreaterThan(0);
    expect(value('transports', 'xhttp').configs).toBeGreaterThan(0);
    expect(value('securities', 'tls').configs).toBeGreaterThan(0);
    expect(value('securities', 'reality').configs).toBeGreaterThan(0);
    // both schemes exist because an HTTPS name is configured and the Direct server is http
    expect(value('schemes', 'http').configs).toBeGreaterThan(0);
    expect(value('schemes', 'https').configs).toBeGreaterThan(0);
    // every combo the catalog reports is a real entry, and their sum is the total
    expect(c.combos.reduce((a: number, x: any) => a + x.configs, 0)).toBe(c.total);
    expect(c.total).toBeGreaterThan(20);
  });

  it('without an HTTPS name https has zero configs (and says why)', async () => {
    delete process.env.PUBLIC_DOMAIN;
    // forget a learned name (the setting is what learnHttpsName wrote)
    const st = (t.ctx.settings as any);
    st.setState('learnedHttpsName', '');
    const r = await call('GET', '/api/admin/config-catalog');
    expect(r.json.schemes.find((s: any) => s.value === 'https').configs).toBe(0);
    expect(r.json.warnings.join(' ')).toMatch(/HTTPS name/i);
    process.env.PUBLIC_DOMAIN = 'panel.test';
    t.ctx.core.learnHttpsName('panel.test');
  });
});

describe('selection preview', () => {
  it('counts the exact configs, one per valid combination, without duplicates', async () => {
    const r = await call('POST', '/api/admin/config-preview', { protocols: ['vless'], schemes: ['http'], securities: ['tls', 'none'], transports: ['ws'] });
    expect(r.status).toBe(200);
    const p = r.json;
    expect(p.count).toBeGreaterThan(0);
    expect(p.items.length).toBe(p.count);
    expect(sum(p.byProtocol)).toBe(p.count);
    expect(p.duplicates).toBe(0);
    // WS on the direct address offers WS and WS-0RTT, both counted as real configs
    expect(p.count).toBe(p.combos.reduce((a: number, c: any) => a + c.configs, 0));
    for (const it of p.items) {
      expect(it.protocol).toBe('vless');
      expect(it.scheme).toBe('http');
      expect(it.transport).toBe('ws');
      expect(it.security === 'tls' || it.security === 'none').toBe(true);
    }
  });

  it('reports incompatible combinations instead of silently dropping them', async () => {
    const r = await call('POST', '/api/admin/config-preview', { protocols: ['vless'], schemes: ['https'], securities: ['none', 'tls'], transports: ['grpc', 'ws'] });
    expect(r.status).toBe(200);
    // gRPC cannot pass the HTTPS edge: it must appear as incompatible with a reason
    expect(r.json.incompatible.some((x: any) => x.transport === 'grpc' && /gRPC/i.test(x.reason))).toBe(true);
    expect(r.json.items.every((x: any) => x.transport !== 'grpc')).toBe(true);
  });

  it('respects every dimension independently (VLESS+VMess · https · tls · ws+xhttp)', async () => {
    const r = await call('POST', '/api/admin/config-preview', { protocols: ['vless', 'vmess'], schemes: ['https'], securities: ['tls'], transports: ['ws', 'xhttp'] });
    const p = r.json;
    expect(p.count).toBeGreaterThan(0);
    for (const it of p.items) {
      expect(['vless', 'vmess']).toContain(it.protocol);
      expect(it.scheme).toBe('https');
      expect(it.security).toBe('tls');
      expect(['ws', 'xhttp']).toContain(it.transport);
    }
    expect(Object.keys(p.byProtocol).sort()).toEqual(['vless', 'vmess']);
  });
});

describe('user created with a selection really gets only those configs', () => {
  it('legacy body (no selection fields) keeps every config', async () => {
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    const u = await call('POST', '/api/admin/users', { username: 'legacy1', quotaGb: 1, days: 10, allowedProtocols: ['vless'] });
    expect(u.status).toBe(200);
    expect(u.json.configCount).toBe(cat.protocols.find((p: any) => p.value === 'vless').configs);
    const cfgs = await call('GET', `/api/admin/users/${u.json.id}/configs`);
    expect(cfgs.json.items.length).toBe(u.json.configCount);
    expect(cfgs.json.items.every((c: any) => c.protocol === 'vless')).toBe(true);
    expect(u.json.allowedSchemes).toEqual(['http', 'https']);
  });

  it('stores the selection and filters every link by it', async () => {
    const r = await call('POST', '/api/admin/users', {
      username: 'pick1', quotaGb: 1, days: 10, allowedProtocols: ['vless'],
      allowedSchemes: ['https'], allowedSecurities: ['tls'], allowedTransports: ['ws']
    });
    expect(r.status).toBe(200);
    const cfgs = (await call('GET', `/api/admin/users/${r.json.id}/configs`)).json.items;
    expect(cfgs.length).toBe(r.json.configCount);
    expect(cfgs.length).toBeGreaterThan(0);
    for (const c of cfgs) {
      const link = new URL(c.link);
      expect(link.protocol).toBe('vless:');
      expect(link.searchParams.get('security')).toBe('tls');
      expect(link.searchParams.get('type')).toBe('ws');
      expect(c.server).toMatch(/HTTPS/i);
    }
    // the subscription itself carries exactly those
    const token = (await call('GET', `/api/admin/users/${r.json.id}`)).json.subscription.urls[0].url.split('/sub/')[1];
    const sub = await t.app.inject({ url: `/sub/${token}?format=plain` });
    const lines = sub.body.trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(cfgs.length);
  });

  it('rejects a selection that produces no config at all', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'empty1', allowedProtocols: ['mtproto'], allowedSchemes: ['https'] });
    expect(r.status).toBe(400);
  });
});

describe('operator config quota (PART 4)', () => {
  let opCookie: string;
  let opId: number;

  it('owner creates an operator with an explicit limit; the limit is required', async () => {
    expect((await call('POST', '/api/admin/admins', { username: 'op0', password: 'Operator-Pass-1', role: 'operator' })).status).toBe(400);
    const r = await call('POST', '/api/admin/admins', { username: 'op1', password: 'Operator-Pass-1', role: 'operator', configLimit: 3 });
    expect(r.status).toBe(200);
    expect(r.json.configLimit).toBe(3);
    expect(r.json.configUsed).toBe(0);
    opId = r.json.id;
    // v1.12.0: an operator also needs byte credit; an operator user must have a real quota
    expect((await call('PUT', `/api/admin/operators/${opId}`, { quotaGb: 10 })).status).toBe(200);
    opCookie = await login(t.app, 'op1', 'Operator-Pass-1');
  });

  it('counts real configs, blocks over-limit creates, and frees capacity on delete', async () => {
    const op = api(t.app, opCookie);
    const p = (await op('POST', '/api/admin/config-preview', { protocols: ['vless'], schemes: ['http'], securities: ['none', 'tls'], transports: ['ws'] })).json;
    expect(p.quota.fits).toBe(true);
    expect(p.count).toBe(2); // WS + WS-0RTT on the direct address
    expect((await op('POST', '/api/admin/users', { username: 'opu1', quotaGb: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'], allowedTransports: ['ws'] })).status).toBe(200);
    expect((await op('POST', '/api/admin/users', { username: 'opu2', quotaGb: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'], allowedTransports: ['ws'] })).status).toBe(409);
    // usage is visible to the owner and to the operator's own quota view
    const list = (await call('GET', '/api/admin/admins')).json.items;
    expect(list.find((a: any) => a.id === opId).configUsed).toBe(2);
    const full = (await op('POST', '/api/admin/config-preview', { protocols: ['vless'], transports: ['ws'] })).json;
    expect(full.quota.used).toBe(2);
    expect(full.quota.remaining).toBe(1);
    // deleting the user frees its 2 configs
    const uid = (await op('GET', '/api/admin/users?search=opu1')).json.items[0].id;
    expect((await op('DELETE', `/api/admin/users/${uid}`)).status).toBe(200);
    expect((await op('POST', '/api/admin/users', { username: 'opu2', quotaGb: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'], allowedTransports: ['ws'] })).status).toBe(200);
  });

  it('a selection change that would exceed the cap is refused and leaves usage untouched', async () => {
    const op = api(t.app, opCookie);
    const u = (await op('GET', '/api/admin/users?search=opu2')).json.items[0];
    expect(u.configCount).toBe(2);
    // grow 2 -> 4 (direct WS/0RTT + HTTPS WS/0RTT): over the operator's 3-config cap
    expect((await op('PUT', `/api/admin/users/${u.id}`, { allowedSchemes: ['http', 'https'] })).status).toBe(409);
    expect(t.ctx.core.users.get(u.id)!.configCount).toBe(2);
    expect(t.ctx.core.users.get(u.id)!.allowedSchemes).toEqual(['http']);
    // a same-size edit (or one that frees configs) goes through
    expect((await op('PUT', `/api/admin/users/${u.id}`, { note: 'edited' })).status).toBe(200);
    // the refused request did not consume or leak capacity
    expect((await call('GET', '/api/admin/admins')).json.items.find((x: any) => x.id === opId).configUsed).toBe(2);
  });

  it('unlimited only with the owner’s explicit choice; operators cannot change limits', async () => {
    const un = await call('POST', '/api/admin/admins', { username: 'op2', password: 'Operator-Pass-2', role: 'operator', configLimit: -1 });
    expect(un.status).toBe(200);
    expect(un.json.configLimit).toBe(-1);
    const op = api(t.app, await login(t.app, 'op2', 'Operator-Pass-2'));
    expect((await op('PUT', `/api/admin/admins/${un.json.id}`, { configLimit: 999 })).status).toBe(403);
    expect((await op('PUT', '/api/admin/admins/1', { configLimit: 999 })).status).toBe(403);
    // the owner changes it
    const ch = await call('PUT', `/api/admin/admins/${un.json.id}`, { configLimit: 50 });
    expect(ch.status).toBe(200);
    expect(ch.json.configLimit).toBe(50);
    // a limit below current usage is refused
    expect((await call('PUT', `/api/admin/admins/${opId}`, { configLimit: 0 })).status).toBe(400);
  });

  it('two simultaneous creates cannot both pass the last slot', async () => {
    const r = await call('POST', '/api/admin/admins', { username: 'op3', password: 'Operator-Pass-3', role: 'operator', configLimit: 2 });
    expect((await call('PUT', `/api/admin/operators/${r.json.id}`, { quotaGb: 10 })).status).toBe(200);
    const op = api(t.app, await login(t.app, 'op3', 'Operator-Pass-3'));
    const body = { quotaGb: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'], allowedTransports: ['ws'] };
    const [a, b] = await Promise.all([op('POST', '/api/admin/users', { username: 'race1', ...body }), op('POST', '/api/admin/users', { username: 'race2', ...body })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await call('GET', `/api/admin/admins`)).json.items.find((x: any) => x.id === r.json.id).configUsed).toBe(2);
  });

  it('owner-created users are not bound by any operator limit', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'ownerfree', allowedProtocols: ['vless', 'vmess'] });
    expect(r.status).toBe(200);
    expect(r.json.configCount).toBeGreaterThan(10);
  });

  it('recount realigns stored counts with the live server', async () => {
    const r = await call('POST', '/api/admin/config-recount');
    expect(r.status).toBe(200);
    expect(r.json.configs).toBeGreaterThan(0);
    for (const u of t.ctx.core.users.all()) {
      expect(u.configCount).toBe(t.ctx.core.previewSelection(t.ctx.core.users.get(u.id) ? { protocols: u.allowedProtocols, schemes: u.allowedSchemes as any, securities: u.allowedSecurities as any, transports: u.allowedTransports as any } : (undefined as any), { username: u.username, userId: u.id }).count);
    }
  });
});

describe('existing behaviour preserved', () => {
  it('the owner still creates users with no selection fields and gets the full matrix', async () => {
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    const u = await call('POST', '/api/admin/users', { username: `full${Date.now() % 10000}` });
    expect(u.status).toBe(200);
    expect(u.json.configCount).toBe(cat.total);
    expect(ADMIN.username).toBe('owner');
  });
});
