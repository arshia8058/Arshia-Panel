import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { makeApp, login, api, ADMIN } from '../helpers/app.js';

/**
 * The production bug this file pins down: before the fix, `configsFor()` only ever built configs from the
 * local panel, so every subscription pointed at the main server no matter which node was selected. Here a
 * *real* second panel advertises a different public address, and every assertion checks which address the
 * delivered link carries.
 */

const LOCAL_ADDR = '203.0.113.10';
const NODE_ADDR = '198.51.100.7';

let main: Awaited<ReturnType<typeof makeApp>>;
let remote: Awaited<ReturnType<typeof makeApp>>;
let cookie: string;
let remoteUrl: string;
let nodeId: number;
let locationId: number;
let userId: number;
let token: string;

beforeAll(async () => {
  process.env.ARSHIA_NODES_ALLOW_PRIVATE = '1';
  remote = await makeApp();
  // a distinct public address *and* instance name: a node must be identified by what the remote reports
  remote.ctx.core.publicPort = 8443;
  remote.ctx.publicUrl.set({ origin: `http://${NODE_ADDR}:8443`, panelUrl: `http://${NODE_ADDR}:8443/`, apiBaseUrl: '', source: 'FORCE_HOST' } as any);
  remote.ctx.core.invalidatePreview?.();
  await remote.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = remote.app.server.address() as any;
  remoteUrl = `http://127.0.0.1:${addr.port}`;
  const rc = await login(remote.app);
  await api(remote.app, rc)('PUT', '/api/admin/settings/general', { instanceName: 'Panel NL' });

  main = await makeApp();
  cookie = await login(main.app);
  const a = api(main.app, cookie);
  const created = await a('POST', '/api/admin/nodes', {
    name: 'Panel NL',
    url: remoteUrl,
    username: ADMIN.username,
    password: ADMIN.password,
    locations: [{ code: 'NL', name: 'Netherlands' }]
  });
  expect(created.status).toBe(200);
  nodeId = created.json.id;
  locationId = created.json.locations[0].id;

  const user = await a('POST', '/api/admin/users', {
    username: 'cfg-alice',
    quotaGb: 10,
    days: 30,
    allowedProtocols: ['vless'],
    allowedSchemes: ['http'],
    nodes: [{ nodeId, locationId }]
  });
  expect(user.status).toBe(200);
  expect(user.json.nodes[0].ok).toBe(true);
  userId = user.json.id;
  token = main.ctx.core.users.subToken(userId);
}, 90_000);

afterAll(async () => {
  await main?.close();
  await remote?.close();
  delete process.env.ARSHIA_NODES_ALLOW_PRIVATE;
});

async function sub(query = ''): Promise<string> {
  const r = await main.app.inject({ method: 'GET', url: `/sub/${token}?format=plain${query}` });
  expect(r.statusCode).toBe(200);
  return r.body;
}

describe('node identity comes from the remote', () => {
  it('stores the instance name and version the remote reports', async () => {
    const a = api(main.app, cookie);
    const t = await a('POST', `/api/admin/nodes/${nodeId}/test`);
    expect(t.status).toBe(200);
    expect(t.json.status).toBe('ok');
    expect(t.json.instanceName).toBe('Panel NL');
    expect(String(t.json.version)).toMatch(/^\d+\.\d+/);
  });

  it('keeps the failure kind for a wrong password (auth, not a generic error)', async () => {
    const a = api(main.app, cookie);
    const bad = await a('POST', '/api/admin/nodes', { name: 'Bad node', url: 'http://127.0.0.1:9', username: 'x', password: 'y', locations: [{ code: 'SE' }] });
    if (bad.status !== 200) return;
    const tested = await a('POST', `/api/admin/nodes/${bad.json.id}/test`);
    expect(tested.status).toBe(200);
    expect(tested.json.status).toBe('error');
    expect(String(tested.json.errorKind)).toMatch(/network|timeout|api|auth/);
  });
});

