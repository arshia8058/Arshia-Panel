import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { api, login, makeApp } from '../helpers/app.js';
import { availability, findProfile } from '../../src/profiles/registry.js';
import { buildServerConfig, paramsFor, parseShareLink, shareLink, type InboundRow } from '../../src/adapters/xray/config.js';
import { pickSniRoute } from '../../src/services/gateway.js';

/**
 * Raw VLESS + TLS: a real certificate held by the panel, terminated by Xray on the panel port, routed by SNI
 * alongside REALITY. Nothing here starts a proxy — the Xray config is generated and asserted as JSON, and the
 * SNI routing rule is a pure function.
 */
const cert = fs.readFileSync(path.join('tests/fixtures/tls-cert.pem'), 'utf8');
const key = fs.readFileSync(path.join('tests/fixtures/tls-key.pem'), 'utf8');
// A second key that does not match the fixture certificate (generated here: a test must not depend on /tmp).
const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

describe('profile registry', () => {
  it('offers vless raw+TLS but only when a certificate exists', () => {
    const p = findProfile('vless', 'raw', 'tls');
    expect(p).toBeTruthy();
    expect(p!.requiresDirectTls).toBe(true);
    expect(p!.status).toBe('supported');
    expect(availability(p!, '26.11.9', { directTls: false }).active).toBe(false);
    expect(availability(p!, '26.11.9', { directTls: false }).reason).toMatch(/Direct TLS/);
    expect(availability(p!, '26.11.9', { directTls: true }).active).toBe(true);
    // plain raw TCP stays unsupported, and raw TLS is VLESS-only
    expect(findProfile('vless', 'raw', 'none')!.status).toBe('unsupported_on_host');
    expect(findProfile('vmess', 'raw', 'tls')!.status).toBe('unsupported_on_host');
    expect(findProfile('vless', 'raw', 'tls')!.label).toBe('TCP-TLS');
  });
});

