import { describe, expect, it } from 'vitest';
import { parseHttpsNameValue, isReachableLinkHost } from '../../src/services/publicurl.js';
import { XrayAdapter, endpointCapability, endpointCanServe, profileFor } from '../../src/adapters/xray/service.js';
import { isCleartextPublicEntry } from '../../src/services/catalog.js';
import type { Endpoint } from '../../src/adapters/types.js';
import type { InboundRow } from '../../src/adapters/xray/config.js';

/**
 * Addressing / endpoint-capability / issuance-policy regressions (2026-12-27 audit). Pure unit level:
 * no core is started, configs are only generated and inspected.
 */

const ep = (over: Partial<Endpoint> = {}): Endpoint => ({
  serverId: 9, name: 'S', address: '203.0.113.20', port: 3999, tls: false, sni: '', hostHeader: '',
  fingerprint: 'chrome', pathPrefix: '', ...over
});
const ib = (over: Partial<InboundRow> = {}): InboundRow => ({
  id: 1, tag: 'vless-ws', protocol: 'vless', transport: 'ws', path: '/p/vless-ws', enabled: true, settings: {}, ...over
});
const user = { id: 7, username: 'u7', creds: { uuid: '00000000-0000-4000-8000-000000000000', password: 'pw', mtSecret: '' }, allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks'], canConnect: true };

function adapter(inbounds: InboundRow[], over: Record<string, unknown> = {}) {
  const a = new XrayAdapter({
    dataDir: '/tmp/addressing-policy-test',
    listInbounds: () => inbounds,
    probe: () => ({ uuid: user.creds.uuid, password: 'probe' }),
    egressLink: () => '',
    log: () => undefined,
    testResults: () => ({}),
    remark: (u, i, e, v) => `${u.username} · ${i.protocol}-${v.label} · ${e.name}`,
    reality: () => ({ privateKey: 'x', publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', shortId: 'abcd1234' }),
    basePath: '',
    directTls: () => true,
    ...over
  } as any);
  return a;
}

describe('parseHttpsNameValue (port/path are kept, invalid values rejected loudly)', () => {
  it('keeps an explicit port and path prefix', () => {
    expect(parseHttpsNameValue('panel.example.com')).toEqual({ value: { name: 'panel.example.com', port: 443, pathPrefix: '' } });
    expect(parseHttpsNameValue('panel.example.com:8443')).toEqual({ value: { name: 'panel.example.com', port: 8443, pathPrefix: '' } });
    expect(parseHttpsNameValue('https://panel.example.com:8443/edge/')).toEqual({ value: { name: 'panel.example.com', port: 8443, pathPrefix: '/edge' } });
    expect(parseHttpsNameValue('')).toBeNull();
    expect(parseHttpsNameValue(undefined)).toBeNull();
  });
  it('rejects http, IP literals, credentials and bad ports instead of truncating to :443', () => {
    for (const bad of ['http://panel.example.com', '203.0.113.9', 'https://user:pw@panel.example.com', 'panel.example.com:99999', 'localhost', 'https://panel.example.com/?x=1']) {
      const r = parseHttpsNameValue(bad);
      expect(r && 'error' in r, bad).toBe(true);
    }
  });
});

describe('isReachableLinkHost', () => {
  it('accepts public IPs and dotted public names only', () => {
    expect(isReachableLinkHost('203.0.113.9')).toBe(true);
    expect(isReachableLinkHost('direct.example.com')).toBe(true);
    for (const bad of ['127.0.0.1', '::1', '0.0.0.0', '192.168.1.5', '10.0.0.5', 'localhost', 'panel.local', 'single', '']) {
      expect(isReachableLinkHost(bad), bad).toBe(false);
    }
  });
});

describe('endpoint capability (gate on what the endpoint can carry, not only httpOnly)', () => {
  it('classifies internal / edge / direct', () => {
    expect(endpointCapability(ep({ address: '127.0.0.1', tls: true }))).toBe('internal');
    expect(endpointCapability(ep({ tls: true }))).toBe('edge');
    expect(endpointCapability(ep({ httpOnly: true, tls: true }))).toBe('edge');
    expect(endpointCapability(ep())).toBe('direct');
  });

  it('a non-internal TLS endpoint issues no gRPC, REALITY, raw-TLS or XHTTP stream-up', () => {
    const cdn = ep({ address: 'cdn.example.com', port: 443, tls: true, sni: 'cdn.example.com', hostHeader: 'cdn.example.com' });
    const inbounds = [
      ib({ id: 1, tag: 'vless-ws' }),
      ib({ id: 2, tag: 'vless-grpc', transport: 'grpc', path: '/p.vless-grpc' }),
      ib({ id: 3, tag: 'vless-reality', transport: 'raw', path: '', settings: { security: 'reality', sni: 'www.example.com', realityPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', realityShortId: 'abcd1234' } }),
      ib({ id: 4, tag: 'vless-tls-raw', transport: 'raw', path: '', settings: { security: 'tls', tlsSni: 'panel.example.com' } }),
      ib({ id: 5, tag: 'vless-xhttp', transport: 'xhttp', path: '/p/vless-xh', settings: { modes: ['packet-up', 'stream-up'] } })
    ];
    const entries = adapter(inbounds).buildConfigs(user as any, [cdn]);
    const tags = entries.map((e) => e.inboundTag);
    expect(tags).toContain('vless-ws');
    expect(tags).not.toContain('vless-grpc');
    expect(tags).not.toContain('vless-reality');
    expect(tags).not.toContain('vless-tls-raw');
    const xh = entries.filter((e) => e.inboundTag === 'vless-xhttp');
    expect(xh.map((e) => (e.params as any).mode)).toEqual(['packet-up']);
    expect(entries.every((e) => (e.params as any).tls === true)).toBe(true);
    expect(endpointCanServe(cdn, inbounds[1])).toBe(false);
    expect(endpointCanServe(ep(), inbounds[1])).toBe(true);
  });

  it('the direct endpoint still carries everything, including REALITY and gRPC', () => {
    const inbounds = [
      ib({ id: 2, tag: 'vless-grpc', transport: 'grpc', path: '/p.vless-grpc' }),
      ib({ id: 3, tag: 'vless-reality', transport: 'raw', path: '', settings: { security: 'reality', sni: 'www.example.com', realityPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', realityShortId: 'abcd1234' } })
    ];
    const entries = adapter(inbounds).buildConfigs(user as any, [ep()]);
    expect(entries.map((e) => e.inboundTag).sort()).toEqual(['vless-grpc', 'vless-grpc', 'vless-reality']);
  });
});

describe('direct TLS (raw VLESS + panel certificate) is actually generated', () => {
  const tlsIb = ib({ id: 4, tag: 'vless-tls-raw', transport: 'raw', path: '', settings: { security: 'tls', tlsSni: 'panel.example.com' } });
  it('maps to the vless-raw-tls profile, not vless-raw-none', () => {
    expect(profileFor(tlsIb, { label: 'TCP-TLS' }, {})?.id).toBe('vless-raw-tls');
    expect(profileFor(tlsIb, { label: 'TCP-TLS' }, { tls: false, httpOnly: false })?.id).toBe('vless-raw-tls');
  });
  it('survives the availability gate when a core binary is present', () => {
    const a = adapter([tlsIb]);
    (a as any).binary = { path: '/nonexistent/xray', version: '26.11.9' };
    const entries = a.buildConfigs(user as any, [ep()]);
    expect(entries).toHaveLength(1);
    expect(entries[0].profileId).toBe('vless-raw-tls');
    expect(entries[0].link).toContain('security=tls');
    expect(entries[0].link).toContain('sni=panel.example.com');
    expect(entries[0].remark).toContain('TCP-TLS');
  });
});

describe('cleartext VLESS/Trojan detection (label + deprioritise, never present as universal)', () => {
  it('flags only cleartext vless/trojan to a reachable public host', () => {
    const mk = (protocol: string, address: string, params: Record<string, unknown>) =>
      ({ protocol, transport: 'ws', inboundTag: 'x', remark: 'r', link: 'l', endpoint: ep({ address }), params }) as any;
    expect(isCleartextPublicEntry(mk('vless', '203.0.113.20', { tls: false }))).toBe(true);
    expect(isCleartextPublicEntry(mk('trojan', 'direct.example.com', { tls: false }))).toBe(true);
    expect(isCleartextPublicEntry(mk('vless', '203.0.113.20', { tls: true, security: 'tls' }))).toBe(false);
    expect(isCleartextPublicEntry(mk('vless', '203.0.113.20', { tls: false, security: 'reality' }))).toBe(false);
    expect(isCleartextPublicEntry(mk('vmess', '203.0.113.20', { tls: false }))).toBe(false);
    expect(isCleartextPublicEntry(mk('vless', '127.0.0.1', { tls: false }))).toBe(false);
  });
});
