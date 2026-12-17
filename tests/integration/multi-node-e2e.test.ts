import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { makeApp, login, api, ADMIN } from '../helpers/app.js';

/**
 * Multi-node, end to end: three independent panels (NL, SE, DE) on loopback plus the main panel, driven only
 * through the real admin APIs. Every assertion reads the target node's own API — never our database — and no
 * proxy process is started anywhere.
 *
 * The country lookup is injected (`setGeo`) so the test is deterministic and offline: the real providers would
 * make this flaky and would leak the test addresses to third parties. The fake answers are per destination
 * address, exactly like the real service (which resolves the destination and returns "unknown" when it cannot).
 */

type Code = 'nl' | 'se' | 'de';
const ADDR: Record<Code, string> = { nl: '198.51.100.11', se: '198.51.100.12', de: '198.51.100.13' };
const COUNTRY: Record<string, string> = { '198.51.100.11': 'nl', '198.51.100.12': 'se', '198.51.100.13': 'de' };
const UNKNOWN_HOST = '192.0.2.77';
const LOCAL_MARK = '203.0.113.10'; // the main panel's address: must never appear in a node-only config

/** Offline geolocation: address → country, anything else → unknown (never a guess). */
function fakeGeo(map: Record<string, string>) {
  const answer = (host: string) => {
    const h = host.replace(/^\[|\]$/g, '');
    const code = map[h] ?? null;
    return { code, name: code ? code.toUpperCase() : null, ip: h, state: (code ? 'ok' : 'unknown') as 'ok' | 'unknown' | 'pending', at: Date.now() };
  };
  return { lookupHost: async (h: string) => answer(h), peek: (h: string) => answer(h) };
}

const remotes: Array<{ app: any; url: string; addr: string }> = [];
let main: Awaited<ReturnType<typeof makeApp>>;
let cookie: string;
const nodes: Record<string, any> = {};

async function bootRemote(addr: string, country: 'ok' | 'unknown'): Promise<{ app: any; url: string }> {
  const app = await makeApp();
  await app.app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.app.server.address() as any).port;
  app.ctx.core.publicPort = 8443;
  app.ctx.publicUrl.set({ origin: `http://${addr}:8443`, panelUrl: `http://${addr}:8443/`, apiBaseUrl: '', source: 'FORCE_HOST' } as any);
  app.ctx.core.invalidatePreview?.();
  // The remote's own view of its country: "unknown" forces the parent to geolocate the destination itself,
  // "ok" exercises the preferred path where the node reports its own location.
  const code = country === 'ok' ? (COUNTRY[addr] ?? null) : null;
  const answer = { code, name: code ? code.toUpperCase() : null, ip: code ? addr : null, state: country, at: Date.now() };
  // panelCountry() may pass a null host (no self server row yet), so the stub must not depend on its argument.
  (app.ctx.core as any).geo = { peek: () => answer, lookupHost: async () => answer };
  remotes.push({ app: app.app, url: `http://127.0.0.1:${port}`, addr });
  return { app: app.app, url: `http://127.0.0.1:${port}` };
}

async function registerNode(name: string, url: string, code: string) {
  const a = api(main.app, cookie);
  const r = await a('POST', '/api/admin/nodes', { name, url, username: ADMIN.username, password: ADMIN.password, locations: [{ code, name: code }] });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json;
}

/** Every link of the user's configs, as delivered by the subscription endpoint. */
async function subLines(userId: number, qs = ''): Promise<string[]> {
  const token = main.ctx.core.users.subToken(userId);
  const body = (await main.app.inject({ method: 'GET', url: `/sub/${token}?format=plain${qs}` })).body;
  return body.split('\n').map((l) => l.trim()).filter(Boolean);
}

function hostOf(link: string): string {
  try {
    return new URL(link).hostname;
  } catch {
    return '';
  }
}

async function userId(name: string): Promise<number> {
  const a = api(main.app, cookie);
  const page = await a('GET', `/api/admin/users?search=${encodeURIComponent(name)}`);
  const row = page.json.items.find((u: any) => u.username === name);
  if (!row) throw new Error(`user ${name} not found`);
  return row.id;
}

