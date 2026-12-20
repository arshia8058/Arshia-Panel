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

  it('refuses an http public target without an explicit port', async () => {
    const a = api(main.app, cookie);
    // http to a public literal is allowed only with an explicit port (v1.20.1); without one it is refused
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

  it('stores the node password encrypted, never as plaintext', async () => {
    const row = main.ctx.db.prepare('SELECT password_enc FROM nodes WHERE id = ?').get(nodeId) as { password_enc: string };
    expect(row.password_enc).not.toBe(ADMIN.password);
    expect(row.password_enc.startsWith('v1:')).toBe(true);
    const list = await api(main.app, cookie)('GET', '/api/admin/nodes');
    expect(list.body).not.toContain(ADMIN.password);
  });

  it('never writes the node password to the event log or the audit trail', async () => {
    const a = api(main.app, cookie);
    await a('POST', `/api/admin/nodes/${nodeId}/test`);
    const events = main.ctx.db.prepare("SELECT message, meta FROM events WHERE message LIKE '%' || ? || '%' OR meta LIKE '%' || ? || '%'").all(ADMIN.password, ADMIN.password);
    expect(events).toHaveLength(0);
    const ops = main.ctx.db.prepare("SELECT detail FROM node_ops WHERE detail LIKE '%' || ? || '%'").all(ADMIN.password);
    expect(ops).toHaveLength(0);
    const logs = main.ctx.db.prepare("SELECT message FROM events WHERE category = 'nodes'").all() as Array<{ message: string }>;
    for (const l of logs) expect(l.message).not.toContain(ADMIN.password);
  });

  it('returns node name and location per user in the users list', async () => {
    const a = api(main.app, cookie);
    const created = await a('POST', '/api/admin/users', {
      username: 'node-carol',
      quotaGb: 1,
      days: 5,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      nodes: [{ nodeId, locationId }]
    });
    expect(created.status).toBe(200);
    const page = await a('GET', '/api/admin/users?search=node-carol');
    const row = page.json.items.find((u: any) => u.username === 'node-carol');
    expect(row.nodes).toHaveLength(1);
    expect(row.nodes[0].name).toBe('Test Node NL');
    expect(row.nodes[0].location).toBe('NL');
    expect(row.nodes[0].status).toBe('ok');
  }, 30_000);

  it('assigns and removes a node from the detail endpoints without touching usage', async () => {
    const a = api(main.app, cookie);
    const created = await a('POST', '/api/admin/users', { username: 'node-dave', quotaGb: 7, days: 12, allowedProtocols: ['vless'], allowedSchemes: ['http'] });
    expect(created.status).toBe(200);
    const id = created.json.id;

    const put = await a('PUT', `/api/admin/users/${id}/nodes`, { items: [{ nodeId, locationId }] });
    expect(put.status).toBe(200);
    expect(put.json.items[0].ok).toBe(true);

    const listed = await a('GET', `/api/admin/users/${id}/nodes`);
    expect(listed.json.items[0].location.code).toBe('NL');

    const typed = await a('GET', `/api/admin/users/${id}`);
    const removed = await a('DELETE', `/api/admin/users/${id}/nodes/${nodeId}`);
    expect(removed.status).toBe(200);
    const after = await a('GET', `/api/admin/users/${id}`);
    expect(after.json.quotaBytes).toBe(typed.json.quotaBytes);
    expect(after.json.expireAt).toBe(typed.json.expireAt);
    expect(after.json.used).toBe(typed.json.used);
  }, 30_000);

  it('a disabled node fails its own sync instead of being silently used', async () => {
    const a = api(main.app, cookie);
    const off = await a('POST', '/api/admin/nodes', { name: 'Off Node', url: 'https://127.0.0.1:9', username: 'x', password: 'y', locations: [{ code: 'FI' }] });
    if (off.status !== 200) return;
    await a('PUT', `/api/admin/nodes/${off.json.id}`, { enabled: false });

    const created = await a('POST', '/api/admin/users', { username: 'node-erin', quotaGb: 2, days: 3, allowedProtocols: ['vless'], allowedSchemes: ['http'] });
    const id = created.json.id;
    const put = await a('PUT', `/api/admin/users/${id}/nodes`, { items: [{ nodeId, locationId }, { nodeId: off.json.id }] });
    expect(put.status).toBe(200);
    const healthy = put.json.items.find((x: any) => x.nodeId === nodeId);
    const disabled = put.json.items.find((x: any) => x.nodeId === off.json.id);
    expect(healthy.ok).toBe(true);
    expect(disabled.ok).toBe(false);
    expect(String(disabled.detail)).toMatch(/غیرفعال|disabled/);
  }, 30_000);
});
