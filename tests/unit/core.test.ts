import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { shareLink, parseShareLink, paramsFor, buildServerConfig, xrayClientConfig, parseEmail, clientVariants, type InboundRow } from '../../src/adapters/xray/config.js';
import { GeoService, emojiFlag } from '../../src/services/geo.js';
import { makeClientHandshake, openClientHandshake, TAG_PADDED, looksLikeHttp, newSecret } from '../../src/adapters/mtproto/obfs.js';
import { clashProfile, detectFormat, render } from '../../src/modules/subscriptions/formats.js';
import { singboxProfile } from '../../src/adapters/singbox/format.js';
import { effectiveStatus, periodStart } from '../../src/modules/users/service.js';
import { totp, verifyTotp, newTotpSecret, base32Decode, base32Encode } from '../../src/security/totp.js';
import { can } from '../../src/security/rbac.js';
import { hashPassword, verifyPassword } from '../../src/security/password.js';
import { redact } from '../../src/services/logging.js';

const user = { id: 7, username: 'ali', creds: { uuid: crypto.randomUUID(), password: 'p@ss/word+1', mtSecret: newSecret() }, allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'], canConnect: true };
const ep = { serverId: 1, name: 'Direct', address: '203.0.113.5', port: 8443, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
const tlsEp = { ...ep, address: 'panel.example.net', port: 443, tls: true, sni: 'panel.example.net', hostHeader: 'panel.example.net' };
const ib = (protocol: any, transport: any): InboundRow => ({ id: 1, tag: `${protocol}-${transport}`, protocol, transport, path: `/x/${protocol}`, enabled: true, settings: protocol === 'shadowsocks' ? { method: 'aes-256-gcm' } : {} });

describe('share links', () => {
  for (const [p, t] of [['vless', 'ws'], ['vless', 'httpupgrade'], ['vmess', 'ws'], ['vmess', 'httpupgrade'], ['trojan', 'ws'], ['trojan', 'httpupgrade'], ['shadowsocks', 'ws']] as const) {
    for (const e of [ep, tlsEp]) {
      it(`${p}/${t} ${e.tls ? 'tls' : 'plain'} round-trips through the link`, () => {
        const params = paramsFor(user, ib(p, t), e, 'ali · test');
        const back = parseShareLink(shareLink(params));
        expect(back.protocol).toBe(p);
        expect(back.transport).toBe(t);
        expect(back.address).toBe(e.address);
        expect(back.port).toBe(e.port);
        expect(back.path).toBe(`/x/${p}`);
        expect(back.tls).toBe(e.tls);
        if (p === 'vless' || p === 'vmess') expect(back.uuid).toBe(user.creds.uuid);
        else expect(back.password).toBe(user.creds.password);
        if (p === 'shadowsocks') expect(back.method).toBe('aes-256-gcm');
        expect(back.remark).toBe('ali · test');
      });
    }
  }
});

describe('xray server config', () => {
  it('includes only users that may connect and have the protocol, plus the probe client', () => {
    const cfg: any = buildServerConfig({ inbounds: [{ ...ib('vless', 'ws'), internalPort: 20001 }], users: [user, { ...user, id: 8, canConnect: false }, { ...user, id: 9, allowedProtocols: ['vmess'] }], apiPort: 20000, probe: { uuid: crypto.randomUUID(), password: 'x' } });
    const inbound = cfg.inbounds.find((i: any) => i.tag === 'vless-ws');
    expect(inbound.listen).toBe('127.0.0.1');
    expect(inbound.settings.clients.map((c: any) => c.email)).toEqual(['probe.vless-ws', 'u7.vless-ws']);
    expect(cfg.routing.rules.some((r: any) => r.outboundTag === 'block' && r.ip?.includes('127.0.0.0/8'))).toBe(true);
    expect(parseEmail('u7.vless-ws')).toEqual({ userId: 7, tag: 'vless-ws', probe: false });
  });
  it('freedom keeps Xray\'s private-address block by default; ARSHIA_EGRESS_ALLOW_PRIVATE=1 opens both loopbacks and nothing else', () => {
    const input = { inbounds: [{ ...ib('vless', 'ws'), internalPort: 20001 }], users: [user], apiPort: 20000, probe: { uuid: crypto.randomUUID(), password: 'x' } };
    const freedom = (c: any) => c.outbounds.find((o: any) => o.tag === 'direct');
    const prev = process.env.ARSHIA_EGRESS_ALLOW_PRIVATE;
    try {
      delete process.env.ARSHIA_EGRESS_ALLOW_PRIVATE;
      expect(freedom(buildServerConfig(input)).settings?.finalRules).toBeUndefined();
      process.env.ARSHIA_EGRESS_ALLOW_PRIVATE = '1';
      // a name such as localtest.me resolves to 127.0.0.1 and ::1; freedom may dial the IPv6 answer on dual-stack hosts
      expect(freedom(buildServerConfig(input)).settings.finalRules).toEqual([{ action: 'allow', ip: ['127.0.0.0/8', '::1/128'] }]);
    } finally {
      if (prev === undefined) delete process.env.ARSHIA_EGRESS_ALLOW_PRIVATE;
      else process.env.ARSHIA_EGRESS_ALLOW_PRIVATE = prev;
    }
  });
  it('client config carries fragment as a finalmask TCP layer on the TLS outbound (no deprecated freedom dialer)', () => {
    const c: any = xrayClientConfig([paramsFor(user, ib('vless', 'ws'), tlsEp, 'r')], { fragment: { packets: 'tlshello', length: '100-200', interval: '10-20' } });
    expect(c.outbounds[0].streamSettings.finalmask).toEqual({ tcp: [{ type: 'fragment', settings: { packets: 'tlshello', lengths: ['100-200'], delays: ['10-20'] } }] });
    expect(c.outbounds[0].streamSettings.sockopt).toBeUndefined();
    expect(c.outbounds.some((o: any) => o.tag === 'fragment')).toBe(false);
  });
});

describe('MTProto obfuscated2', () => {
  it('server opens a client handshake made with the same secret and the ciphers agree', () => {
    const secret = Buffer.from(newSecret(), 'hex');
    const c = makeClientHandshake(TAG_PADDED, 2, secret);
    const s = openClientHandshake(c.packet, secret)!;
    expect(s.tag).toBe(TAG_PADDED);
    expect(s.dc).toBe(2);
    const msg = crypto.randomBytes(100);
    expect(s.dec.update(c.enc.update(msg)).equals(msg)).toBe(true);
    expect(c.dec.update(s.enc.update(msg)).equals(msg)).toBe(true);
  });
  it('rejects a wrong secret and never confuses MTProto with HTTP', () => {
    const c = makeClientHandshake(TAG_PADDED, 2, Buffer.from(newSecret(), 'hex'));
    expect(openClientHandshake(c.packet, Buffer.from(newSecret(), 'hex'))).toBeNull();
    for (let i = 0; i < 200; i++) expect(looksLikeHttp(makeClientHandshake(TAG_PADDED, 2, null).packet)).toBe(false);
    expect(looksLikeHttp(Buffer.from('GET / HTTP/1.1\r\n'))).toBe(true);
    expect(looksLikeHttp(Buffer.from('OPTIONS * HTTP/1.1'))).toBe(true);
  });
});

describe('subscription formats', () => {
  const entries = (['vless', 'vmess', 'trojan', 'shadowsocks'] as const).map((p) => {
    const params = paramsFor(user, ib(p, 'ws'), ep, `ali ${p}`);
    return { protocol: p, transport: 'ws', inboundTag: p, remark: params.remark, link: shareLink(params), endpoint: ep, params: params as any };
  });
  it('detects clients from the User-Agent', () => {
    expect(detectFormat('ClashMetaForAndroid/2.10', '')).toBe('clash');
    expect(detectFormat('FlClash/0.8', '')).toBe('clash');
    expect(detectFormat('SFA/1.11', '')).toBe('singbox');
    expect(detectFormat('v2rayNG/1.9.30', '')).toBe('base64');
    expect(detectFormat('Mozilla/5.0 Chrome/120', 'text/html')).toBe('html');
    expect(detectFormat('anything', '', 'sing-box')).toBe('singbox');
  });
  it('base64 decodes to the share links', () => {
    const b = render('base64', entries, { fragment: { packets: 'tlshello', length: '1', interval: '1' } }).body;
    expect(Buffer.from(b, 'base64').toString().split('\n')).toEqual(entries.map((e) => e.link));
  });
  it('format=fragment carries the finalmask fragment layer + params on a TLS config, endpoint unchanged', () => {
    const params = paramsFor(user, ib('vless', 'ws'), tlsEp, 'ali vless ws tls');
    const entry: any = { protocol: 'vless', transport: 'ws', inboundTag: 'vless-ws', remark: params.remark, link: shareLink(params), endpoint: tlsEp, params };
    const frag = { packets: 'tlshello', length: '100-200', interval: '10-20' };
    const single: any = JSON.parse(render('fragment', [entry], { fragment: frag, single: true }).body);
    const proxy = single.outbounds.find((o: any) => o.tag === 'proxy');
    expect(proxy.settings.address).toBe(tlsEp.address);
    expect(proxy.settings.port).toBe(tlsEp.port);
    const mask = { tcp: [{ type: 'fragment', settings: { packets: 'tlshello', lengths: ['100-200'], delays: ['10-20'] } }] };
    expect(proxy.streamSettings.finalmask).toEqual(mask);
    expect(proxy.streamSettings.sockopt).toBeUndefined();
    expect(single.outbounds.some((o: any) => o.tag === 'fragment')).toBe(false);
    const all: any = JSON.parse(render('fragment', [entry], { fragment: frag }).body);
    expect(all).toHaveLength(1);
    expect(all[0].outbounds[0].streamSettings.finalmask).toEqual(mask);
    // format=xray is the same export without the fragment layer
    const plain: any = JSON.parse(render('xray', [entry], { fragment: frag, single: true }).body);
    expect(plain.outbounds[0].streamSettings.finalmask).toBeUndefined();
  });
  it('clash profile lists every proxy Mihomo can run and a url-test group', () => {
    const y = clashProfile(entries);
    // these entries are direct/no-TLS: the Trojan one is dead in Mihomo (its Trojan always dials TLS), so it is left out
    for (const e of entries.filter((e) => e.protocol !== 'trojan')) expect(y).toContain(JSON.stringify(e.remark));
    expect(y).not.toContain(JSON.stringify('ali trojan'));
    expect(y).toContain('type: url-test');
    expect(y).toContain('plugin: v2ray-plugin');
  });
  it('sing-box profile has urltest + selector and one outbound per config', () => {
    const s: any = singboxProfile(entries);
    expect(s.outbounds.filter((o: any) => ['vless', 'vmess', 'trojan', 'shadowsocks'].includes(o.type))).toHaveLength(4);
    expect(s.outbounds.find((o: any) => o.type === 'urltest').outbounds).toHaveLength(4);
  });
});

describe('users: status and periods', () => {
  const base = { status: 'active', expire_at: null as number | null, quota_bytes: 0, used_up: 0, used_down: 0, start_on_first_use: 0, activated_at: null as number | null };
  it('computes effective status', () => {
    expect(effectiveStatus(base)).toBe('active');
    expect(effectiveStatus({ ...base, status: 'suspended' })).toBe('suspended');
    expect(effectiveStatus({ ...base, expire_at: Date.now() - 1 })).toBe('expired');
    expect(effectiveStatus({ ...base, quota_bytes: 100, used_up: 60, used_down: 40 })).toBe('limited');
    expect(effectiveStatus({ ...base, start_on_first_use: 1 })).toBe('on_hold');
  });
  it('period starts are in Tehran time', () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    expect(new Date(periodStart('daily', now)! + 210 * 60000).toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(new Date(periodStart('monthly', now)! + 210 * 60000).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(new Date(periodStart('weekly', now)! + 210 * 60000).getUTCDay()).toBe(6);
    expect(periodStart('none', now)).toBeNull();
  });
});

describe('security primitives', () => {
  it('TOTP matches RFC 6238 test vector and verifies', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(totp(secret, 59_000)).toBe('287082');
    const s = newTotpSecret();
    expect(base32Decode(s)).toHaveLength(20);
    expect(verifyTotp(s, totp(s))).toBe(true);
    expect(verifyTotp(s, totp(s, 90_000), 90_000)).toBe(true);
    expect(verifyTotp(s, totp(s, 90_000), 900_000)).toBe(false);
  });
  it('argon2id hashes verify and reject wrong passwords', async () => {
    const h = await hashPassword('Correct-Horse-1');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword('Correct-Horse-1', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });
  it('RBAC roles', () => {
    expect(can('owner', 'admins.manage')).toBe(true);
    expect(can('admin', 'admins.manage')).toBe(false);
    expect(can('operator', 'users.write')).toBe(true);
    expect(can('operator', 'settings.write')).toBe(false);
    expect(can('viewer', 'users.write')).toBe(false);
  });
  it('redacts secrets from logs', () => {
    const t = redact('token=abc123456 bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0 uuid 9f1c2b4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b /sub/abcdefghijklmnopqrstuv');
    expect(t).not.toContain('abc123456');
    expect(t).not.toContain('AAHdqTcv');
    expect(t).not.toContain('9f1c2b4e-1d2c');
    expect(t).not.toContain('abcdefghijklmnop');
  });
});

describe('QR codes decode back to the config', () => {
  it('a generated vless link survives QR encode → decode', () => {
    const link = shareLink(paramsFor(user, ib('vless', 'ws'), tlsEp, 'ali qr'));
    const qr = QRCode.create(link, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    const scale = 4, margin = 4, size = (n + margin * 2) * scale;
    const px = new Uint8ClampedArray(size * size * 4).fill(255);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (!qr.modules.get(x, y)) continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const i = (((y + margin) * scale + dy) * size + (x + margin) * scale + dx) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
    }
    expect(jsQR(px, size, size)?.data).toBe(link);
  });
});

// ------------------------------------------------------------------ v1.1.0 transports
import { clientVariants, newRealityKeys, fragmentable, rawPiped } from '../../src/adapters/xray/config.js';
import { singboxOutbound, singboxSupports } from '../../src/adapters/singbox/format.js';
import { clashSupports } from '../../src/modules/subscriptions/formats.js';
import { clientHelloSni } from '../../src/services/gateway.js';
import { entryFromParams } from '../../src/adapters/xray/config.js';
import tls from 'node:tls';
import net from 'node:net';

const keys = newRealityKeys();
const rib = (transport: 'raw' | 'xhttp', sni: string): InboundRow => ({ id: 9, tag: `vless-${transport}-reality`, protocol: 'vless', transport, path: '/x/xhr', enabled: true, settings: { security: 'reality', sni, target: `${sni}:443`, realityPublicKey: keys.publicKey, realityShortId: keys.shortId } });

describe('v1.1.0 transports: gRPC, XHTTP, REALITY, WS 0-RTT', () => {
  it('REALITY keys are 32-byte x25519 in base64url (Xray format) and the public key derives from the private one', () => {
    expect(Buffer.from(keys.privateKey, 'base64url')).toHaveLength(32);
    expect(Buffer.from(keys.publicKey, 'base64url')).toHaveLength(32);
    const priv = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: keys.privateKey, x: keys.publicKey }, format: 'jwk' });
    expect(crypto.createPublicKey(priv).export({ format: 'jwk' }).x).toBe(keys.publicKey);
    expect(keys.shortId).toMatch(/^[0-9a-f]{8}$/);
  });

  it('variants: gRPC gun+multi for VLESS, gun for VMess/Trojan; XHTTP modes; WS + WS-0RTT; SS WS only', () => {
    expect(clientVariants(ib('vless', 'grpc')).map((v) => v.label)).toEqual(['gRPC', 'gRPC-multi']);
    expect(clientVariants(ib('trojan', 'grpc')).map((v) => v.mode)).toEqual(['gun']);
    expect(clientVariants(ib('vless', 'xhttp')).map((v) => v.mode)).toEqual(['packet-up', 'stream-up']);
    expect(clientVariants(rib('xhttp', 'a.example')).map((v) => v.mode)).toEqual(['stream-one', 'stream-up', 'packet-up']);
    expect(clientVariants(rib('raw', 'a.example')).map((v) => v.label)).toEqual(['REALITY-Vision']);
    expect(clientVariants(ib('vmess', 'ws')).map((v) => v.label)).toEqual(['WS', 'WS-0RTT']);
    expect(clientVariants(ib('shadowsocks', 'ws'))).toHaveLength(1);
  });

  for (const v of clientVariants(ib('vless', 'grpc')).concat(clientVariants(ib('vless', 'xhttp')))) {
    it(`vless ${v.label} round-trips through the share link`, () => {
      const t = v.label.startsWith('gRPC') ? 'grpc' : 'xhttp';
      const p = paramsFor(user, ib('vless', t), ep, 'r', v);
      const link = shareLink(p);
      const back = parseShareLink(link);
      expect(back.transport).toBe(t);
      expect(back.mode).toBe(v.mode);
      expect(back.path).toBe('/x/vless');
      if (t === 'grpc') expect(link).toContain('serviceName=x%2Fvless'.replace('%2F', '%2F'));
    });
  }

  it('vmess gRPC uses net=grpc, type=gun|multi and the service name as path', () => {
    const p = paramsFor(user, ib('vmess', 'grpc'), ep, 'r', { mode: 'gun', label: 'gRPC' });
    const o = JSON.parse(Buffer.from(shareLink(p).slice(8), 'base64').toString());
    expect([o.net, o.type, o.path]).toEqual(['grpc', 'gun', 'x/vmess']);
    expect(parseShareLink(shareLink(p)).path).toBe('/x/vmess');
  });

  it('REALITY-Vision link carries pbk/sid/sni/flow, no TLS, and an HTTPS front does not leak in', () => {
    const p = paramsFor(user, rib('raw', 'www.microsoft.com'), tlsEp, 'r');
    const link = shareLink(p);
    for (const s of ['security=reality', `pbk=${keys.publicKey}`, `sid=${keys.shortId}`, 'sni=www.microsoft.com', 'flow=xtls-rprx-vision', 'type=tcp']) expect(link).toContain(s);
    const back = parseShareLink(link);
    expect(back.security).toBe('reality');
    expect(back.tls).toBe(false);
    expect(back.flow).toBe('xtls-rprx-vision');
    const ob = outboundOf(back);
    expect(ob.streamSettings.realitySettings).toMatchObject({ serverName: 'www.microsoft.com', password: keys.publicKey, shortId: keys.shortId });
    expect(fragmentable(back)).toBe(true);
    const fc: any = xrayClientConfig([back], { fragment: { packets: 'tlshello', length: '100-200', interval: '10-20' } });
    expect(fc.outbounds[0].streamSettings.security).toBe('reality');
    expect(fc.outbounds[0].streamSettings.finalmask).toEqual({ tcp: [{ type: 'fragment', settings: { packets: 'tlshello', lengths: ['100-200'], delays: ['10-20'] } }] });
    expect(fc.outbounds.some((o: any) => o.tag === 'fragment')).toBe(false);
  });

  it('REALITY-XHTTP uses the raw inbound path (no BASE_PATH) and is not fragmentable', () => {
    const p = paramsFor(user, rib('xhttp', 'www.apple.com'), { ...ep, pathPrefix: '/panel' }, 'r', { mode: 'stream-one', label: 'x' });
    expect(p.path).toBe('/x/xhr');
    expect(fragmentable(p)).toBe(false);
  });

  it('WS 0-RTT adds ?ed=2048 and sing-box gets max_early_data', () => {
    const p = paramsFor(user, ib('vless', 'ws'), ep, 'r', { mode: 'ed', label: 'WS-0RTT' });
    expect(p.path).toBe('/x/vless?ed=2048');
    const sb = singboxOutbound(entryFromParams(p, 't', ep), 't') as any;
    expect(sb.transport).toMatchObject({ type: 'ws', path: '/x/vless', max_early_data: 2048, early_data_header_name: 'Sec-WebSocket-Protocol' });
  });

  it('sing-box / Clash skip XHTTP and gRPC-multi (no such form there), keep REALITY and gRPC gun', () => {
    const e = (i: InboundRow, v?: any) => entryFromParams(paramsFor(user, i, ep, 'r', v), i.tag, ep);
    expect(singboxSupports(e(ib('vless', 'xhttp')))).toBe(false);
    expect(clashSupports(e(ib('vless', 'grpc'), { mode: 'multi', label: 'gRPC-multi' }))).toBe(false);
    const sbr = singboxOutbound(e(rib('raw', 'a.example')), 't') as any;
    expect(sbr.tls.reality).toEqual({ enabled: true, public_key: keys.publicKey, short_id: keys.shortId });
    expect(sbr.flow).toBe('xtls-rprx-vision');
    expect((singboxOutbound(e(ib('trojan', 'grpc')), 't') as any).transport).toEqual({ type: 'grpc', service_name: 'x/trojan' });
    expect(clashProfile([e(rib('raw', 'a.example')), e(ib('vmess', 'grpc'))])).toMatch(/reality-opts:[\s\S]*grpc-service-name: "x\/vmess"/);
  });

  it('server config: REALITY/XHTTP inbounds accept PROXY protocol, cleartext XHTTP path includes BASE_PATH, REALITY needs keys', () => {
    const inbounds = [{ ...ib('vless', 'xhttp'), internalPort: 1 }, { ...rib('raw', 'a.example'), internalPort: 2 }, { ...ib('vless', 'grpc'), internalPort: 3 }];
    const probe = { uuid: crypto.randomUUID(), password: 'x' };
    const cfg: any = buildServerConfig({ inbounds, users: [user], apiPort: 9, probe, reality: keys, basePath: '/panel' });
    const xh = cfg.inbounds.find((i: any) => i.port === 1);
    expect(xh.streamSettings).toMatchObject({ network: 'xhttp', xhttpSettings: { path: '/panel/x/vless' }, sockopt: { acceptProxyProtocol: true } });
    const re = cfg.inbounds.find((i: any) => i.port === 2);
    expect(re.streamSettings.realitySettings).toMatchObject({ target: 'a.example:443', serverNames: ['a.example'], privateKey: keys.privateKey });
    expect(re.settings.clients.every((c: any) => c.flow === 'xtls-rprx-vision')).toBe(true);
    expect(cfg.inbounds.find((i: any) => i.port === 3).streamSettings.grpcSettings.serviceName).toBe('x/vless');
    const noKeys: any = buildServerConfig({ inbounds, users: [user], apiPort: 9, probe, reality: null });
    expect(noKeys.inbounds.some((i: any) => i.port === 2)).toBe(false);
    expect(rawPiped(rib('raw', 'a')) && rawPiped(ib('vless', 'xhttp')) && !rawPiped(ib('vless', 'ws'))).toBe(true);
  });

  it('gateway reads the SNI from a real TLS ClientHello', async () => {
    const hello = await new Promise<Buffer>((resolve) => {
      const srv = net.createServer((s) => s.once('data', (d) => { resolve(d); s.destroy(); srv.close(); }));
      srv.listen(0, '127.0.0.1', () => {
        const c = tls.connect({ host: '127.0.0.1', port: (srv.address() as net.AddressInfo).port, servername: 'www.Example.org', rejectUnauthorized: false });
        c.on('error', () => undefined);
      });
    });
    expect(clientHelloSni(hello)).toBe('www.example.org');
    expect(clientHelloSni(Buffer.from('GET / HTTP/1.1\r\n'))).toBeNull();
  });
});

