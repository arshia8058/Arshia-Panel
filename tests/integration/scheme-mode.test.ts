import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { parseShareLink } from '../../src/adapters/xray/config.js';
import { peerIsTrustedProxy } from '../../src/services/publicurl.js';

/** Address, port and TLS state of a generated link, whatever its format (vmess encodes its own JSON). */
const linkOf = (link: string) => parseShareLink(link)!;

/**
 * The address-scheme decision is made from what the host can really serve, not from "does the host name contain
 * a dot": with no HTTPS name the panel offers only the direct address, hides the choice, and the backend refuses
 * to store or generate an unusable https config even if a client asks for one.
 */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => {
  await t.close();
});

describe('IP-only panel (no HTTPS name)', () => {
  it('reports direct-only and marks https unavailable', async () => {
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    expect(cat.schemeMode).toBe('direct-only');
    expect(cat.httpsName).toBeNull();
    expect(cat.schemes.find((s: any) => s.value === 'https').available).toBe(false);
    expect(cat.schemes.find((s: any) => s.value === 'http').available).toBe(true);
  });

  it('preview drops https instead of counting unusable configs', async () => {
    const p = (await call('POST', '/api/admin/config-preview', { username: 'pv', schemes: ['http', 'https'], protocols: ['vless'], securities: ['none', 'tls', 'reality'], transports: ['ws'] })).json;
    expect(p.effectiveSchemes).toEqual(['http']);
    expect(p.droppedSchemes).toEqual(['https']);
    expect(p.count).toBeGreaterThan(0);
    expect(p.byScheme.https ?? 0).toBe(0);
  });

  it('rejects a request that only asks for https', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'httpsonly', allowedProtocols: ['vless'], allowedSchemes: ['https'] });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/HTTPS is not configured/i);
    expect(t.ctx.db.prepare("SELECT COUNT(*) c FROM users WHERE username = 'httpsonly'").get()).toEqual({ c: 0 });
  });

  it('accepts the https filter but only ever serves the links that really exist', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'autohttp', allowedProtocols: ['vless', 'vmess'], allowedSchemes: ['http', 'https'] });
    expect(r.status).toBe(200);
    // stored as asked (a filter): the moment an HTTPS name exists this user gains https links, today none are served
    expect(r.json.allowedSchemes.sort()).toEqual(['http', 'https']);
    const cfgs = (await call('GET', `/api/admin/users/${r.json.id}/configs`)).json.items;
    expect(cfgs.length).toBeGreaterThan(0);
    for (const c of cfgs) {
      // every link points at the direct address, and no https-only marker (the HTTPS name / port 443) sneaks in
      const l = linkOf(c.link);
      expect(l.address).toBe('203.0.113.10');
      expect(l.port).toBe(3999);
      expect(l.tls).toBe(false);
      expect(c.tls).toBe(false);
    }
    // the subscription as the client sees it has the same answer
    const sub = await call('GET', `/api/sub/${r.json.subToken}`);
    expect(sub.body).not.toContain('panel.test');
  });

  it('refuses to switch an existing user to https only', async () => {
    const u = (await call('POST', '/api/admin/users', { username: 'switchme', allowedProtocols: ['vless'] })).json;
    const r = await call('PUT', `/api/admin/users/${u.id}`, { allowedSchemes: ['https'] });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/HTTPS|کانفیگ/i);
    const after = (await call('GET', `/api/admin/users/${u.id}`)).json;
    expect(after.allowedSchemes.sort()).toEqual(['http', 'https']); // unchanged by the refused edit
  });
});

describe('trusted proxies', () => {
  it('only believes forwarded headers from an allowed peer', () => {
    expect(peerIsTrustedProxy('127.0.0.1', 'loopback')).toBe(true);
    expect(peerIsTrustedProxy('::1', 'loopback')).toBe(true);
    expect(peerIsTrustedProxy('::ffff:127.0.0.1', 'loopback')).toBe(true);
    expect(peerIsTrustedProxy('8.8.8.8', 'loopback')).toBe(false);
    expect(peerIsTrustedProxy('10.1.2.3', '10.0.0.0/8')).toBe(true);
    expect(peerIsTrustedProxy('192.168.1.5', '10.0.0.0/8')).toBe(false);
    expect(peerIsTrustedProxy('172.16.9.9', 'private')).toBe(true);
    expect(peerIsTrustedProxy('1.2.3.4', true)).toBe(true);
    expect(peerIsTrustedProxy('127.0.0.1', false)).toBe(false);
  });

  it('ignores a spoofed X-Forwarded-Host/Proto from an untrusted peer', async () => {
    const a = await makeApp();
    try {
      const cookie = await login(a.app);
      const r = await a.app.inject({
        method: 'GET',
        url: '/api/admin/config-catalog',
        remoteAddress: '8.8.8.8',
        headers: { cookie, 'x-arshia-csrf': '1', 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' }
      } as any);
      expect(r.statusCode).toBe(200);
      expect(a.ctx.core.httpsName()).toBeNull();
      expect(JSON.parse(r.body).schemeMode).toBe('direct-only');
    } finally {
      await a.close();
    }
  });

  it('learns the HTTPS name from a trusted (loopback) proxy, which enables the picker', async () => {
    const a = await makeApp();
    try {
      const cookie = await login(a.app);
      const r = await a.app.inject({
        method: 'GET',
        url: '/api/admin/config-catalog',
        remoteAddress: '127.0.0.1',
        headers: { cookie, 'x-arshia-csrf': '1', 'x-forwarded-host': 'panel.example.com', 'x-forwarded-proto': 'https' }
      } as any);
      expect(r.statusCode).toBe(200);
      expect(a.ctx.core.httpsName()).toEqual({ name: 'panel.example.com', source: 'learned', port: 443, pathPrefix: '' });
      expect(JSON.parse(r.body).schemeMode).toBe('both');
    } finally {
      await a.close();
    }
  });
});

describe('panel with an HTTPS name', () => {
  it('offers both schemes and keeps them when selected', async () => {
    t.ctx.settings.update('network', { publicDomain: 'panel.test' });
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    expect(cat.httpsName).toBe('panel.test');
    expect(cat.schemeMode).toBe('both');
    expect(cat.schemes.every((s: any) => s.available)).toBe(true);

    const both = (await call('POST', '/api/admin/users', { username: 'bothschemes', allowedProtocols: ['vless'], allowedSchemes: ['http', 'https'] })).json;
    expect(both.allowedSchemes.sort()).toEqual(['http', 'https']);
    const cfgs = (await call('GET', `/api/admin/users/${both.id}/configs`)).json.items;
    expect(cfgs.some((c: any) => c.tls === true && linkOf(c.link).address === 'panel.test')).toBe(true);
    expect(cfgs.some((c: any) => c.tls === false && linkOf(c.link).address === '203.0.113.10')).toBe(true);

    const httpsOnly = await call('POST', '/api/admin/users', { username: 'httpsonly2', allowedProtocols: ['vless'], allowedSchemes: ['https'] });
    expect(httpsOnly.status).toBe(200);
    for (const c of (await call('GET', `/api/admin/users/${httpsOnly.json.id}/configs`)).json.items) {
      expect(c.tls).toBe(true);
      expect(linkOf(c.link).address).toBe('panel.test');
    }
  });
});