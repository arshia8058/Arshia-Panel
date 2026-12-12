import { describe, expect, it } from 'vitest';
import { resolvePublicUrl, resolveStatic, linkEndpoint, linkOrigin, originFromRequest, isPublicHostName, isUnspecifiedHost, discoverPublicIp, type PublicUrl } from '../../src/services/publicurl.js';

const okFetch = (ip: string) => async () => ({ ok: true, text: async () => ip });
const pub = (origin: string, source: PublicUrl['source']): PublicUrl => ({ origin, panelUrl: `${origin}/`, apiBaseUrl: `${origin}/v1`, source });

describe('public address resolution (direct IP:port, Amyrax order)', () => {
  it('FORCE_HOST wins and keeps the allocated port', () => {
    const r = resolveStatic({ env: { FORCE_HOST: '198.51.100.7', SERVER_IP: '8.8.4.4', DOMAIN: 'panel.example.org' }, port: 24567 })!;
    expect(r.source).toBe('FORCE_HOST');
    expect(r.panelUrl).toBe('http://198.51.100.7:24567/');
  });
  it('FORCE_HOST may be loopback (explicit) but never 0.0.0.0 / ::', () => {
    expect(resolveStatic({ env: { FORCE_HOST: '127.0.0.1' }, port: 3000 })!.panelUrl).toBe('http://127.0.0.1:3000/');
    expect(resolveStatic({ env: { FORCE_HOST: '0.0.0.0' }, port: 3000 })).toBeNull();
    expect(resolveStatic({ env: { FORCE_HOST: '::' }, port: 3000 })).toBeNull();
  });
  it('DOMAIN / PUBLIC_BASE_URL must be public (localhost, private IPs are skipped)', () => {
    expect(resolveStatic({ env: { DOMAIN: 'localhost' }, port: 3000 })).toBeNull();
    expect(resolveStatic({ env: { PUBLIC_BASE_URL: 'http://192.168.1.5:3000' }, port: 3000 })).toBeNull();
    expect(resolveStatic({ env: { DOMAIN: '0.0.0.0' }, port: 3000 })).toBeNull();
    expect(resolveStatic({ env: { PUBLIC_BASE_URL: 'https://vpn.example.org:8443' }, port: 3000 })!.origin).toBe('https://vpn.example.org:8443');
  });
  it('SERVER_IP / P_SERVER_IP are used only when public, with the allocated port', () => {
    expect(resolveStatic({ env: { P_SERVER_IP: '0.0.0.0' }, port: 25565 })).toBeNull();
    expect(resolveStatic({ env: { SERVER_IP: '10.0.0.4' }, port: 25565 })).toBeNull();
    expect(resolveStatic({ env: { P_SERVER_IP: '45.10.20.30' }, port: 25565 })!.panelUrl).toBe('http://45.10.20.30:25565/');
  });
  it('a saved domain beats the allocated IP; a saved IP does not (Amyrax resolvePublicHost)', () => {
    expect(resolveStatic({ env: { SERVER_IP: '45.10.20.30' }, port: 25565, savedOrigin: 'https://panel.example.org' })!.source).toBe('saved');
    expect(resolveStatic({ env: { SERVER_IP: '45.10.20.30' }, port: 25565, savedOrigin: 'http://46.1.2.3:25565' })!.source).toBe('SERVER_IP');
    expect(resolveStatic({ env: {}, port: 25565, savedOrigin: 'http://46.1.2.3:25565' })!.source).toBe('saved');
    expect(resolveStatic({ env: {}, port: 25565, savedOrigin: 'http://127.0.0.1:25565' })).toBeNull();
  });
  it('discovery gives http://<public-ip>:<port>/ and ignores private answers', async () => {
    const r = await resolvePublicUrl({ env: {}, port: 24567, fetch: okFetch('91.107.1.2') as any });
    expect(r.source).toBe('discovered');
    expect(r.panelUrl).toBe('http://91.107.1.2:24567/');
    expect(await discoverPublicIp({ fetch: okFetch('10.1.1.1') as any, timeoutMs: 200 })).toBeNull();
    const f = await resolvePublicUrl({ env: {}, port: 24567, fetch: okFetch('10.1.1.1') as any, timeoutMs: 200 });
    expect(f.source).toBe('fallback');
    expect(f.warning).toMatch(/FORCE_HOST/);
  });
});