function outboundOf(p: any) {
  return xrayClientConfig([p]).outbounds && (xrayClientConfig([p]) as any).outbounds[0];
}

describe('XHTTP variants per endpoint', () => {
  it('the HTTPS name (CDN) gets packet-up only; direct keeps every configured mode', () => {
    const ib = { protocol: 'vless', transport: 'xhttp', settings: { modes: ['packet-up', 'stream-up'] } } as any;
    expect(clientVariants(ib).map((v) => v.mode)).toEqual(['packet-up', 'stream-up']);
    expect(clientVariants(ib, true).map((v) => v.mode)).toEqual(['packet-up']);
    expect(clientVariants({ ...ib, settings: { modes: ['stream-up'] } }, true).map((v) => v.mode)).toEqual(['packet-up']);
  });
});

describe('HTTPS-edge links (edge in front of the panel)', () => {
  const base = { address: 'edge.example.com', port: 443, path: '/p/x', host: 'edge.example.com', tls: true, sni: 'edge.example.com', fingerprint: 'chrome', remark: 'r' } as const;
  it('TLS XHTTP links carry alpn=h2,http/1.1 (h2 preferred, http/1.1 fallback for edges that refuse h2); WS/HU keep http/1.1', () => {
    const x = shareLink({ ...base, protocol: 'vless', uuid: crypto.randomUUID(), transport: 'xhttp', mode: 'packet-up' } as any);
    expect(new URL(x).searchParams.get('alpn')).toBe('h2,http/1.1');
    const back = parseShareLink(x);
    expect(back.alpn).toBe('h2,http/1.1');
    expect((outboundOf(back) as any).streamSettings.tlsSettings.alpn).toEqual(['h2', 'http/1.1']);
    const ws = shareLink({ ...base, protocol: 'vless', uuid: crypto.randomUUID(), transport: 'ws' } as any);
    expect(new URL(ws).searchParams.get('alpn')).toBe('http/1.1');
    expect((outboundOf(parseShareLink(ws)) as any).streamSettings.tlsSettings.alpn).toEqual(['http/1.1']);
    const v = shareLink({ ...base, protocol: 'vmess', uuid: crypto.randomUUID(), transport: 'ws' } as any);
    expect(JSON.parse(Buffer.from(v.slice(8), 'base64').toString()).alpn).toBe('http/1.1');
    const plain = shareLink({ ...base, protocol: 'vless', uuid: crypto.randomUUID(), transport: 'xhttp', tls: false, port: 8080 } as any);
    expect(new URL(plain).searchParams.get('alpn')).toBeNull();
  });
  it('sing-box VMess over TLS uses an explicit AEAD cipher (auto fails against Xray over TLS)', () => {
    const params = { ...base, protocol: 'vmess', uuid: crypto.randomUUID(), transport: 'ws' };
    const prof = singboxProfile([{ protocol: 'vmess', transport: 'ws', inboundTag: 'vmess-ws', remark: 'r', link: '', endpoint: {} as any, params }]) as any;
    const ob = prof.outbounds.find((o: any) => o.type === 'vmess');
    expect(ob.security).toBe('aes-128-gcm');
    expect(ob.tls.alpn).toEqual(['http/1.1']);
  });
});

