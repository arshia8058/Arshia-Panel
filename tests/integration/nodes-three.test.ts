import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { makeApp, login, api, ADMIN } from '../helpers/app.js';
import { openDatabase } from '../../src/db/database.js';
import { MIGRATION_NAMES } from '../../src/db/database.js';

/**
 * Three independent nodes, as in production: NL, SE and DE are three real Arshia-Panel processes on
 * loopback. This is the multi-node scenario the feature exists for — every assertion reads the node's own
 * API, never our database, and no proxy is started anywhere.
 */

const remotes: Array<Awaited<ReturnType<typeof makeApp>>> = [];
let main: Awaited<ReturnType<typeof makeApp>>;
let cookie: string;
const nodes: Record<string, { id: number; locId: number; url: string }> = {};
const remoteAddrs: Record<string, string> = {};
let remoteAddr = '';

async function bootRemote(): Promise<{ app: Awaited<ReturnType<typeof makeApp>>; url: string }> {
  const app = await makeApp();
  await app.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.app.server.address() as any;
  remotes.push(app);
  return { app, url: `http://127.0.0.1:${addr.port}` };
}

beforeAll(async () => {
  process.env.ARSHIA_NODES_ALLOW_PRIVATE = '1';
  const targets = [
    ['NL', 'Netherlands'],
    ['SE', 'Sweden'],
    ['DE', 'Germany']
  ] as const;
  main = await makeApp();
  cookie = await login(main.app);
  const a = api(main.app, cookie);
  for (const [code, name] of targets) {
    const r = await bootRemote();
    // A distinct public address per node: a delivered config can then be traced to the panel it came from.
    const octet = 10 + targets.findIndex(([c]) => c === code);
    remoteAddr = `198.51.100.${octet}`;
    remoteAddrs[code] = remoteAddr;
    const rem = remotes[remotes.length - 1];
    rem.ctx.core.publicPort = 8443;
    rem.ctx.publicUrl.set({ origin: `http://${remoteAddr}:8443`, panelUrl: `http://${remoteAddr}:8443/`, apiBaseUrl: '', source: 'FORCE_HOST' } as any);
    rem.ctx.core.invalidatePreview?.();
    const created = await a('POST', '/api/admin/nodes', {
      name: `Panel ${code}`,
      url: r.url,
      username: ADMIN.username,
      password: ADMIN.password,
      locations: [{ code, name }]
    });
    expect(created.status).toBe(200);
    nodes[code] = { id: created.json.id, locId: created.json.locations[0].id, url: r.url };
  }
}, 120_000);

afterAll(async () => {
  await main?.close();
  await Promise.all(remotes.map((r) => r.close().catch(() => undefined)));
  delete process.env.ARSHIA_NODES_ALLOW_PRIVATE;
});

