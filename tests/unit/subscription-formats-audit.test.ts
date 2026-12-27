import { describe, expect, it } from 'vitest';
import { buildServerConfig, entryFromParams, outboundFromParams, parseShareLink, shareLink, xrayClientConfig, type XrayParams } from '../../src/adapters/xray/config.js';
import { singboxOutbound } from '../../src/adapters/singbox/format.js';
import { clashProfile, clashSupports, clientSupports, detectClient, explicitFormat, tailorFor } from '../../src/modules/subscriptions/formats.js';
import type { ConfigEntry, Endpoint } from '../../src/adapters/types.js';

// Regression tests for the 2026-12-27 audit, subscription-format / client-compat area.
// Loopback only: these build strings/objects, no core is run and nothing is dialled.

const ep: Endpoint = { serverId: null, name: 'x', address: '203.0.113.10', port: 443, tls: true, sni: 'edge.example', hostHeader: 'edge.example', fingerprint: 'chrome', pathPrefix: '' };
const base: XrayParams = { protocol: 'vless', transport: 'ws', address: '203.0.113.10', port: 443, uuid: '11111111-2222-4333-8444-555555555555', path: '/p/ws', host: 'edge.example', tls: true, sni: 'edge.example', fingerprint: 'chrome', remark: 'r' };
const entry = (p: XrayParams): ConfigEntry => entryFromParams(p, 't', ep);
const vmessObj = (p: XrayParams) => JSON.parse(Buffer.from(shareLink(p).slice('vmess://'.length), 'base64').toString('utf8'));

describe('Clash REALITY + server minClientVer', () => {
  it('Clash REALITY carries support-x25519mlkem768: true', () => {
    const p: XrayParams = { ...base, transport: 'raw', tls: false, security: 'reality', sni: 'www.microsoft.com', pbk: 'pubkey', sid: 'abcd', flow: 'xtls-rprx-vision', remark: 'reality' };
    const yaml = clashProfile([entry(p)]);
    expect(yaml).toContain('reality-opts:');
    expect(yaml).toContain('public-key: "pubkey"');
    expect(yaml).toContain('support-x25519mlkem768: true');
  });

  it('server REALITY settings pin minClientVer 0.0.0 (empty would default to a floor that refuses Mihomo/sing-box)', () => {
    const cfg: any = buildServerConfig({
      inbounds: [{ id: 1, tag: 'vless-reality', protocol: 'vless', transport: 'raw', path: '/p/r', enabled: true, internalPort: 20001, settings: { security: 'reality', sni: 'www.microsoft.com', target: 'www.microsoft.com:443' } }],
      users: [],
      apiPort: 20999,
      probe: { uuid: '00000000-0000-4000-8000-000000000000', password: 'probe' },
      reality: { privateKey: 'priv', publicKey: 'pub', shortId: 'abcd' }
    });
    const ib = cfg.inbounds.find((i: any) => i.tag === 'vless-reality');
    expect(ib.streamSettings.realitySettings.minClientVer).toBe('0.0.0');
  });
});

describe('Clash drops dead Trojan forms; SS-WS mux/udp', () => {
  const trojan = (over: Partial<XrayParams>): XrayParams => ({ ...base, protocol: 'trojan', uuid: undefined, password: 'pw', ...over });
  it('Trojan without TLS is not offered to Clash (Mihomo always dials TLS)', () => {
    expect(clashSupports(entry(trojan({ tls: false, sni: '' })))).toBe(false);
    expect(clashProfile([entry(trojan({ tls: false, sni: '', remark: 'trojan-plain' }))])).not.toContain('trojan-plain');
    expect(clashSupports(entry(trojan({ tls: true })))).toBe(true);
  });
  it('Trojan HTTPUpgrade is not offered to Clash even with TLS; VLESS HTTPUpgrade still is', () => {
    expect(clashSupports(entry(trojan({ transport: 'httpupgrade' })))).toBe(false);
    expect(clashSupports(entry({ ...base, transport: 'httpupgrade' }))).toBe(true);
  });
  it('SS-WS in Clash: udp false and plugin mux false; other proxies keep udp true', () => {
    const ss: XrayParams = { ...base, protocol: 'shadowsocks', uuid: undefined, password: 'pw', method: 'aes-256-gcm', remark: 'ss' };
    const yaml = clashProfile([entry(ss), entry({ ...base, remark: 'vless' })]);
    const ssBlock = yaml.split('- name:').find((b) => b.includes('"ss"'))!;
    expect(ssBlock).toContain('udp: false');
    expect(ssBlock).toContain('mux: false');
    const vlessBlock = yaml.split('- name:').find((b) => b.includes('"vless"'))!;
    expect(vlessBlock).toContain('udp: true');
  });
});