beforeAll(async () => {
  process.env.ARSHIA_NODES_ALLOW_PRIVATE = '1';
  main = await makeApp();
  cookie = await login(main.app);
  main.ctx.nodes.setGeo(fakeGeo({ ...COUNTRY, [UNKNOWN_HOST]: undefined as any }));

  const nl = await bootRemote(ADDR.nl, 'unknown');
  const se = await bootRemote(ADDR.se, 'unknown');
  const de = await bootRemote(ADDR.de, 'ok');
  nodes.NL = await registerNode('Panel NL', nl.url, 'NL');
  nodes.SE = await registerNode('Panel SE', se.url, 'SE');
  nodes.DE = await registerNode('Panel DE', de.url, 'DE');
  // A node that really cannot be reached: the failure must stay local to it.
  const dead = await registerNode('Panel FJ (dead)', 'http://127.0.0.1:9', 'FJ');
  nodes.DEAD = dead;
  // A node whose country cannot be determined: the answer is Unknown, never an invented flag.
  const unkRemote = await makeApp();
  await unkRemote.app.listen({ port: 0, host: '127.0.0.1' });
  const unkPort = (unkRemote.app.server.address() as any).port;
  unkRemote.ctx.publicUrl.set({ origin: `http://${UNKNOWN_HOST}:8443`, panelUrl: `http://${UNKNOWN_HOST}:8443/`, apiBaseUrl: '', source: 'FORCE_HOST' } as any);
  (unkRemote.ctx.core as any).geo = { peek: () => ({ code: null, name: null, ip: null, state: 'unknown', at: Date.now() }), lookupHost: async () => ({ code: null, name: null, ip: null, state: 'unknown', at: Date.now() }) };
  remotes.push({ app: unkRemote, url: `http://127.0.0.1:${unkPort}`, addr: UNKNOWN_HOST });
  nodes.UNK = await registerNode('Panel Unknown', `http://127.0.0.1:${unkPort}`, 'XX');
}, 240_000);

afterAll(async () => {
  await main?.close();
  await Promise.all(remotes.map((r) => r.app.close().catch(() => undefined)));
  delete process.env.ARSHIA_NODES_ALLOW_PRIVATE;
});

describe('1. connecting three independent nodes', () => {
  it('discovers every node at registration: identity, version, address and country', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', '/api/admin/nodes');
    expect(r.status).toBe(200);
    const byName = new Map<string, any>(r.json.items.map((n: any) => [n.name, n]));
    for (const code of ['NL', 'SE', 'DE'] as const) {
      const n = byName.get(`Panel ${code}`);
      expect(n, code).toBeTruthy();
      expect(n.status, `${code} status`).toBe('ok');
      expect(n.version, `${code} version`).toMatch(/^\d+\.\d+/);
      expect(n.instanceName, `${code} instance name`).toBeTruthy();
      expect(n.ip, `${code} ip`).toBe(ADDR[code.toLowerCase() as Code]);
      // publicUrl is what the remote says about itself, not what we typed
      expect(n.publicUrl).toBe(`http://${ADDR[code.toLowerCase() as Code]}:8443/`);
    }
    const dead = byName.get('Panel FJ (dead)');
    expect(dead.status).toBe('error');
    expect(dead.errorKind === 'network' || dead.errorKind === 'timeout').toBe(true);
  }, 60_000);
});

describe('2. each node’s country is its own', () => {
  it('reports NL, SE and DE from real lookups — including the node that reports its own country', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', '/api/admin/nodes');
    const byName = new Map<string, any>(r.json.items.map((n: any) => [n.name, n]));
    expect(byName.get('Panel NL').country.code).toBe('nl');
    expect(byName.get('Panel SE').country.code).toBe('se');
    // DE is the node that answered /api/admin/node-info with its own country: that answer wins over ours
    expect(byName.get('Panel DE').country.code).toBe('de');
    expect(byName.get('Panel DE').country.flag).toBe('🇩🇪');
    for (const code of ['NL', 'SE', 'DE']) expect(byName.get(`Panel ${code}`).geoState).toBe('ok');
  }, 60_000);

  it('shows Unknown — not a guessed country — when the lookup cannot decide', async () => {
    const a = api(main.app, cookie);
    const r = await a('GET', '/api/admin/nodes');
    const unk = r.json.items.find((n: any) => n.name === 'Panel Unknown');
    expect(unk.country.code).toBeNull();
    expect(unk.geoState).toBe('unknown');
    expect(unk.country.flag).toBe('');
  }, 60_000);

  it('marks a declared location that contradicts the detected country', async () => {
    const a = api(main.app, cookie);
    // declare DE on a node that really is in NL: the label is kept (it is the operator's) but flagged false
    const add = await a('POST', `/api/admin/nodes/${nodes.NL.id}/locations`, { code: 'DE', name: 'Germany' });
    expect(add.status).toBe(200);
    const nlNow = add.json.node;
    expect(nlNow.country.code).toBe('nl');
    const de = nlNow.locations.find((l: any) => l.code === 'DE');
    const nl = nlNow.locations.find((l: any) => l.code === 'NL');
    expect(de.matchesCountry).toBe(false);
    expect(nl.matchesCountry).toBe(true);
    // a duplicate address is still refused: the same panel cannot be registered twice
    const dup = await a('POST', '/api/admin/nodes', { name: 'Panel dup', url: nodes.NL.url, username: ADMIN.username, password: ADMIN.password, locations: [{ code: 'NL' }] });
    expect(dup.status).toBe(400);
  }, 60_000);
});

