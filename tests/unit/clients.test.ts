import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { clientVariants, edgeCapable, entryFromParams, newRealityKeys, paramsFor, type InboundRow } from '../../src/adapters/xray/config.js';
import { newSecret } from '../../src/adapters/mtproto/obfs.js';
import type { ConfigEntry, Endpoint } from '../../src/adapters/types.js';
import { clashProfile, detectClient, detectFormat, render, tailorFor, type SubClient } from '../../src/modules/subscriptions/formats.js';
import { singboxProfile } from '../../src/adapters/singbox/format.js';

// Per-app subscription tailoring (v1.1.1): every recognised client gets only what it can import and run.
const user = { id: 3, username: 'ali', creds: { uuid: crypto.randomUUID(), password: 'pw-1', mtSecret: newSecret() }, allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'], canConnect: true };
const keys = newRealityKeys();
let id = 0;
const ib = (protocol: any, transport: any, settings: any = {}): InboundRow => ({ id: ++id, tag: `${protocol}-${transport}-${id}`, protocol, transport, path: `/p/${protocol}-${transport}-${id}`, enabled: true, settings });
const reality = (transport: 'raw' | 'xhttp', sni: string) => ib('vless', transport, { security: 'reality', sni, target: `${sni}:443`, realityPublicKey: keys.publicKey, realityShortId: keys.shortId });
/** The default inbound set (DEFAULT_INBOUNDS in services/core.ts). */
const INBOUNDS: InboundRow[] = [
  ib('vless', 'ws'), ib('vless', 'httpupgrade'), ib('vmess', 'ws'), ib('vmess', 'httpupgrade'), ib('trojan', 'ws'), ib('trojan', 'httpupgrade'), ib('shadowsocks', 'ws', { method: 'aes-256-gcm' }),
  ib('vless', 'grpc'), ib('vmess', 'grpc'), ib('trojan', 'grpc'), ib('vless', 'xhttp', { modes: ['packet-up', 'stream-up'] }), reality('raw', 'r1.example'), reality('xhttp', 'r2.example')
];
const direct: Endpoint = { serverId: 1, name: 'Direct', address: '203.0.113.7', port: 8080, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
const edge = (xhttp: boolean): Endpoint => ({ serverId: 2, name: 'HTTPS', address: 'panel.example.net', port: 443, tls: true, sni: 'panel.example.net', hostHeader: 'panel.example.net', fingerprint: 'chrome', pathPrefix: '', httpOnly: true, edgeXhttp: xhttp });

/** Mirrors XrayService.buildConfigs + the MTProto adapter for one user. */
function build(endpoints: Endpoint[]): ConfigEntry[] {
  const out: ConfigEntry[] = [];
  for (const ep of endpoints) {
    for (const i of INBOUNDS) {
      if (ep.httpOnly && !edgeCapable(i, ep.edgeXhttp)) continue;
      for (const v of clientVariants(i)) out.push(entryFromParams(paramsFor(user, i, ep, `ali · ${i.tag} · ${v.label}`, v), i.tag, ep));
    }
    if (!ep.tls) out.push({ protocol: 'mtproto', transport: 'tcp', inboundTag: 'mtproto', remark: 'tg', link: `tg://proxy?server=${ep.address}&port=${ep.port}&secret=dd${user.creds.mtSecret}`, endpoint: ep, params: { address: ep.address, port: ep.port } });
  }
  return out;
}

const UAS: Array<[string, SubClient, string]> = [
  ['v2rayNG/1.10.5', 'v2rayng', 'base64'],
  ['v2rayN/7.10.0', 'v2rayn', 'base64'],
  ['HiddifyNext/2.5.7 (android) like ClashMeta v2ray sing-box', 'hiddify', 'base64'],
  ['SFA/1.11.4 (sing-box 1.11.4)', 'singbox', 'singbox'],
  ['SFI/1.11 (iOS)', 'singbox', 'singbox'],
  ['SFM/1.11 (macOS)', 'singbox', 'singbox'],
  ['sing-box 1.12.0', 'singbox', 'singbox'],
  ['ClashMetaForAndroid/2.10.1.Meta', 'clash', 'clash'],
  ['FlClash/v0.8.80 clash-verge Platform/android', 'clash', 'clash'],
  ['clash.meta/1.19 mihomo', 'clash', 'clash'],
  ['mihomo/1.19.0', 'clash', 'clash'],
  ['Streisand/1.6.40', 'streisand', 'base64'],
  ['Shadowrocket/2070 CFNetwork/1410.0.3 Darwin/22.6.0', 'shadowrocket', 'base64'],
  ['NekoBox/Android 1.3.4 (Prefer ClashMeta Format)', 'nekobox', 'clash'],
  ['Happ/1.6.2', 'happ', 'base64'],
  ['v2RayTun/1.5.0', 'v2raytun', 'base64'],
  ['V2Box/2.0', 'v2box', 'base64'],
  ['curl/8.5.0', 'unknown', 'base64']
];

const isXh = (e: ConfigEntry) => e.params.transport === 'xhttp';
const isMulti = (e: ConfigEntry) => e.params.transport === 'grpc' && e.params.mode === 'multi';

describe('per-client subscription tailoring (User-Agent)', () => {
  for (const [ua, client, fmt] of UAS) {
    it(`${ua} → ${client}, format ${fmt}`, () => {
      expect(detectClient(ua)).toBe(client);
      expect(detectFormat(ua, '*/*')).toBe(fmt);
    });
  }
  it('browser UA keeps the HTML page', () => {
    expect(detectClient('Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36')).toBe('browser');
    expect(detectFormat('Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36', 'text/html,application/xhtml+xml')).toBe('html');
    expect(tailorFor('browser', build([direct]))).toHaveLength(build([direct]).length);
  });
  it('?format= still wins over the User-Agent', () => {
    expect(detectFormat('v2rayNG/1.9', '', 'clash')).toBe('clash');
    expect(detectFormat('FlClash/0.8', '', 'base64')).toBe('base64');
  });

  const all = build([edge(false), direct]);
  it('unknown client gets the full list (incl. MTProto)', () => {
    expect(tailorFor('unknown', all)).toEqual(all);
    expect(all.some((e) => e.protocol === 'mtproto')).toBe(true);
  });
  it('Xray-core apps (v2rayNG, v2rayN, Streisand, Happ): XHTTP, gRPC-multi, REALITY; no SS-plugin, no tg://', () => {
    for (const c of ['v2rayng', 'v2rayn', 'v2raytun', 'v2box', 'streisand', 'happ'] as const) {
      const t = tailorFor(c, all);
      expect(t.some(isXh) && t.some(isMulti) && t.some((e) => e.params.security === 'reality')).toBe(true);
      expect(t.some((e) => e.protocol === 'shadowsocks' || e.protocol === 'mtproto')).toBe(false);
    }
  });
  it('sing-box-core / Clash / Shadowrocket apps: no XHTTP, no gRPC-multi, no tg://; REALITY-Vision kept', () => {
    for (const c of ['hiddify', 'nekobox', 'singbox', 'clash', 'shadowrocket'] as const) {
      const t = tailorFor(c, all);
      expect(t.length).toBeGreaterThan(0);
      expect(t.some((e) => isXh(e) || isMulti(e) || e.protocol === 'mtproto')).toBe(false);
      expect(t.some((e) => e.params.security === 'reality' && e.params.transport === 'raw')).toBe(true);
    }
  });
  it('tailored lists match what the Clash / sing-box serializers can express (no drops at render time)', () => {
    const cl = tailorFor('clash', all);
    expect((clashProfile(cl).match(/^ {4}server: /gm) || []).length).toBe(cl.length);
    const sb = tailorFor('singbox', all);
    const outs = (singboxProfile(sb) as any).outbounds.filter((o: any) => !['selector', 'urltest', 'direct', 'block', 'dns'].includes(o.type));
    expect(outs).toHaveLength(sb.length);
    const fr = { packets: 'tlshello', length: '100-200', interval: '10-20' };
    expect(Buffer.from(render('base64', tailorFor('v2rayng', all), { fragment: fr }).body, 'base64').toString().split('\n')).toHaveLength(tailorFor('v2rayng', all).length);
  });

  it('per-client counts: edge (default, XHTTP off) / edge (XHTTP on) / direct only', () => {
    const counts: Record<string, number[]> = {};
    const sets = [build([edge(false)]), build([edge(true)]), build([direct])];
    for (const c of ['v2rayng', 'v2rayn', 'streisand', 'happ', 'hiddify', 'nekobox', 'singbox', 'clash', 'shadowrocket', 'unknown'] as const) counts[c] = sets.map((s) => tailorFor(c, s).length);
    // edge default: VLESS/VMess/Trojan WS + WS-0RTT + HU (9) and SS-WS (1); XHTTP only with the setting on
    expect(sets[0].every((e) => ['ws', 'httpupgrade'].includes(e.params.transport))).toBe(true);
    expect(sets[0]).toHaveLength(10);
    expect(sets[1].filter(isXh)).toHaveLength(2);
    expect(counts.v2rayng).toEqual([9, 11, 19]);
    expect(counts.hiddify).toEqual([10, 10, 14]);
    // Clash additionally drops Trojan-HTTPUpgrade (edge) and every no-TLS Trojan (direct): Mihomo Trojan is TLS-only
    expect(counts.clash).toEqual([9, 9, 10]);
    expect(counts.singbox).toEqual([10, 10, 14]);
    expect(counts.unknown).toEqual([10, 12, 21]);
    console.log('per-client counts [edge default, edge+XHTTP, direct]:', JSON.stringify(counts));
  });
});