describe('server country (runtime GeoIP, cached, honest unknown)', () => {
  const store = () => { const m = new Map<string, string>(); return { m, getState: (k: string) => m.get(k) ?? null, setState: (k: string, v: string) => void m.set(k, v) }; };
  it('looks up a public IP once, caches it, falls through failing providers', async () => {
    const st = store();
    let calls = 0;
    const g = new GeoService(st, [['down', async () => { calls++; throw new Error('timeout'); }], ['ok', async () => { calls++; return { code: 'NL', name: 'Netherlands' }; }]]);
    expect(g.peek('8.8.8.8').state).toBe('pending');
    const r = await g.lookup('8.8.8.8');
    expect(r).toMatchObject({ code: 'nl', name: 'Netherlands', state: 'ok', ip: '8.8.8.8' });
    expect(g.peek('8.8.8.8').code).toBe('nl');
    expect(calls).toBe(2);
    // persisted: a new instance answers from the store without asking again
    const g2 = new GeoService(st, [['never', async () => { throw new Error('should not be called'); }]]);
    expect(g2.peek('8.8.8.8').code).toBe('nl');
  });
  it('private / loopback addresses and garbage answers are "unknown", never guessed', async () => {
    const g = new GeoService(store(), [['bad', async () => ({ code: 'Netherlands', name: null })]]);
    expect((await g.lookup('127.0.0.1')).state).toBe('unknown');
    expect((await g.lookup('10.1.2.3')).code).toBeNull();
    expect((await g.lookup('1.1.1.1')).state).toBe('unknown');
    expect(g.peek('').state).toBe('unknown');
  });
  it('emoji flag from a country code', () => {
    expect(emojiFlag('nl')).toBe('🇳🇱');
    expect(emojiFlag(null)).toBe('');
    expect(emojiFlag('zzz')).toBe('');
  });
});