describe('3–4. users of every node, separately', () => {
  it('creates one account per node and lists them from each node’s own API', async () => {
    const a = api(main.app, cookie);
    const made = await a('POST', '/api/admin/users', {
      username: 'e2e-nl-user',
      quotaGb: 7,
      days: 12,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'nodes',
      nodes: [{ nodeId: nodes.NL.id, locationId: nodes.NL.locations[0].id }]
    });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    expect(made.json.configs ?? made.json.configCount).toBeTruthy();
    expect(made.json.configCount).toBeGreaterThan(0);

    const list = await a('GET', `/api/admin/nodes/${nodes.NL.id}/users`);
    expect(list.status).toBe(200);
    const row = list.json.items.find((u: any) => u.username === 'e2e-nl-user');
    expect(row, 'the account exists on the node').toBeTruthy();
    expect(row.linked).toBe(true);
    expect(row.linkedBy).toBe('remote-id');
    expect(row.localUserId).toBe(made.json.id);
    expect(list.json.node.country.code).toBe('nl');
  }, 90_000);

  it('keeps node user lists separate: a user on SE is not reported by NL', async () => {
    const a = api(main.app, cookie);
    const se = await a('POST', '/api/admin/users', {
      username: 'e2e-se-user',
      quotaGb: 3,
      days: 5,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'nodes',
      nodes: [{ nodeId: nodes.SE.id }]
    });
    expect(se.status, JSON.stringify(se.json)).toBe(200);

    const nlUsers = await a('GET', `/api/admin/nodes/${nodes.NL.id}/users?search=e2e-se-user`);
    expect(nlUsers.json.items.find((u: any) => u.username === 'e2e-se-user')).toBeUndefined();
    const seUsers = await a('GET', `/api/admin/nodes/${nodes.SE.id}/users?search=e2e-se-user`);
    expect(seUsers.json.items.find((u: any) => u.username === 'e2e-se-user')).toBeTruthy();

    // the main panel's user list can filter by node
    const byNode = await a('GET', `/api/admin/users?nodeId=${nodes.SE.id}`);
    expect(byNode.json.items.map((u: any) => u.username)).toContain('e2e-se-user');
    expect(byNode.json.items.map((u: any) => u.username)).not.toContain('e2e-nl-user');
  }, 90_000);
});

describe('5–9. a config comes only from the node(s) that were chosen', () => {
  const cases: Array<[string, Code[]]> = [
    ['nl only', ['nl']],
    ['se only', ['se']],
    ['de only', ['de']],
    ['nl + se', ['nl', 'se']],
    ['all three', ['nl', 'se', 'de']]
  ];

  for (const [label, codes] of cases) {
    it(`node-only user on ${label}: every link points at exactly those destinations`, async () => {
      const a = api(main.app, cookie);
      const name = `e2e-${codes.join('-')}`;
      const made = await a('POST', '/api/admin/users', {
        username: name,
        quotaGb: 5,
        days: 10,
        allowedProtocols: ['vless'],
        allowedSchemes: ['http'],
        // the local selection is sent too: it must be stored but never served
        allowedSecurities: ['none'],
        allowedTransports: ['ws'],
        configSource: 'nodes',
        nodes: codes.map((c) => ({ nodeId: nodes[c.toUpperCase()].id }))
      });
      expect(made.status, JSON.stringify(made.json)).toBe(200);

      const id = await userId(name);
      const lines = await subLines(id);
      expect(lines.length).toBeGreaterThan(0);
      const hosts = new Set(lines.map(hostOf));
      expect([...hosts].sort()).toEqual(codes.map((c) => ADDR[c]).sort());
      // the main panel is never a fallback for a node-only user
      expect(hosts.has(LOCAL_MARK)).toBe(false);
      expect(new Set(lines).size, 'no duplicate links').toBe(lines.length);

      // the admin view agrees: every entry carries the node it came from, with the real country
      const detail = await a('GET', `/api/admin/users/${id}/configs`);
      expect(detail.json.items.every((i: any) => !!i.source)).toBe(true);
      expect(new Set(detail.json.items.map((i: any) => i.source.location))).toEqual(new Set(codes.map((c) => c.toUpperCase())));
      expect(detail.json.items.length).toBe(lines.length);
    }, 120_000);
  }

  it('`?node=` returns that node only and never the local panel', async () => {
    const a = api(main.app, cookie);
    const id = await userId('e2e-nl-se');
    const only = await subLines(id, `&node=${nodes.SE.id}`);
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((l) => hostOf(l) === ADDR.se)).toBe(true);
  }, 60_000);

  it('a local-only user receives no node config, even with nodes assigned', async () => {
    const a = api(main.app, cookie);
    const made = await a('POST', '/api/admin/users', {
      username: 'e2e-local-only',
      quotaGb: 2,
      days: 5,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'local',
      nodes: [{ nodeId: nodes.NL.id }]
    });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const id = await userId('e2e-local-only');
    const lines = await subLines(id);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => hostOf(l) === LOCAL_MARK)).toBe(true);
  }, 120_000);

  it('rejects a node-only user with no node, and a node-only switch on a user without assignments', async () => {
    const a = api(main.app, cookie);
    const noNode = await a('POST', '/api/admin/users', { username: 'e2e-no-node', quotaGb: 1, days: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'], configSource: 'nodes' });
    expect(noNode.status).toBe(400);
    const localUser = await a('POST', '/api/admin/users', { username: 'e2e-plain', quotaGb: 1, days: 1, allowedProtocols: ['vless'], allowedSchemes: ['http'] });
    expect(localUser.status).toBe(200);
    const flip = await a('PUT', `/api/admin/users/${localUser.json.id}`, { configSource: 'nodes' });
    expect(flip.status).toBe(400);
  }, 120_000);
});