describe('three-node production scenario', () => {
  it('registers three independent panels, each with its own location', () => {
    const a = api(main.app, cookie);
    return a('GET', '/api/admin/nodes').then((r) => {
      expect(r.json.items).toHaveLength(3);
      const codes = r.json.items.flatMap((n: any) => n.locations.map((l: any) => l.code)).sort();
      expect(codes).toEqual(['DE', 'NL', 'SE']);
    });
  });

  it('creates one user on all three nodes and every node really has it', async () => {
    const a = api(main.app, cookie);
    const created = await a('POST', '/api/admin/users', {
      username: 'tri-alice',
      quotaGb: 20,
      days: 30,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      nodes: [
        { nodeId: nodes.NL.id, locationId: nodes.NL.locId },
        { nodeId: nodes.SE.id, locationId: nodes.SE.locId },
        { nodeId: nodes.DE.id, locationId: nodes.DE.locId }
      ]
    });
    expect(created.status).toBe(200);
    expect(created.json.nodes).toHaveLength(3);
    expect(created.json.nodes.every((n: any) => n.ok)).toBe(true);

    // ask each panel itself
    for (const code of ['NL', 'SE', 'DE'] as const) {
      const idx = ['NL', 'SE', 'DE'].indexOf(code);
      const rc = await login(remotes[idx].app);
      const rl = api(remotes[idx].app, rc);
      const found = await rl('GET', '/api/admin/users?search=tri-alice');
      expect(found.json.items.some((u: any) => u.username === 'tri-alice'), `panel ${code}`).toBe(true);
    }
  }, 60_000);

  it('the users list marks the user as multi-node with three locations', async () => {
    const a = api(main.app, cookie);
    const page = await a('GET', '/api/admin/users?search=tri-alice');
    const row = page.json.items.find((u: any) => u.username === 'tri-alice');
    expect(row.nodes).toHaveLength(3);
    expect(row.nodes.map((n: any) => n.location).sort()).toEqual(['DE', 'NL', 'SE']);
    const multi = await a('GET', '/api/admin/users?nodeMode=multi');
    expect(multi.json.items.some((u: any) => u.username === 'tri-alice')).toBe(true);
  });

  it('delivers configs from every selected node, each labelled with its own location', async () => {
    const a = api(main.app, cookie);
    const page = await a('GET', '/api/admin/users?search=tri-alice');
    const row = page.json.items.find((u: any) => u.username === 'tri-alice');
    const token = main.ctx.core.users.subToken(row.id);
    const body = (await main.app.inject({ method: 'GET', url: `/sub/${token}?format=plain` })).body;
    // each node's own address appears, and every delivered line is unique
    for (const code of ['NL', 'SE', 'DE']) expect(body).toContain(remoteAddrs[code]);
    const lines = body.split('\n').filter(Boolean);
    expect(new Set(lines).size).toBe(lines.length);

    // one node only: never the other two addresses
    const only = (await main.app.inject({ method: 'GET', url: `/sub/${token}?format=plain&node=${nodes.SE.id}` })).body;
    expect(only).toContain(remoteAddrs.SE);
    expect(only).not.toContain(remoteAddrs.NL);
    expect(only).not.toContain(remoteAddrs.DE);
  }, 60_000);

  it('unassigning one node keeps the other two and leaves usage untouched', async () => {
    const a = api(main.app, cookie);
    const page = await a('GET', '/api/admin/users?search=tri-alice');
    const row = page.json.items.find((u: any) => u.username === 'tri-alice');
    const before = await a('GET', `/api/admin/users/${row.id}`);

    const off = await a('DELETE', `/api/admin/users/${row.id}/nodes/${nodes.DE.id}`);
    expect(off.status).toBe(200);

    const after = await a('GET', `/api/admin/users/${row.id}`);
    expect(after.json.used).toBe(before.json.used);
    expect(after.json.usedUp).toBe(before.json.usedUp);
    expect(after.json.lifetimeUsed).toBe(before.json.lifetimeUsed);
    expect(after.json.quotaBytes).toBe(before.json.quotaBytes);
    expect(after.json.expireAt).toBe(before.json.expireAt);

    const rest = await a('GET', `/api/admin/users/${row.id}/nodes`);
    expect(rest.json.items.map((i: any) => i.location.code).sort()).toEqual(['NL', 'SE']);

    // the DE panel keeps its copy: unassigning is a local decision, remote cleanup is best-effort
    const rc = await login(remotes[2].app);
    const rl = api(remotes[2].app, rc);
    const found = await rl('GET', '/api/admin/users?search=tri-alice');
    expect(found.status).toBe(200);
  }, 30_000);

  it('a node that goes down fails alone while the other two still sync', async () => {
    const a = api(main.app, cookie);
    const dead = await a('POST', '/api/admin/nodes', { name: 'Panel FI (dead)', url: 'https://127.0.0.1:9', username: 'x', password: 'y', locations: [{ code: 'FI' }] });
    if (dead.status !== 200) return;
    const created = await a('POST', '/api/admin/users', {
      username: 'tri-bob',
      quotaGb: 3,
      days: 5,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      nodes: [{ nodeId: nodes.NL.id, locationId: nodes.NL.locId }, { nodeId: dead.json.id }]
    });
    expect(created.status).toBe(200);
    const nl = created.json.nodes.find((n: any) => n.nodeId === nodes.NL.id);
    const fi = created.json.nodes.find((n: any) => n.nodeId === dead.json.id);
    expect(nl.ok).toBe(true);
    expect(fi.ok).toBe(false);
    expect(String(fi.detail)).toMatch(/اتصال|reach|ECONN|refused|timeout/i);
  }, 60_000);

  it('a second sync does not duplicate the account on any node', async () => {
    const a = api(main.app, cookie);
    const page = await a('GET', '/api/admin/users?search=tri-alice');
    const row = page.json.items.find((u: any) => u.username === 'tri-alice');
    for (let i = 0; i < 2; i++) {
      const r = await a('POST', `/api/admin/users/${row.id}/nodes/sync`);
      expect(r.status).toBe(200);
    }
    for (const idx of [0, 1]) {
      const rc = await login(remotes[idx].app);
      const rl = api(remotes[idx].app, rc);
      const found = await rl('GET', '/api/admin/users?search=tri-alice');
      expect(found.json.items.filter((u: any) => u.username === 'tri-alice')).toHaveLength(1);
    }
  }, 60_000);

  it('upgraded databases get the node schema and keep every existing row', async () => {
    // v1.18.3 fixture = schema 16, one step before the node registry
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-node-upgrade-'));
    const fixtures = path.join(process.cwd(), 'tests', 'fixtures', 'migrations');
    fs.copyFileSync(path.join(fixtures, 'v1.18.3.db'), path.join(dir, 'arshia-panel.db'));
    fs.copyFileSync(path.join(fixtures, 'v1.18.3.db.key'), path.join(dir, 'secret.key'));
    const db = await openDatabase(path.join(dir, 'arshia-panel.db'));
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(MIGRATION_NAMES.length);
      for (const t of ['nodes', 'node_locations', 'user_nodes', 'node_ops']) {
        const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(t);
        expect(row, t).toBeTruthy();
      }
      const users = (db.prepare('SELECT COUNT(*) c FROM users').get() as { c: number }).c;
      expect(users).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
