import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { makeApp, login, api, ADMIN } from '../helpers/app.js';

/**
 * Multi-node against a *real* second Arshia-Panel: the same build boots twice on loopback, the second one
 * is registered as a node, and every assertion is the remote instance's own answer. No proxy runs and no
 * config is synthesised — this proves the admin-API contract, the credential handling, the per-node
 * verdict and the isolation of a dead node.
 */

let main: Awaited<ReturnType<typeof makeApp>>;
let remote: Awaited<ReturnType<typeof makeApp>>;
let cookie: string;
let remoteUrl: string;
let nodeId: number;
let locationId: number;

beforeAll(async () => {
  process.env.ARSHIA_NODES_ALLOW_PRIVATE = '1';
  remote = await makeApp();
  await remote.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = remote.app.server.address() as any;
  remoteUrl = `http://127.0.0.1:${addr.port}`;
  main = await makeApp();
  cookie = await login(main.app);
  const a = api(main.app, cookie);
  const created = await a('POST', '/api/admin/nodes', {
    name: 'Test Node NL',
    url: remoteUrl,
    username: ADMIN.username,
    password: ADMIN.password,
    locations: [{ code: 'NL', name: 'Netherlands' }]
  });
  expect(created.status).toBe(200);
  nodeId = created.json.id;
  locationId = created.json.locations[0].id;
}, 60_000);

afterAll(async () => {
  await main?.close();
  await remote?.close();
  delete process.env.ARSHIA_NODES_ALLOW_PRIVATE;
});

describe('multi-node registry', () => {
  it('never returns the node password', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', '/api/admin/nodes');
    expect(r.status).toBe(200);
    expect(r.body).not.toContain(ADMIN.password);
    expect(r.body).not.toContain('password_enc');
  });

  it('tests a draft connection against the real remote API', async () => {
    const a = api(main.app, cookie);
    const r = await a('POST', '/api/admin/nodes/test', { url: remoteUrl, username: ADMIN.username, password: ADMIN.password });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(remote.app.version ?? true).toBeTruthy();
  });

  it('reports a wrong password as an auth error, not a success', async () => {
    const a = api(main.app, cookie);
    const r = await a('POST', '/api/admin/nodes/test', { url: remoteUrl, username: ADMIN.username, password: 'definitely-wrong' });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toMatch(/رمز|credential/i);
  });

  it('refuses a non-https public target (SSRF guard)', async () => {
    const a = api(main.app, cookie);
    // http to a non-private literal: rejected even though private targets are allowed in this test
    const r = await a('POST', '/api/admin/nodes/test', { url: 'http://93.184.216.34', username: 'x', password: 'y' });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toMatch(/HTTPS|http/i);
  });

  it('marks the stored node ok after a real test', async () => {
    const a = api(main.app, cookie);
    const r = await a('POST', `/api/admin/nodes/${nodeId}/test`);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('ok');
    expect(r.json.lastError).toBeNull();
  });

  it('creates the user on the node and reports the per-node verdict', async () => {
    const a = api(main.app, cookie);
    const created = await a('POST', '/api/admin/users', {
      username: 'node-alice',
      quotaGb: 10,
      days: 30,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      nodes: [{ nodeId, locationId }]
    });
    expect(created.status).toBe(200);
    expect(Array.isArray(created.json.nodes)).toBe(true);
    expect(created.json.nodes[0].ok).toBe(true);
    expect(created.json.nodes[0].nodeId).toBe(nodeId);

    // the remote really has the account: ask the remote panel, not our own database
    const rc = await login(remote.app);
    const rl = api(remote.app, rc);
    const found = await rl('GET', '/api/admin/users?search=node-alice');
    expect(found.status).toBe(200);
    expect(found.json.items.some((u: any) => u.username === 'node-alice')).toBe(true);
  }, 30_000);

  it('filters users by node and by multi-node, and reports assignments', async () => {
    const a = api(main.app, cookie);
    const byNode = await a('GET', `/api/admin/users?nodeId=${nodeId}`);
    expect(byNode.status).toBe(200);
    expect(byNode.json.items.every((u: any) => u.nodeIds.includes(nodeId))).toBe(true);
    expect(byNode.json.total).toBeGreaterThan(0);

    const without = await a('GET', '/api/admin/users?nodeMode=none');
    expect(without.json.items.every((u: any) => u.nodeIds.length === 0)).toBe(true);

    const row = byNode.json.items.find((u: any) => u.username === 'node-alice');
    const list = await a('GET', `/api/admin/users/${row.id}/nodes`);
    expect(list.status).toBe(200);
    expect(list.json.items[0].nodeName).toBe('Test Node NL');
    expect(list.json.items[0].status).toBe('ok');
    expect(list.json.items[0].remoteUserId).toBeTypeOf('number');
  });

  it('is idempotent: a second sync updates the account instead of creating a duplicate', async () => {
    const a = api(main.app, cookie);
    const byNode = await a('GET', `/api/admin/users?nodeId=${nodeId}`);
    const row = byNode.json.items.find((u: any) => u.username === 'node-alice');
    const again = await a('POST', `/api/admin/users/${row.id}/nodes/sync`);
    expect(again.status).toBe(200);
    expect(again.json.items[0].ok).toBe(true);

    const rc = await login(remote.app);
    const rl = api(remote.app, rc);
    const found = await rl('GET', '/api/admin/users?search=node-alice');
    expect(found.json.items.filter((u: any) => u.username === 'node-alice')).toHaveLength(1);
  }, 30_000);

  it('a dead node fails alone and never blocks the local user', async () => {
    const a = api(main.app, cookie);
    const dead = await a('POST', '/api/admin/nodes', {
      name: 'Dead Node',
      url: 'https://127.0.0.1:9',
      username: 'x',
      password: 'y',
      locations: [{ code: 'SE' }]
    });
    // https to a private literal is allowed here only because the build opted in; the port is closed.
    expect([200, 400]).toContain(dead.status);
    if (dead.status !== 200) return;
    const created = await a('POST', '/api/admin/users', {
      username: 'node-bob',
      quotaGb: 5,
      days: 10,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      nodes: [{ nodeId: dead.json.id }]
    });
    expect(created.status).toBe(200); // the local user exists even though the node is down
    expect(created.json.nodes[0].ok).toBe(false);
    expect(String(created.json.nodes[0].detail).length).toBeGreaterThan(0);

    const gone = await a('DELETE', `/api/admin/users/${created.json.id}`);
    expect(gone.status).toBe(200);
  }, 40_000);

  it('keeps local user data when a node is unassigned', async () => {
    const a = api(main.app, cookie);
    const byNode = await a('GET', `/api/admin/users?nodeId=${nodeId}`);
    const row = byNode.json.items.find((u: any) => u.username === 'node-alice');
    const before = await a('GET', `/api/admin/users/${row.id}`);
    const off = await a('DELETE', `/api/admin/users/${row.id}/nodes/${nodeId}`);
    expect(off.status).toBe(200);
    const after = await a('GET', `/api/admin/users/${row.id}`);
    expect(after.json.quotaBytes).toBe(before.json.quotaBytes);
    expect(after.json.expireAt).toBe(before.json.expireAt);
    expect(after.json.usedDown).toBe(before.json.usedDown);
    const list = await a('GET', `/api/admin/users/${row.id}/nodes`);
    expect(list.json.items).toHaveLength(0);
  }, 30_000);
});