describe('10. a node config never carries the main panel', () => {
  it('has the node’s address, port and remark — and no local address anywhere in the link', async () => {
    const a = api(main.app, cookie);
    const id = await userId('e2e-nl');
    const lines = await subLines(id);
    for (const l of lines) {
      expect(l).toContain(`@${ADDR.nl}:8443`);
      expect(l).not.toContain(LOCAL_MARK);
      // the panel port is the local one; a leak would show it
      expect(l).not.toContain(':3999');
    }
    const detail = await a('GET', `/api/admin/users/${id}/configs`);
    for (const item of detail.json.items) {
      expect(item.source.nodeId).toBe(nodes.NL.id);
      expect(item.remark).toContain('NL');
    }
  }, 60_000);
});

describe('11. one dead node never takes the others down', () => {
  it('creates the user on the live node while the dead one fails alone', async () => {
    const a = api(main.app, cookie);
    const made = await a('POST', '/api/admin/users', {
      username: 'e2e-partial',
      quotaGb: 4,
      days: 7,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'nodes',
      nodes: [{ nodeId: nodes.NL.id }, { nodeId: nodes.DEAD.id }]
    });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const nl = made.json.nodes.find((n: any) => n.nodeId === nodes.NL.id);
    const dead = made.json.nodes.find((n: any) => n.nodeId === nodes.DEAD.id);
    expect(nl.ok).toBe(true);
    expect(dead.ok).toBe(false);
    expect(String(dead.detail)).toMatch(/اتصال|reach|ECONN|refused|timeout|سلب/i);

    const id = await userId('e2e-partial');
    const lines = await subLines(id);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => hostOf(l) === ADDR.nl)).toBe(true);
  }, 120_000);

  it('refuses to create a node-only user when no node answered, instead of leaving an empty account', async () => {
    const a = api(main.app, cookie);
    const made = await a('POST', '/api/admin/users', {
      username: 'e2e-all-dead',
      quotaGb: 1,
      days: 1,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'nodes',
      nodes: [{ nodeId: nodes.DEAD.id }]
    });
    expect(made.status).toBe(400);
    const page = await a('GET', '/api/admin/users?search=e2e-all-dead');
    expect(page.json.items).toHaveLength(0);
  }, 60_000);
});

describe('12. subscription reflects exactly the selected nodes', () => {
  it('lists all selected nodes and survives a node-scoped request per node', async () => {
    const a = api(main.app, cookie);
    const id = await userId('e2e-nl-se-de');
    const all = await subLines(id);
    const hosts = new Set(all.map(hostOf));
    expect([...hosts].sort()).toEqual([ADDR.nl, ADDR.se, ADDR.de].sort());
    for (const c of ['nl', 'se', 'de'] as Code[]) {
      const one = await subLines(id, `&node=${nodes[c.toUpperCase()].id}`);
      expect(one.length).toBeGreaterThan(0);
      expect(one.every((l) => hostOf(l) === ADDR[c])).toBe(true);
    }
    // source=local is empty for a node-only user: no silent fallback to this panel
    expect(await subLines(id, '&source=local')).toHaveLength(0);
    expect((await subLines(id, '&source=nodes')).length).toBe(all.length);
  }, 90_000);
});

