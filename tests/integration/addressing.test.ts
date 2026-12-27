import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

/**
 * Address routing: per-transport server scope and the Network transport policy. Everything is asserted against
 * the configs the panel really generates (config-preview / config-catalog / addressing report), so a route that
 * produces nothing is caught, not hidden.
 */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

const preview = async (transports: string[], extra: Record<string, unknown> = {}) =>
  (await call('POST', '/api/admin/config-preview', { protocols: ['vless', 'vmess', 'trojan', 'shadowsocks'], schemes: ['http', 'https'], securities: ['none', 'tls', 'reality'], transports, ...extra })).json;

const setRoutes = async (routes: Record<string, string>) => {
  const r = await call('PUT', '/api/admin/settings/network', { transportRoutes: routes });
  expect(r.status).toBe(200);
};

let customId: number | null = null;

beforeAll(async () => {
  t = await makeApp();
  process.env.PUBLIC_DOMAIN = 'panel.test';
  t.ctx.core.learnHttpsName('panel.test');
  call = api(t.app, await login(t.app));
});
afterAll(async () => {
  delete process.env.PUBLIC_DOMAIN;
  await t.close();
});

describe('address routing by transport', () => {
  it('default with an HTTPS name is both: edge-capable transports come on the HTTPS name AND the direct address', async () => {
    // Regression (v1.21.0): merely having/learned an HTTPS name removed the working direct configs.
    // Edge-only now happens only when the admin explicitly chose it.
    const c = (await call('GET', '/api/admin/config-catalog')).json;
    expect(c.transportRoutes).toEqual({});
    const ws = await preview(['ws']);
    expect(ws.count).toBeGreaterThan(0);
    expect(ws.byScheme.http).toBeGreaterThan(0);
    expect(ws.byScheme.https).toBeGreaterThan(0);
    for (const it of ws.items.filter((x: any) => x.scheme === 'https')) {
      expect(it.endpoint).toMatch(/:443$/);
      expect(it.endpoint).toContain('panel.test');
    }
    // explicit edge-only still removes the direct side
    await setRoutes({ ws: 'edge' });
    const edgeOnly = await preview(['ws']);
    expect(edgeOnly.byScheme.http ?? 0).toBe(0);
    expect(edgeOnly.byScheme.https).toBeGreaterThan(0);
    await setRoutes({});
    // the HTTPS edge never carries raw TCP, gRPC or REALITY: those configs exist only on the direct address
    for (const tr of ['raw', 'grpc']) {
      const p = await preview([tr]);
      expect(p.byScheme.https ?? 0).toBe(0);
      expect(p.byScheme.http).toBeGreaterThan(0);
    }
    // an explicit 'both' keeps the old duplicate behaviour
    await setRoutes({ ws: 'both' });
    const both = await preview(['ws']);
    expect(both.byScheme.http).toBeGreaterThan(0);
    expect(both.byScheme.https).toBeGreaterThan(0);
    await setRoutes({});
  });

  it('routing WS to edge moves every WS config to the HTTPS name, and nothing else', async () => {
    const before = await preview(['grpc']);
    await setRoutes({ ws: 'edge' });
    const ws = await preview(['ws']);
    expect(ws.count).toBeGreaterThan(0);
    expect(ws.byScheme.http ?? 0).toBe(0);
    for (const it of ws.items) expect(it.scheme).toBe('https');
    // untouched transport
    const grpc = await preview(['grpc']);
    expect(grpc.count).toBe(before.count);
    expect(grpc.byScheme.http).toBe(before.byScheme.http);
  });

  it('routing WS to direct removes the HTTPS WS configs (no silent fallback)', async () => {
    await setRoutes({ ws: 'direct' });
    const ws = await preview(['ws']);
    expect(ws.count).toBeGreaterThan(0);
    expect(ws.byScheme.https ?? 0).toBe(0);
  });

  it('routing an edge-incapable transport to edge produces nothing and warns', async () => {
    await setRoutes({ raw: 'edge' });
    const raw = await preview(['raw']);
    // REALITY+raw terminates TLS itself and never rides the edge, so it keeps its direct address
    expect(raw.items.filter((it: any) => it.security !== 'reality')).toEqual([]);
    expect(raw.items.every((it: any) => it.scheme === 'http')).toBe(true);
    const rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.transports.find((x: any) => x.transport === 'raw').httpsConfigs).toBe(0);
    expect(rep.warnings.join(' ')).toMatch(/raw/);
    const c = (await call('GET', '/api/admin/config-catalog')).json;
    expect(c.warnings.join(' ')).toMatch(/raw/);
  });

  it('the addressing report counts what is really generated', async () => {
    await setRoutes({ ws: 'edge', xhttp: 'direct' });
    const rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.httpsName).toBe('panel.test');
    const ws = rep.transports.find((x: any) => x.transport === 'ws');
    expect(ws.policy).toBe('edge');
    expect(ws.httpsConfigs).toBeGreaterThan(0);
    expect(ws.directConfigs).toBe(0);
    expect(ws.edgeCapable).toBe(true);
    const xh = rep.transports.find((x: any) => x.transport === 'xhttp');
    expect(xh.policy).toBe('direct');
    expect(xh.httpsConfigs).toBe(0);
    expect(xh.directConfigs).toBeGreaterThan(0);
    expect(rep.transports.find((x: any) => x.transport === 'grpc').edgeCapable).toBe(false);
  });

  it('a custom server scoped to transports only carries those transports', async () => {
    await setRoutes({});
    const r = await call('POST', '/api/admin/servers', { name: 'Direct TCP', address: '198.51.100.5', port: 8443, tls: false, enabled: true, transports: ['raw', 'grpc'] });
    expect(r.status).toBe(200);
    customId = r.json.id;
    expect(r.json.transports).toEqual(['raw', 'grpc']);
    const rep = (await call('GET', '/api/admin/addressing')).json;
    const names = (tr: string) => rep.transports.find((x: any) => x.transport === tr).servers.map((s: any) => s.name);
    expect(names('raw')).toContain('Direct TCP');
    expect(names('grpc')).toContain('Direct TCP');
    expect(names('ws')).not.toContain('Direct TCP');
    const ws = await preview(['ws']);
    expect(ws.items.every((it: any) => !String(it.endpoint).includes('198.51.100.5'))).toBe(true);
    const raw = await preview(['raw']);
    expect(raw.items.some((it: any) => String(it.endpoint).includes('198.51.100.5:8443'))).toBe(true);
  });

  it('rejects an unknown transport on a server', async () => {
    const r = await call('POST', '/api/admin/servers', { name: 'Bad', address: '198.51.100.6', port: 443, tls: true, transports: ['quic'] });
    expect(r.status).toBe(400);
  });

  it('restoring the routes puts the default configs back', async () => {
    if (customId) await call('DELETE', `/api/admin/servers/${customId}`);
    await setRoutes({});
    const ws = await preview(['ws']);
    expect(ws.byScheme.https).toBeGreaterThan(0);
    expect(ws.byScheme.http).toBeGreaterThan(0);
    const rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.routes.ws).toBe('both'); // the default, even with an HTTPS name
  });
});