describe('SS-WS mux=0 in share link and sing-box', () => {
  const ss: XrayParams = { ...base, protocol: 'shadowsocks', uuid: undefined, password: 'pw', method: 'aes-256-gcm' };
  it('share link plugin opts carry mux=0 and still round-trip', () => {
    const link = shareLink(ss);
    const plugin = new URL(link).searchParams.get('plugin')!;
    expect(plugin.split(';')).toContain('mux=0');
    const back = parseShareLink(link);
    expect([back.protocol, back.method, back.path, back.tls]).toEqual(['shadowsocks', 'aes-256-gcm', '/p/ws', true]);
  });
  it('sing-box plugin_opts carry mux=0', () => {
    const ob = singboxOutbound(entry(ss), 'ss') as any;
    expect(ob.plugin).toBe('v2ray-plugin');
    expect(ob.plugin_opts.split(';')).toContain('mux=0');
  });
});

describe('XHTTP edge ALPN', () => {
  it('VLESS XHTTP TLS link offers h2,http/1.1 (not h2-only) and the outbound splits it', () => {
    const p: XrayParams = { ...base, transport: 'xhttp', mode: 'packet-up' };
    expect(new URL(shareLink(p)).searchParams.get('alpn')).toBe('h2,http/1.1');
    const back = parseShareLink(shareLink(p));
    expect(back.alpn).toBe('h2,http/1.1');
    expect((outboundFromParams(back) as any).streamSettings.tlsSettings.alpn).toEqual(['h2', 'http/1.1']);
    // no explicit alpn on the params (JSON subscription straight from paramsFor) gets the same list
    expect((outboundFromParams(p) as any).streamSettings.tlsSettings.alpn).toEqual(['h2', 'http/1.1']);
  });
  it('VMess XHTTP TLS carries the same ALPN list; WS stays http/1.1', () => {
    expect(vmessObj({ ...base, protocol: 'vmess', transport: 'xhttp', mode: 'packet-up' }).alpn).toBe('h2,http/1.1');
    expect(new URL(shareLink(base)).searchParams.get('alpn')).toBe('http/1.1');
  });
});

describe('VMess XHTTP mode field', () => {
  it('mode rides in the standard `type` field; no nonstandard `mode` field is emitted', () => {
    const o = vmessObj({ ...base, protocol: 'vmess', transport: 'xhttp', mode: 'packet-up' });
    expect(o.net).toBe('xhttp');
    expect(o.type).toBe('packet-up');
    expect(o).not.toHaveProperty('mode');
    expect(parseShareLink(shareLink({ ...base, protocol: 'vmess', transport: 'xhttp', mode: 'packet-up' })).mode).toBe('packet-up');
  });
  it('parser still accepts legacy links (mode field, or header type) without inventing a mode', () => {
    const legacy = (obj: Record<string, string>) => 'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'r', add: '203.0.113.10', port: '443', id: base.uuid, aid: '0', net: 'xhttp', path: '/p/xh', tls: 'tls', ...obj })).toString('base64');
    expect(parseShareLink(legacy({ type: 'none', mode: 'packet-up' })).mode).toBe('packet-up');
    expect(parseShareLink(legacy({ type: 'stream-up' })).mode).toBe('stream-up');
    expect(parseShareLink(legacy({ type: 'none' })).mode).toBe('auto');
  });
});