describe('server config and links', () => {
  const user = { id: 7, username: 'ali', creds: { uuid: crypto.randomUUID(), password: 'p@ss/word+1', mtSecret: '00'.repeat(16) }, allowedProtocols: ['vless'], canConnect: true };
  const ep = { serverId: 1, name: 'Direct', address: '203.0.113.5', port: 8443, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
  const ib: InboundRow = {
    id: 9,
    tag: 'vless-tls-raw',
    protocol: 'vless',
    transport: 'raw',
    path: '',
    enabled: true,
    settings: { security: 'tls', tlsSni: 'panel.test', certFile: '/data/tls/cert.pem', keyFile: '/data/tls/key.pem' }
  };

  it('emits a TLS stream with the panel certificate and the Vision flow', () => {
    const cfg: any = buildServerConfig({ inbounds: [{ ...ib, internalPort: 20001 }], users: [user], apiPort: 20000, probe: { uuid: crypto.randomUUID(), password: 'x' } });
    const inbound = cfg.inbounds.find((i: any) => i.tag === 'vless-tls-raw');
    expect(inbound.streamSettings.security).toBe('tls');
    expect(inbound.streamSettings.tlsSettings.certificates).toEqual([{ certificateFile: '/data/tls/cert.pem', keyFile: '/data/tls/key.pem' }]);
    expect(inbound.streamSettings.tlsSettings.serverName).toBe('panel.test');
    expect(inbound.settings.clients.find((c: any) => c.email === 'u7.vless-tls-raw').flow).toBe('xtls-rprx-vision');
    // an inbound without certificate files is never written into the core config
    const skipped: any = buildServerConfig({ inbounds: [{ ...ib, internalPort: 20002, settings: { security: 'tls', tlsSni: 'panel.test' } }], users: [user], apiPort: 20000, probe: { uuid: crypto.randomUUID(), password: 'x' } });
    expect(skipped.inbounds.some((i: any) => i.tag === 'vless-tls-raw')).toBe(false);
  });

  it('builds a link with security=tls, the certificate name and the Vision flow', () => {
    const p = paramsFor(user, ib, ep, 'ali · TLS');
    expect(p).toMatchObject({ tls: true, security: 'tls', sni: 'panel.test', flow: 'xtls-rprx-vision' });
    const back = parseShareLink(shareLink(p));
    expect(back).toMatchObject({ protocol: 'vless', transport: 'raw', tls: true, security: 'tls', sni: 'panel.test', flow: 'xtls-rprx-vision', address: '203.0.113.5', port: 8443 });
  });

  it('SNI routing: exact match wins, unknown names go to REALITY and never to the raw-TLS inbound', () => {
    const routes = [
      { tag: 'vless-tls-raw', sni: 'panel.test' },
      { tag: 'vless-reality', sni: 'www.microsoft.com', realityFallback: true }
    ];
    expect(pickSniRoute(routes, 'panel.test')!.tag).toBe('vless-tls-raw');
    expect(pickSniRoute(routes, 'PANEL.TEST')!.tag).toBe('vless-tls-raw'); // SNI is case-insensitive
    expect(pickSniRoute(routes, 'example.org')!.tag).toBe('vless-reality');
    // without a REALITY route, an unknown SNI is dropped instead of being served a wrong certificate
    expect(pickSniRoute([{ tag: 'vless-tls-raw', sni: 'panel.test' }], 'example.org')).toBeUndefined();
  });
});

describe('API: certificate lifecycle', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let call: ReturnType<typeof api>;
  beforeAll(async () => {
    t = await makeApp();
    call = api(t.app, await login(t.app));
  });
  afterAll(async () => {
    try {
      await t.ctx.core.clearDirectTls();
    } catch {
      /* ignore */
    }
    await t.close();
  });

  it('starts disabled and never exposes key material', async () => {
    const r = await call('GET', '/api/admin/system/direct-tls');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ enabled: false });
    expect(r.body).not.toMatch(/PRIVATE KEY/);
  });

  it('rejects a key that does not match the certificate and a name the certificate does not cover', async () => {
    const mismatch = await call('POST', '/api/admin/system/direct-tls', { certPem: cert, keyPem: otherKey, sni: 'panel.test' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error).toMatch(/does not match/i);
    const wrongName = await call('POST', '/api/admin/system/direct-tls', { certPem: cert, keyPem: key, sni: 'other.test' });
    expect(wrongName.status).toBe(400);
    expect(wrongName.json.error).toMatch(/not valid for/i);
    expect((await call('GET', '/api/admin/system/direct-tls')).json.enabled).toBe(false);
  });

  it('enables raw VLESS+TLS, creates the inbound and the certificate files, and serves it in subscriptions', async () => {
    const r = await call('POST', '/api/admin/system/direct-tls', { certPem: cert, keyPem: key, sni: 'panel.test' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enabled: true, sni: 'panel.test' });
    expect(r.body).not.toMatch(/PRIVATE KEY/);
    const dir = path.join(t.ctx.config.dataDir, 'tls');
    expect(fs.statSync(path.join(dir, 'cert.pem')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, 'key.pem')).mode & 0o777).toBe(0o600);
    const row = t.ctx.db.prepare("SELECT * FROM inbounds WHERE tag = 'vless-tls-raw'").get() as any;
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.settings)).toMatchObject({ security: 'tls', tlsSni: 'panel.test' });

    const prof = (await call('GET', '/api/admin/profiles')).json.profiles.find((p: any) => p.id === 'vless-raw-tls');
    expect(prof.requiresDirectTls).toBe(true);
    // the certificate gate is satisfied; only the (test-env) missing Xray binary keeps it inactive
    expect(prof.availability.reason || '').not.toMatch(/Direct TLS/);

    const u = (await call('POST', '/api/admin/users', { username: 'tlsonly', allowedProtocols: ['vless'], allowedTransports: ['raw'], allowedSecurities: ['tls'] })).json;
    expect(u.configCount).toBeGreaterThan(0);
    const cfgs = (await call('GET', `/api/admin/users/${u.id}/configs`)).json.items;
    expect(cfgs).toHaveLength(1);
    const link = new URL(cfgs[0].link.replace('vless://', 'https://'));
    expect(link.searchParams.get('security')).toBe('tls');
    expect(link.searchParams.get('sni')).toBe('panel.test');
    expect(link.searchParams.get('flow')).toBe('xtls-rprx-vision');
    expect(link.port).toBe('3999'); // the direct endpoint this test app advertises
  });

  it('disabling removes the inbound, the files and stops generating the configs', async () => {
    const r = await call('DELETE', '/api/admin/system/direct-tls');
    expect(r.status).toBe(200);
    expect(r.json.enabled).toBe(false);
    expect(t.ctx.db.prepare("SELECT COUNT(*) c FROM inbounds WHERE tag = 'vless-tls-raw'").get()).toEqual({ c: 0 });
    expect(fs.existsSync(path.join(t.ctx.config.dataDir, 'tls', 'key.pem'))).toBe(false);
    const cat = (await call('GET', '/api/admin/config-catalog')).json;
    expect(cat.securities.find((s: any) => s.value === 'tls').configs).toBe(0);
  });
});
