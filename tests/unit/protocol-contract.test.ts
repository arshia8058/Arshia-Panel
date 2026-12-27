import { describe, expect, it } from 'vitest';
import { buildServerConfig, clientVariants, paramsFor, parseShareLink, shareLink, xrayClientConfig } from '../../src/adapters/xray/config.js';
import type { AdapterUser, Endpoint } from '../../src/adapters/types.js';
type InboundRow = any;

/**
 * Server and client are generated from the same inbound row; every value the client sends must be the value the
 * server listens for. These assertions are the contract of the generator and do not need a running core.
 */
const INBOUNDS: InboundRow[] = [
  { id: 1, tag: 'vless-ws', protocol: 'vless', transport: 'ws', path: '/p/vless-ws', enabled: 1, settings: { security: 'none' } },
  { id: 2, tag: 'vless-httpupgrade', protocol: 'vless', transport: 'httpupgrade', path: '/p/vless-hu', enabled: 1, settings: { security: 'none' } },
  { id: 3, tag: 'vmess-ws', protocol: 'vmess', transport: 'ws', path: '/p/vmess-ws', enabled: 1, settings: { security: 'none' } },
  { id: 4, tag: 'trojan-ws', protocol: 'trojan', transport: 'ws', path: '/p/trojan-ws', enabled: 1, settings: { security: 'none' } },
  { id: 5, tag: 'shadowsocks-ws', protocol: 'shadowsocks', transport: 'ws', path: '/p/ss-ws', enabled: 1, settings: { security: 'none', method: 'aes-256-gcm' } },
  { id: 6, tag: 'vless-grpc', protocol: 'vless', transport: 'grpc', path: '/p.vless-grpc', enabled: 1, settings: { security: 'none' } },
  { id: 7, tag: 'vmess-grpc', protocol: 'vmess', transport: 'grpc', path: '/p.vmess-grpc', enabled: 1, settings: { security: 'none' } },
  { id: 8, tag: 'trojan-grpc', protocol: 'trojan', transport: 'grpc', path: '/p.trojan-grpc', enabled: 1, settings: { security: 'none' } },
  { id: 9, tag: 'vless-xhttp', protocol: 'vless', transport: 'xhttp', path: '/p/vless-xh', enabled: 1, settings: { security: 'none', modes: ['packet-up', 'stream-up'] } },
  { id: 10, tag: 'vless-reality', protocol: 'vless', transport: 'raw', path: '/p/vless-reality', enabled: 1, settings: { security: 'reality', sni: 'www.microsoft.com', target: 'www.microsoft.com:443', realityPublicKey: 'pub', realityShortId: 'abcd' } },
  { id: 11, tag: 'vless-xhttp-reality', protocol: 'vless', transport: 'xhttp', path: '/p/vless-xhr', enabled: 1, settings: { security: 'reality', sni: 'www.apple.com', target: 'www.apple.com:443', modes: ['stream-one', 'stream-up', 'packet-up'], realityPublicKey: 'pub', realityShortId: 'abcd' } },
  { id: 12, tag: 'vless-tls-raw', protocol: 'vless', transport: 'raw', path: '/p/vless-tls', enabled: 1, settings: { security: 'tls', tlsSni: 'panel.example.com', certFile: '/tmp/c', keyFile: '/tmp/k' } }
] as any;