describe('v2RayTun / V2Box tailoring + explicit ?format=', () => {
  it('recognises both User-Agents (and does not swallow v2rayN/v2rayNG)', () => {
    expect(detectClient('v2RayTun/1.5.0')).toBe('v2raytun');
    expect(detectClient('V2Box/2.0 CFNetwork/1410 Darwin/22.6.0')).toBe('v2box');
    expect(detectClient('v2rayN/7.10.0')).toBe('v2rayn');
    expect(detectClient('v2rayNG/1.10.5')).toBe('v2rayng');
  });
  it('both are Xray-core clients: XHTTP/REALITY kept, SS-WS and MTProto dropped', () => {
    const xh = entry({ ...base, transport: 'xhttp', mode: 'packet-up' });
    const ss = entry({ ...base, protocol: 'shadowsocks', uuid: undefined, password: 'pw', method: 'aes-256-gcm' });
    for (const c of ['v2raytun', 'v2box'] as const) {
      expect(clientSupports(c, xh)).toBe(true);
      expect(clientSupports(c, ss)).toBe(false);
      expect(tailorFor(c, [xh, ss])).toEqual([xh]);
    }
  });
  it('explicitFormat recognises named formats and aliases, rejects absent/unknown', () => {
    expect(explicitFormat('base64')).toBe('base64');
    expect(explicitFormat('CLASH')).toBe('clash');
    expect(explicitFormat('sing-box')).toBe('singbox');
    expect(explicitFormat('links')).toBe('plain');
    expect(explicitFormat(undefined)).toBeNull();
    expect(explicitFormat('')).toBeNull();
    expect(explicitFormat('bogus')).toBeNull();
  });
});

describe('Xray JSON subscription: current flat outbound format', () => {
  const cases: Array<[XrayParams, Record<string, unknown>]> = [
    [{ ...base, flow: 'xtls-rprx-vision' }, { address: base.address, port: 443, id: base.uuid, encryption: 'none', flow: 'xtls-rprx-vision' }],
    [{ ...base, protocol: 'vmess' }, { address: base.address, port: 443, id: base.uuid, alterId: 0, security: 'auto' }],
    [{ ...base, protocol: 'trojan', uuid: undefined, password: 'pw' }, { address: base.address, port: 443, password: 'pw' }],
    [{ ...base, protocol: 'shadowsocks', uuid: undefined, password: 'pw', method: 'aes-256-gcm' }, { address: base.address, port: 443, method: 'aes-256-gcm', password: 'pw' }]
  ];
  for (const [p, settings] of cases) {
    it(`${p.protocol} settings are flat (no vnext/servers)`, () => {
      const ob = outboundFromParams(p) as any;
      expect(ob.settings).toEqual(settings);
      expect(ob.settings).not.toHaveProperty('vnext');
      expect(ob.settings).not.toHaveProperty('servers');
    });
  }
  it('a whole client config contains no legacy vnext/servers anywhere', () => {
    const json = JSON.stringify(xrayClientConfig(cases.map(([p]) => p)));
    expect(json).not.toContain('"vnext"');
    expect(json).not.toContain('"servers":[{');
  });
  it('REALITY outbound uses the current `password` field (not legacy publicKey) and round-trips via the link', () => {
    const p: XrayParams = { ...base, transport: 'raw', tls: false, security: 'reality', sni: 'www.microsoft.com', pbk: 'pubkey', sid: 'abcd', flow: 'xtls-rprx-vision' };
    const back = parseShareLink(shareLink(p));
    expect(back.pbk).toBe('pubkey');
    const ob = outboundFromParams(back) as any;
    expect(ob.streamSettings.realitySettings).toMatchObject({ serverName: 'www.microsoft.com', password: 'pubkey', shortId: 'abcd' });
    expect(ob.streamSettings.realitySettings).not.toHaveProperty('publicKey');
  });
});