describe('audit fixes', () => {
  it('a pinned configuration cannot produce a transport outside its server scope', async () => {
    await setRoutes({});
    const u = await call('POST', '/api/admin/users', { username: 'pinned1', quotaGb: 5, days: 10, allowedProtocols: ['vless'] });
    expect(u.status).toBe(200);
    const uid = u.json.id;
    const ibs = (await call('GET', '/api/admin/protocols')).json.inbounds;
    const wsIb = ibs.find((i: any) => i.tag === 'vless-ws');
    const grpcIb = ibs.find((i: any) => i.tag === 'vless-grpc');
    const srv = await call('POST', '/api/admin/servers', { name: 'ScopedRaw', address: '198.51.100.9', port: 8443, tls: false, enabled: true, transports: ['raw', 'grpc'] });
    expect(srv.status).toBe(200);
    const sid = srv.json.id;
    const blocked = await call('POST', '/api/admin/configurations', { userId: uid, name: 'pin-ws', inboundId: wsIb.id, serverId: sid });
    const allowed = await call('POST', '/api/admin/configurations', { userId: uid, name: 'pin-grpc', inboundId: grpcIb.id, serverId: sid });
    const withAddr = await call('POST', '/api/admin/configurations', { userId: uid, name: 'pin-ws-override', inboundId: wsIb.id, serverId: sid, overrides: { address: 'cdn2.example.com', port: 443, tls: true, sni: 'cdn2.example.com' } });
    expect([blocked.status, allowed.status, withAddr.status]).toEqual([200, 200, 200]);
    const items = (await call('GET', `/api/admin/users/${uid}/configs`)).json.items;
    const remarks = items.map((x: any) => x.remark);
    expect(remarks.some((r: string) => r.startsWith('pin-ws ·') || r === 'pin-ws')).toBe(false);
    // cleartext VLESS to a public address is labelled ⚠ no-TLS in the remark
    expect(remarks).toContain('pin-grpc · ⚠ no-TLS');
    expect(remarks).toContain('pin-ws-override');
    // cleanup
    for (const c of [blocked, allowed, withAddr]) await call('DELETE', `/api/admin/configurations/${c.json.id}`);
    await call('DELETE', `/api/admin/servers/${sid}`);
    await call('DELETE', `/api/admin/users/${uid}`);
  });

  it('addressing counts follow the routing side, not the TLS flag (linkTls)', async () => {
    await setRoutes({ ws: 'both' });
    await call('PUT', '/api/admin/settings/network', { linkHost: 'direct.test', linkPort: 2053, linkTls: true });
    try {
      const rep = (await call('GET', '/api/admin/addressing')).json;
      const ws = rep.transports.find((x: any) => x.transport === 'ws');
      expect(ws.directConfigs).toBeGreaterThan(0);
      expect(ws.httpsConfigs).toBeGreaterThan(0);
      await setRoutes({ ws: 'direct' });
      const ws2 = (await call('GET', '/api/admin/addressing')).json.transports.find((x: any) => x.transport === 'ws');
      expect(ws2.httpsConfigs).toBe(0);
      expect(ws2.directConfigs).toBeGreaterThan(0);
      // the direct endpoint itself now uses TLS, and that must not relabel the side
      const wsConf = await preview(['ws']);
      expect(wsConf.byScheme.https).toBeGreaterThan(0);
    } finally {
      await setRoutes({});
      await call('PUT', '/api/admin/settings/network', { linkHost: '', linkPort: 0, linkTls: false });
    }
  });

  it('warns when a transport is routed to the HTTPS name but the HTTPS server is disabled', async () => {
    await setRoutes({ ws: 'edge' });
    const servers = (await call('GET', '/api/admin/servers')).json.items;
    const https = servers.find((s: any) => s.kind === 'https');
    try {
      const r = await call('PUT', `/api/admin/servers/${https.id}`, { ...https, enabled: false });
      expect(r.status).toBe(200);
      const rep = (await call('GET', '/api/admin/addressing')).json;
      const ws = rep.transports.find((x: any) => x.transport === 'ws');
      expect(ws.httpsConfigs).toBe(0);
      expect(rep.warnings.join(' ')).toMatch(/HTTPS server is disabled/);
      const cat = (await call('GET', '/api/admin/config-catalog')).json;
      expect(cat.warnings.join(' ')).toMatch(/HTTPS server is disabled/);
    } finally {
      await call('PUT', `/api/admin/servers/${https.id}`, { ...https, enabled: true });
      await setRoutes({});
    }
  });
});
