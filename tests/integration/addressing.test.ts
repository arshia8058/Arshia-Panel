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
  it('default (no routes) keeps both addresses for the edge-capable transports', async () => {
    const c = (await call('GET', '/api/admin/config-catalog')).json;
    expect(c.transportRoutes).toEqual({});
    const ws = await preview(['ws']);
    expect(ws.byScheme.http).toBeGreaterThan(0);
    expect(ws.byScheme.https).toBeGreaterThan(0);
    // the HTTPS edge never carries raw TCP, gRPC or REALITY: those configs exist only on the direct address
    for (const tr of ['raw', 'grpc']) {
      const p = await preview([tr]);
      expect(p.byScheme.https ?? 0).toBe(0);
    }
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
    expect(raw.count).toBe(0);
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

  it('restoring the routes puts the original configs back', async () => {
    if (customId) await call('DELETE', `/api/admin/servers/${customId}`);
    await setRoutes({});
    const ws = await preview(['ws']);
    expect(ws.byScheme.https).toBeGreaterThan(0);
    expect(ws.byScheme.http).toBeGreaterThan(0);
    const rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.routes.ws).toBe('both');
  });
});
