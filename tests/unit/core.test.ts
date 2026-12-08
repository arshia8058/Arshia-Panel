import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { shareLink, parseShareLink, paramsFor, buildServerConfig, xrayClientConfig, parseEmail, type InboundRow } from '../../src/adapters/xray/config.js';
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
const tlsEp = { ...ep, address: 'abc.trycloudflare.com', port: 443, tls: true, sni: 'abc.trycloudflare.com', hostHeader: 'abc.trycloudflare.com' };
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
  it('client config uses the fragment dialer only for TLS', () => {
    const c: any = xrayClientConfig([paramsFor(user, ib('vless', 'ws'), tlsEp, 'r')], { fragment: { packets: 'tlshello', length: '100-200', interval: '10-20' } });
    expect(c.outbounds[0].streamSettings.sockopt.dialerProxy).toBe('fragment');
    expect(c.outbounds.find((o: any) => o.tag === 'fragment').settings.fragment.packets).toBe('tlshello');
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
  it('clash profile lists every proxy and a url-test group', () => {
    const y = clashProfile(entries);
    for (const e of entries) expect(y).toContain(JSON.stringify(e.remark));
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