const user: AdapterUser = {
  id: 7,
  username: 'contract',
  creds: { uuid: '11111111-2222-4333-8444-555555555555', password: 'pw-contract', mtSecret: '00'.repeat(16) },
  allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks'],
  canConnect: true
};
const ep: Endpoint = { serverId: 1, name: 'Direct', address: '203.0.113.10', port: 3999, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
const reality = { privateKey: 'priv', publicKey: 'pub', shortId: 'abcd', serverNames: ['www.microsoft.com'] } as any;

function serverFor(ib: InboundRow) {
  const cfg: any = buildServerConfig({
    inbounds: [{ ...ib, internalPort: 20000 + ib.id }],
    users: [user],
    apiPort: 20999,
    probe: { uuid: '00000000-0000-4000-8000-000000000000', password: 'probe' },
    reality
  });
  return cfg.inbounds.find((i: any) => i.tag === ib.tag);
}

describe('clash export matches the transport', () => {
  it('renders raw (tcp) inbounds as tcp, not ws', async () => {
    const { clashProfile } = await import('../../src/modules/subscriptions/formats.js');
    const p = paramsFor(user, INBOUNDS[11], ep, 'raw-tls', clientVariants(INBOUNDS[11])[0]);
    const yaml = clashProfile([{ protocol: p.protocol, transport: p.transport, variant: 'R', inboundTag: 'vless-tls-raw', remark: 'R', link: shareLink(p), endpoint: ep, params: p as any }]);
    expect(yaml).toContain('network: tcp');
    expect(yaml).not.toContain('network: ws');
    expect(yaml).toContain('flow: xtls-rprx-vision');
  });
});

describe('generated client matches the generated server', () => {
  for (const ib of INBOUNDS) {
    const variants = clientVariants(ib);
    for (const v of variants) {
      it(`${ib.tag} · ${v.label}`, () => {
        const srv = serverFor(ib);
        expect(srv, `${ib.tag} must exist in the server config`).toBeTruthy();
        const stream = srv.streamSettings;
        const p = paramsFor(user, ib, ep, 'r', v);
        const link = shareLink(p);
        const back = parseShareLink(link);

        // 1. transport name is the server's network
        expect(back.transport, 'transport name').toBe(ib.transport === 'raw' ? 'raw' : stream.network);

        // 2. security matches
        const sec = ib.settings.security ?? 'none';
        if (sec === 'reality') expect(back.security, 'reality security').toBe('reality');
        else if (sec === 'tls') { expect(back.tls, 'tls flag').toBe(true); expect(back.security).toBe('tls'); }
        else { expect(back.tls, 'no tls').toBe(false); expect(back.security ?? 'none', 'no security').toBe('none'); }

        // 3. path / service name
        const srvPath = stream.wsSettings?.path ?? stream.httpupgradeSettings?.path ?? stream.xhttpSettings?.path ?? null;
        if (srvPath) expect(back.path.split('?')[0], 'path').toBe(srvPath);
        if (stream.grpcSettings) {
          expect(back.path.replace(/^\//, ''), 'grpc serviceName').toBe(stream.grpcSettings.serviceName);
          // Xray's gRPC listener registers both /service/Tun and /service/TunMulti, so a `multi` client works
          // against a server whose own multiMode is false (the flag is read on the dial path only); the mode must
          // simply survive the link round-trip.
          expect(back.mode, 'grpc mode round-trips').toBe(v.mode === 'multi' ? 'multi' : 'gun');
        }
        if (stream.xhttpSettings) {
          // the server must accept the mode the link asks for
          expect(['auto', back.mode], `xhttp mode ${back.mode}`).toContain(stream.xhttpSettings.mode ?? 'auto');
        }

        // 4. reality key material is the server's
        if (sec === 'reality') {
          expect(stream.security, 'server security').toBe('reality');
          expect(back.pbk, 'pbk').toBe(reality.publicKey);
          expect(back.sid, 'sid').toBe(reality.shortId);
          expect(stream.realitySettings.serverNames, 'serverNames').toContain(back.sni);
          expect(stream.realitySettings.shortIds, 'shortIds').toContain(back.sid);
        }

        // 5. the xray client outbound (JSON subscription) carries the same values
        const out: any = (xrayClientConfig([back]) as any).outbounds[0];
        const ss = out.streamSettings;
        expect(ss.network, 'outbound network').toBe(stream.network);
        if (stream.grpcSettings) expect(ss.grpcSettings?.serviceName, 'outbound serviceName').toBe(stream.grpcSettings.serviceName);
        if (stream.wsSettings) expect(ss.wsSettings?.path, 'outbound ws path').toBe(stream.wsSettings.path);
        // WS 0-RTT must reach the Xray client as maxEarlyData, never as a query inside the path
        if (v.mode === 'ed') {
          expect(ss.wsSettings?.path, 'ed path is clean').toBe(stream.wsSettings.path);
          expect(ss.wsSettings?.maxEarlyData, 'maxEarlyData').toBe(2048);
          expect(ss.wsSettings?.earlyDataHeaderName).toBe('Sec-WebSocket-Protocol');
        } else if (stream.wsSettings) {
          expect(ss.wsSettings?.maxEarlyData, 'no early data on the plain variant').toBeUndefined();
        }
        if (stream.xhttpSettings) expect(ss.xhttpSettings?.path, 'outbound xhttp path').toBe(stream.xhttpSettings.path);
        if (stream.realitySettings) {
          // current Xray client field is `password` (legacy alias: publicKey); server must not floor the client version
          expect(ss.realitySettings?.password, 'outbound pbk').toBe(reality.publicKey);
          expect(stream.realitySettings.minClientVer, 'minClientVer').toBe('0.0.0');
        }
        if (stream.security === 'tls') expect(ss.security, 'outbound security').toBe('tls');
      });
    }
  }
});