describe('13. usage and expiry are the node’s own numbers', () => {
  it('shows the quota and expiry that were pushed to the node', async () => {
    const a = api(main.app, cookie);
    const users = await a('GET', `/api/admin/nodes/${nodes.SE.id}/users?search=e2e-se-user`);
    const row = users.json.items.find((u: any) => u.username === 'e2e-se-user');
    expect(row).toBeTruthy();
    expect(row.quotaBytes).toBe(3 * 1024 ** 3);
    const days = Math.round(((row.expireAt ?? 0) - Date.now()) / 86_400_000);
    expect(days).toBeGreaterThanOrEqual(4);
    expect(days).toBeLessThanOrEqual(5);
    expect(row.effectiveStatus).toBe('active');
  }, 60_000);

  it('adopts an account that already exists on the node instead of failing forever', async () => {
    // make the account directly on the SE panel, before this panel knows anything about it
    const rc = await login(remotes.find((r) => r.addr === ADDR.se)!.app);
    const ra = api(remotes.find((r) => r.addr === ADDR.se)!.app, rc);
    const pre = await ra('POST', '/api/admin/users', { username: 'e2e-pre-existing', quotaGb: 2, days: 9, allowedProtocols: ['vless'], allowedSchemes: ['http'] });
    expect(pre.status).toBe(200);

    const a = api(main.app, cookie);
    const made = await a('POST', '/api/admin/users', {
      username: 'e2e-pre-existing',
      quotaGb: 6,
      days: 20,
      allowedProtocols: ['vless'],
      allowedSchemes: ['http'],
      configSource: 'nodes',
      nodes: [{ nodeId: nodes.SE.id }]
    });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const res = made.json.nodes[0];
    expect(res.ok).toBe(true);
    // exactly one account with this name on the node, and its id is the one we adopted
    const found = await ra('GET', '/api/admin/users?search=e2e-pre-existing');
    expect(found.json.items.filter((u: any) => u.username === 'e2e-pre-existing')).toHaveLength(1);
    expect(found.json.items[0].id).toBe(res.remoteUserId);
    expect(found.json.items[0].quotaBytes).toBe(6 * 1024 ** 3);
  }, 120_000);
});

describe('14. editing and deleting one user leaves the others intact', () => {
  it('removes a user from its node without touching the other node users', async () => {
    const a = api(main.app, cookie);
    const id = await userId('e2e-nl-user');
    const before = await a('GET', `/api/admin/nodes/${nodes.SE.id}/users?search=e2e-se-user`);
    expect(before.json.items.find((u: any) => u.username === 'e2e-se-user')).toBeTruthy();

    const del = await a('DELETE', `/api/admin/users/${id}`);
    expect([200, 204]).toContain(del.status);

    const after = await a('GET', `/api/admin/nodes/${nodes.SE.id}/users?search=e2e-se-user`);
    expect(after.json.items.find((u: any) => u.username === 'e2e-se-user')).toBeTruthy();
    const seId = await userId('e2e-se-user');
    expect((await subLines(seId)).length).toBeGreaterThan(0);
  }, 120_000);

  it('a quota edit reaches the node and nothing else changes', async () => {
    const a = api(main.app, cookie);
    const seId = await userId('e2e-se-user');
    const upd = await a('PUT', `/api/admin/users/${seId}`, { quotaGb: 9 });
    expect(upd.status, JSON.stringify(upd.json)).toBe(200);
    const sync = await a('POST', `/api/admin/users/${seId}/nodes/sync`);
    expect(sync.status).toBe(200);
    expect(sync.json.items.every((i: any) => i.ok)).toBe(true);
    const rc = await login(remotes.find((r) => r.addr === ADDR.se)!.app);
    const ra = api(remotes.find((r) => r.addr === ADDR.se)!.app, rc);
    const found = await ra('GET', '/api/admin/users?search=e2e-se-user');
    expect(found.json.items[0].quotaBytes).toBe(9 * 1024 ** 3);
  }, 120_000);

  it('cannot strip the last node from a node-only user', async () => {
    const a = api(main.app, cookie);
    const id = await userId('e2e-se-user');
    const off = await a('DELETE', `/api/admin/users/${id}/nodes/${nodes.SE.id}`);
    expect(off.status).toBe(400);
  }, 60_000);
});