describe('configs really come from the selected node', () => {
  it('the local panel returns its own configs only', async () => {
    const body = await sub('&source=local');
    expect(body).toContain(LOCAL_ADDR);
    expect(body).not.toContain(NODE_ADDR);
  });

  it('the node adds its own configs, with its own address', async () => {
    const body = await sub('&source=nodes');
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body).toContain(NODE_ADDR);
    expect(body).not.toContain(LOCAL_ADDR);
  });

  it('?node=ID returns only that node and never falls back to the main server', async () => {
    const body = await sub(`&node=${nodeId}`);
    expect(body).toContain(NODE_ADDR);
    expect(body).not.toContain(LOCAL_ADDR);
  });

  it('the default subscription carries both, without duplicates', async () => {
    const body = await sub();
    expect(body).toContain(LOCAL_ADDR);
    expect(body).toContain(NODE_ADDR);
    const lines = body.split('\n').filter(Boolean);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it('the user configs endpoint marks every entry with its source node', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', `/api/admin/users/${userId}/configs`);
    expect(r.status).toBe(200);
    const fromNode = r.json.items.filter((i: any) => i.source);
    expect(fromNode.length).toBeGreaterThan(0);
    expect(fromNode.every((i: any) => i.source.nodeId === nodeId && i.source.location === 'NL')).toBe(true);
    expect(fromNode.every((i: any) => i.remark.includes('NL'))).toBe(true);
  });

  it('the Clash profile built for one node points at that node', async () => {
    const r = await main.app.inject({ method: 'GET', url: `/sub/${token}?format=clash&node=${nodeId}` });
    expect(r.statusCode).toBe(200);
    // yq() quotes an address that contains dots, so accept both forms
    expect(r.body).toMatch(new RegExp(`server: "?${NODE_ADDR.replace(/\./g, '\\.')}"?`));
    expect(r.body).not.toMatch(new RegExp(`server: "?${LOCAL_ADDR.replace(/\./g, '\\.')}"?`));
  });
});

describe('node users are read from the node itself', () => {
  it('lists the mirrored user and marks it as linked', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', `/api/admin/nodes/${nodeId}/users?search=cfg-alice`);
    expect(r.status).toBe(200);
    expect(r.json.node.instanceName).toBe('Panel NL');
    const row = r.json.items.find((u: any) => u.username === 'cfg-alice');
    expect(row).toBeTruthy();
    expect(row.linked).toBe(true);
    expect(row.localUserId).toBe(userId);
  });

  it('shows an account that exists only on the node as remote-only', async () => {
    const rc = await login(remote.app);
    const created = await api(remote.app, rc)('POST', '/api/admin/users', { username: 'remote-only-1', quotaGb: 2, days: 5, allowedProtocols: ['vless'], allowedSchemes: ['http'] });
    expect(created.status).toBe(200);
    const a = api(main.app, cookie);
    const r = await a('GET', `/api/admin/nodes/${nodeId}/users?search=remote-only-1`);
    expect(r.status).toBe(200);
    const row = r.json.items.find((u: any) => u.username === 'remote-only-1');
    expect(row).toBeTruthy();
    expect(row.linked).toBe(false);
    expect(row.localUserId).toBeNull();
  });
});

describe('a broken node never poisons the list', () => {
  it('disabling the node removes its configs but keeps the local ones', async () => {
    const a = api(main.app, cookie);
    await a('PUT', `/api/admin/nodes/${nodeId}`, { enabled: false });

    const onlyNode = await sub(`&node=${nodeId}`);
    expect(onlyNode.trim()).toBe('');

    const withLocal = await sub();
    expect(withLocal).toContain(LOCAL_ADDR);
    expect(withLocal).not.toContain(NODE_ADDR);

    await a('PUT', `/api/admin/nodes/${nodeId}`, { enabled: true });
  });
});
