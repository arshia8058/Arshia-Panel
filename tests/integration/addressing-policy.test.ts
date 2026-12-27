import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

/**
 * Addressing / issuance-policy regressions from the 2026-12-27 audit, asserted against the configs the
 * panel really generates. No proxy core is started by these tests beyond the panel's own test app.
 */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

const preview = async (extra: Record<string, unknown> = {}) =>
  (await call('POST', '/api/admin/config-preview', {
    protocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'],
    schemes: ['http', 'https'], securities: ['none', 'tls', 'reality'],
    transports: ['raw', 'ws', 'httpupgrade', 'grpc', 'xhttp'], ...extra
  })).json;
const setRoutes = async (routes: Record<string, string>) => {
  expect((await call('PUT', '/api/admin/settings/network', { transportRoutes: routes })).status).toBe(200);
};

beforeAll(async () => {
  delete process.env.PUBLIC_DOMAIN;
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => {
  delete process.env.PUBLIC_DOMAIN;
  await t.close();
});

describe('default route is both; a learned HTTPS name never removes direct configs', () => {
  it('learned name (with port) adds https configs and keeps direct ones', async () => {
    expect(t.ctx.core.learnHttpsName('https://panel.example.com:8443')).toBe(true);
    expect(t.ctx.core.httpsName()).toEqual({ name: 'panel.example.com', source: 'learned', port: 8443, pathPrefix: '' });
    const ws = await preview({ transports: ['ws'] });
    expect(ws.byScheme.http).toBeGreaterThan(0);
    expect(ws.byScheme.https).toBeGreaterThan(0);
    // the learned non-443 port is carried into the https configs, not reset to 443
    for (const it of ws.items.filter((x: any) => x.scheme === 'https')) expect(it.endpoint).toBe('https://panel.example.com:8443');
    const rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.routes.ws).toBe('both');
    expect(rep.explicitRoutes).toEqual({});
  });

  it('"both" actually saves, and saving one transport does not force the others', async () => {
    // exactly what the Settings UI now sends: explicit routes only, 'both' values kept
    await setRoutes({ ws: 'both', grpc: 'edge' });
    let rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.explicitRoutes).toEqual({ ws: 'both', grpc: 'edge' });
    expect(rep.transports.find((x: any) => x.transport === 'ws').policy).toBe('both');
    // saving xhttp next (UI spreads explicitRoutes) leaves ws='both' and grpc='edge' untouched
    await setRoutes({ ...rep.explicitRoutes, xhttp: 'direct' });
    rep = (await call('GET', '/api/admin/addressing')).json;
    expect(rep.explicitRoutes).toEqual({ ws: 'both', grpc: 'edge', xhttp: 'direct' });
    await setRoutes({});
  });
});

describe('explicit edge route falls back instead of producing zero configs', () => {
  it('HTTPS server disabled + policy=edge → direct ws/hu/xhttp configs with a warning', async () => {
    await setRoutes({ ws: 'edge', httpupgrade: 'edge', xhttp: 'edge' });
    const servers = (await call('GET', '/api/admin/servers')).json.items;
    const https = servers.find((s: any) => s.kind === 'https');
    try {
      expect((await call('PUT', `/api/admin/servers/${https.id}`, { ...https, enabled: false })).status).toBe(200);
      for (const tr of ['ws', 'httpupgrade', 'xhttp']) {
        const p = await preview({ transports: [tr] });
        expect(p.count, tr).toBeGreaterThan(0);
        expect(p.byScheme.http, tr).toBeGreaterThan(0);
      }
      const rep = (await call('GET', '/api/admin/addressing')).json;
      const ws = rep.transports.find((x: any) => x.transport === 'ws');
      expect(ws.policy).toBe('edge');
      expect(ws.effectivePolicy).toBe('both');
      expect(ws.fallback).toBe(true);
      expect(ws.directConfigs).toBeGreaterThan(0);
      expect(rep.warnings.join(' ')).toMatch(/HTTPS server is disabled/);
      expect(rep.warnings.join(' ')).toMatch(/falling back to the direct address/);
      const cat = (await call('GET', '/api/admin/config-catalog')).json;
      expect(cat.warnings.join(' ')).toMatch(/falling back/);
    } finally {
      await call('PUT', `/api/admin/servers/${https.id}`, { ...https, enabled: true });
      await setRoutes({});
    }
  });

  it("user selection schemes=['http'] does not lose ws/hu/xhttp under an edge route", async () => {
    await setRoutes({ ws: 'edge', httpupgrade: 'edge', xhttp: 'edge' });
    try {
      const p = await preview({ schemes: ['http'], transports: ['ws', 'httpupgrade', 'xhttp'] });
      expect(p.byTransport.ws).toBeGreaterThan(0);
      expect(p.byTransport.httpupgrade).toBeGreaterThan(0);
      expect(p.byTransport.xhttp).toBeGreaterThan(0);
      expect(p.warnings.join(' ')).toMatch(/overrides the global transport route/);
      const u = await call('POST', '/api/admin/users', { username: 'httponly1', quotaGb: 1, days: 10, allowedProtocols: ['vless'], allowedSchemes: ['http'], allowedTransports: ['ws'] });
      expect(u.status).toBe(200);
      const cfgs = (await call('GET', `/api/admin/users/${u.json.id}/configs`)).json.items;
      expect(cfgs.length).toBeGreaterThan(0);
      expect(cfgs.every((c: any) => c.link.includes('type=ws') && c.link.includes('203.0.113.10'))).toBe(true);
      await call('DELETE', `/api/admin/users/${u.json.id}`);
    } finally {
      await setRoutes({});
    }
  });
});

