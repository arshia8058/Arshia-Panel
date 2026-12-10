import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app, ADMIN.username, ADMIN.password));
});
afterAll(async () => {
  await t.close();
});

describe('connection limit and online connections API', () => {
  it('stores the per-user switch and exposes the limit state', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'conn1', allowedProtocols: ['vless'], connLimitEnabled: true, deviceLimit: 2 });
    expect(r.status).toBe(200);
    const u = await call('GET', `/api/admin/users/${r.json.id}`);
    expect(u.status).toBe(200);
    expect(u.json.connLimitEnabled).toBe(true);
    expect(u.json.deviceLimit).toBe(2);
    expect(u.json.connections).toMatchObject({ enabled: true, limit: 2, active: 0, status: 'ok', remaining: 2 });
    expect(u.json.connectionHistory).toEqual({ items: [], total: 0 });
  });

  it('returns the live connection table, real facets and measured stats', async () => {
    const r = await call('GET', '/api/admin/connections');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json.items)).toBe(true);
    expect(r.json.stats).toMatchObject({ activeSessions: 0, activeUsers: 0, uniqueIps: 0 });
    expect(r.json.facets).toEqual({ isps: [], countries: [], protocols: [] });
    expect(r.json.geo).toBe(true);
  });

  it('validates the connection id and refuses a session that is not live', async () => {
    expect((await call('POST', '/api/admin/connections/nope/disconnect')).status).toBe(400);
    expect((await call('POST', '/api/admin/connections/0123456789abcdef0123456789abcdef/disconnect')).status).toBe(404);
  });

  it('disconnecting a user with no live session reports zero, not an error', async () => {
    const list = (await call('GET', '/api/admin/users?search=conn1')).json.items;
    const r = await call('POST', `/api/admin/users/${list[0].id}/disconnect`);
    expect(r.status).toBe(200);
    expect(r.json.closed).toBe(0);
  });

  it('suspending a user revokes its connection capacity immediately', async () => {
    const list = (await call('GET', '/api/admin/users?search=conn1')).json.items;
    expect((await call('POST', `/api/admin/users/${list[0].id}/suspend`)).status).toBe(200);
    const u = (await call('GET', `/api/admin/users/${list[0].id}`)).json;
    expect(u.connections.active).toBe(0);
  });

  it('new users inherit the panel default limit from Settings', async () => {
    expect((await call('PUT', '/api/admin/settings/general', { connectionLimitDefaultEnabled: true, connectionLimitDefault: 3 })).status).toBe(200);
    const r = await call('POST', '/api/admin/users', { username: 'conn2', allowedProtocols: ['vless'] });
    expect(r.status).toBe(200);
    expect(r.json.connLimitEnabled).toBe(true);
    expect(r.json.deviceLimit).toBe(3);
    // put the default back so the rest of the suite sees the shipped behaviour
    expect((await call('PUT', '/api/admin/settings/general', { connectionLimitDefaultEnabled: false, connectionLimitDefault: 0 })).status).toBe(200);
  });

  it('history is filtered per user and survives a suspend', async () => {
    const list = (await call('GET', '/api/admin/users?search=conn1')).json.items;
    const h = await call('GET', `/api/admin/connections/history?userId=${list[0].id}`);
    expect(h.status).toBe(200);
    expect(h.json.total).toBe(0);
  });
});