describe('link endpoint (what every config and subscription uses)', () => {
  const base = { linkHost: '', linkPort: 0, linkTls: false, listenPort: 24567, env: {} };
  it('direct public IP:port from the resolved address', () => {
    expect(linkEndpoint({ ...base, publicUrl: pub('http://91.107.1.2:24567', 'discovered') })).toEqual({ host: '91.107.1.2', port: 24567, tls: false });
  });
  it('never emits the 127.0.0.1 fallback, 0.0.0.0, or a learned private address', () => {
    expect(linkEndpoint({ ...base, publicUrl: pub('http://127.0.0.1:24567', 'fallback') })).toBeNull();
    expect(linkEndpoint({ ...base, publicUrl: pub('http://10.0.0.5:24567', 'learned') })).toBeNull();
    expect(linkEndpoint({ ...base, publicUrl: null })).toBeNull();
    expect(linkEndpoint({ ...base, linkHost: '0.0.0.0', publicUrl: pub('http://91.107.1.2:24567', 'discovered') })).toBeNull();
  });
  it('explicit FORCE_HOST loopback is honored (local tests)', () => {
    expect(linkEndpoint({ ...base, publicUrl: pub('http://127.0.0.1:24567', 'FORCE_HOST') })).toEqual({ host: '127.0.0.1', port: 24567, tls: false });
  });
  it('link host / port / TLS settings and LINK_PORT / LINK_TLS env override', () => {
    const p = pub('http://91.107.1.2:24567', 'discovered');
    expect(linkEndpoint({ ...base, linkHost: 'vpn.example.org', publicUrl: p })).toEqual({ host: 'vpn.example.org', port: 24567, tls: false });
    expect(linkEndpoint({ ...base, publicUrl: p, env: { LINK_PORT: '8443', LINK_TLS: 'true' } })).toEqual({ host: '91.107.1.2', port: 8443, tls: true });
    expect(linkEndpoint({ ...base, publicUrl: pub('https://panel.example.org', 'DOMAIN') })).toEqual({ host: 'panel.example.org', port: 443, tls: true });
    expect(linkOrigin({ host: '2001:4860::1', port: 24567, tls: false })).toBe('http://[2001:4860::1]:24567');
  });
});

describe('learning the origin from admin visits', () => {
  it('learns only public hosts', () => {
    expect(originFromRequest({ host: '91.107.1.2:24567' }, 'http')).toBe('http://91.107.1.2:24567');
    expect(originFromRequest({ host: '0.0.0.0:24567' }, 'http')).toBeNull();
    expect(originFromRequest({ host: '127.0.0.1:24567' }, 'http')).toBeNull();
    expect(originFromRequest({ host: '192.168.1.10:24567' }, 'http')).toBeNull();
    expect(originFromRequest({ host: 'myserver:24567' }, 'http')).toBeNull();
    expect(isPublicHostName('panel.example.org')).toBe(true);
    expect(isPublicHostName('router.local')).toBe(false);
    expect(isUnspecifiedHost('0.0.0.0:80')).toBe(true);
  });
});

describe('READY block', () => {
  it('prints http://<public-ip>:<port>/', async () => {
    const { readyLines } = await import('../../src/startup.js');
    const lines = readyLines({ config: { dataDir: '/data', basePath: '' } as any, publicUrl: pub('http://91.107.1.2:24567', 'discovered'), localUrl: 'http://127.0.0.1:24567/', setupToken: null, setupTokenFile: '', dbLabel: 'x' }).join('\n');
    expect(lines).toContain('Panel URL:             http://91.107.1.2:24567/');
    expect(lines).not.toMatch(/trycloudflare|tunnel/i);
  });
});