describe('HTTPS endpoint carries port/path/SNI/Host', () => {
  it('PUBLIC_DOMAIN with port and path prefix reaches the configs; server-row SNI/Host win', async () => {
    process.env.PUBLIC_DOMAIN = 'panel.example.com:8443/edge';
    const servers = (await call('GET', '/api/admin/servers')).json.items;
    const https = servers.find((s: any) => s.kind === 'https');
    try {
      expect((await call('PUT', `/api/admin/servers/${https.id}`, { ...https, sni: 'sni.example.com', hostHeader: 'host.example.com' })).status).toBe(200);
      const ws = await preview({ protocols: ['vless'], schemes: ['https'], securities: ['tls'], transports: ['ws'] });
      expect(ws.count).toBeGreaterThan(0);
      for (const it of ws.items) {
        expect(it.endpoint).toBe('https://panel.example.com:8443');
        const link = new URL(it.link);
        expect(link.port).toBe('8443');
        expect(link.searchParams.get('sni')).toBe('sni.example.com');
        expect(link.searchParams.get('host')).toBe('host.example.com');
        expect(link.searchParams.get('path')).toMatch(/^\/edge\//);
      }
    } finally {
      await call('PUT', `/api/admin/servers/${https.id}`, { ...https, sni: '', hostHeader: '' });
      delete process.env.PUBLIC_DOMAIN;
    }
  });

  it('an invalid PUBLIC_DOMAIN is reported and direct configs survive', async () => {
    process.env.PUBLIC_DOMAIN = 'http://panel.example.com';
    try {
      const cat = (await call('GET', '/api/admin/config-catalog')).json;
      expect(cat.warnings.join(' ')).toMatch(/PUBLIC_DOMAIN/);
      const ws = await preview({ transports: ['ws'] });
      expect(ws.byScheme.http).toBeGreaterThan(0);
    } finally {
      delete process.env.PUBLIC_DOMAIN;
    }
  });
});

describe('endpoint capability and raw-TCP issuance gating', () => {
  it('a custom TLS (CDN) server gets no gRPC/REALITY/raw and XHTTP packet-up only', async () => {
    const r = await call('POST', '/api/admin/servers', { name: 'CDN', address: 'cdn.example.com', port: 443, tls: true, enabled: true });
    expect(r.status).toBe(200);
    try {
      const p = await preview({});
      const cdn = p.items.filter((x: any) => String(x.endpoint).includes('cdn.example.com'));
      expect(cdn.length).toBeGreaterThan(0);
      expect(cdn.every((x: any) => ['ws', 'httpupgrade', 'xhttp'].includes(x.transport))).toBe(true);
      expect(cdn.every((x: any) => x.security === 'tls')).toBe(true);
      for (const x of cdn.filter((x: any) => x.transport === 'xhttp')) expect(x.link).toContain('mode=packet-up');
    } finally {
      await call('DELETE', `/api/admin/servers/${r.json.id}`);
    }
  });

  it('MTProto is not issued for out-of-scope or unreachable servers', async () => {
    const scoped = await call('POST', '/api/admin/servers', { name: 'WsOnly', address: '198.51.100.30', port: 3999, tls: false, enabled: true, transports: ['ws'] });
    const loop = await call('POST', '/api/admin/servers', { name: 'Loop', address: '127.0.0.1', port: 3999, tls: false, enabled: true });
    expect([scoped.status, loop.status]).toEqual([200, 200]);
    try {
      const p = await preview({ protocols: ['mtproto'], transports: ['raw'], securities: ['none'] });
      const endpoints = p.items.map((x: any) => x.endpoint);
      expect(endpoints.some((e: string) => e.includes('203.0.113.10'))).toBe(true); // the real direct address
      expect(endpoints.some((e: string) => e.includes('198.51.100.30'))).toBe(false); // ws-scoped: no raw MTProto
      expect(endpoints.some((e: string) => e.includes('127.0.0.1'))).toBe(false); // unreachable for a remote user
    } finally {
      await call('DELETE', `/api/admin/servers/${scoped.json.id}`);
      await call('DELETE', `/api/admin/servers/${loop.json.id}`);
    }
  });

  it('no reachable public host → no Sudoku host (never 127.0.0.1, never the edge name)', async () => {
    const saved = t.ctx.publicUrl.value;
    try {
      t.ctx.publicUrl.set({ origin: 'http://127.0.0.1:3999', panelUrl: 'http://127.0.0.1:3999/', apiBaseUrl: '', source: 'fallback' } as any);
      expect(t.ctx.core.sudokuLinkHost()).toBe('');
    } finally {
      if (saved) t.ctx.publicUrl.set(saved);
    }
    expect(t.ctx.core.sudokuLinkHost()).toBe('203.0.113.10');
  });
});

describe('cleartext VLESS/Trojan is labelled, warned and sorted last', () => {
  it('direct no-TLS remarks carry ⚠ no-TLS, https ones do not, and they come last', async () => {
    const p = await preview({});
    const remarks: string[] = p.items.map((x: any) => x.remark);
    const clearIdx = remarks.map((r, i) => (r.includes('⚠ no-TLS') ? i : -1)).filter((i) => i >= 0);
    expect(clearIdx.length).toBeGreaterThan(0);
    const firstClear = Math.min(...clearIdx);
    expect(remarks.slice(firstClear).every((r) => r.includes('⚠ no-TLS'))).toBe(true);
    const httpsVless = p.items.filter((x: any) => x.protocol === 'vless' && x.scheme === 'https');
    expect(httpsVless.length).toBeGreaterThan(0);
    expect(httpsVless.every((x: any) => !x.remark.includes('no-TLS'))).toBe(true);
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    expect(cat.warnings.join(' ')).toMatch(/no-TLS/);
  });
});
