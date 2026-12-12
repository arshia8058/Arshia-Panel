import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { clashProfile, clientSupports, render } from '../../src/modules/subscriptions/formats.js';
import { parseShareLink, shareLink } from '../../src/adapters/xray/config.js';

// Mihomo (Clash.Meta) has a native `type: sudoku`. These tests parse the generated profile with a real
// YAML parser and check that the Sudoku entry keeps its own protocol shape and that nothing else breaks.

const ssParams = (over: Record<string, unknown> = {}) =>
  ({ protocol: 'shadowsocks', method: 'aes-256-gcm', password: 'ss-pass', address: '203.0.113.9', port: 443, transport: 'ws', path: '/ss-path', host: 'panel.example.com', tls: true, sni: 'panel.example.com', security: 'none', remark: 'SS · one', ...over }) as any;

const sudokuPayload = (over: Record<string, unknown> = {}) => ({
  h: '203.0.113.9',
  p: 8388,
  k: 'a'.repeat(128),
  a: 'entropy',
  e: 'chacha20-poly1305',
  ...over
});

const sudokuLink = (over: Record<string, unknown> = {}) => `sudoku://${Buffer.from(JSON.stringify(sudokuPayload(over))).toString('base64url')}`;

const sudokuEntry = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) =>
  ({ protocol: 'sudoku', transport: 'raw', params: {}, link: sudokuLink(payload), remark: 'Sudoku · u1', ...over }) as any;

const ssEntry = (over: Record<string, unknown> = {}) => {
  const p = ssParams(over);
  return { protocol: 'shadowsocks', transport: 'ws', params: p, link: shareLink(p), remark: p.remark } as any;
};

const vlessEntry = () =>
  ({ protocol: 'vless', transport: 'ws', params: { protocol: 'vless', address: '203.0.113.9', port: 443, uuid: '11111111-2222-3333-4444-555555555555', transport: 'ws', path: '/vless', host: 'panel.example.com', tls: true, sni: 'panel.example.com', security: 'none', fingerprint: 'chrome', remark: 'VLESS · one' }, link: 'vless://x', remark: 'VLESS · one' }) as any;

describe('Sudoku in mihomo YAML', () => {
  it('is offered to Clash/Mihomo clients and still hidden from Xray-core apps', () => {
    expect(clientSupports('clash', sudokuEntry())).toBe(true);
    expect(clientSupports('v2rayng', sudokuEntry())).toBe(false);
    expect(clientSupports('singbox', sudokuEntry())).toBe(false);
  });

  it('produces a parseable profile with a native sudoku proxy', () => {
    const doc = YAML.parse(clashProfile([sudokuEntry()]));
    expect(doc.proxies).toHaveLength(1);
    const p = doc.proxies[0];
    expect(p).toMatchObject({
      name: 'Sudoku · u1',
      type: 'sudoku',
      server: '203.0.113.9',
      port: 8388,
      key: 'a'.repeat(128),
      'aead-method': 'chacha20-poly1305',
      'padding-min': 5,
      'padding-max': 15,
      'table-type': 'prefer_entropy',
      'enable-pure-downlink': true
    });
    expect(p.httpmask).toEqual({ disable: false, mode: 'legacy', tls: false, host: '', 'path-root': '', multiplex: 'off' });
    expect(p.udp).toBeUndefined();
  });

  it('maps the link fields one to one (ascii mode, httpmask, packed downlink)', () => {
    const e = sudokuEntry({}, { a: 'ascii', hd: true, hm: 'ws', ht: true, hh: 'cdn.example.com', hy: 'aabbcc', hx: 'on', x: true });
    const p = YAML.parse(clashProfile([e])).proxies[0];
    expect(p['table-type']).toBe('prefer_ascii');
    expect(p['enable-pure-downlink']).toBe(false);
    expect(p.httpmask).toEqual({ disable: true, mode: 'ws', tls: true, host: 'cdn.example.com', 'path-root': 'aabbcc', multiplex: 'on' });
  });

  it('keeps Shadowsocks and VLESS entries untouched next to Sudoku', () => {
    const doc = YAML.parse(clashProfile([ssEntry(), sudokuEntry(), vlessEntry()]));
    expect(doc.proxies.map((x: any) => x.type)).toEqual(['ss', 'sudoku', 'vless']);
    const ss = doc.proxies[0];
    expect(ss).toMatchObject({ type: 'ss', cipher: 'aes-256-gcm', plugin: 'v2ray-plugin' });
    expect(ss['plugin-opts']).toMatchObject({ mode: 'websocket', path: '/ss-path', tls: true });
    const vl = doc.proxies[2];
    expect(vl).toMatchObject({ type: 'vless', network: 'ws', tls: true });
  });

  it('references every proxy in both groups', () => {
    const doc = YAML.parse(clashProfile([sudokuEntry(), ssEntry()]));
    const names = doc.proxies.map((p: any) => p.name);
    const select = doc['proxy-groups'].find((g: any) => g.name === 'Proxy');
    const fastest = doc['proxy-groups'].find((g: any) => g.name === 'Fastest');
    for (const n of names) {
      expect(select.proxies).toContain(n);
      expect(fastest.proxies).toContain(n);
    }
  });

  it('drops a Sudoku entry whose link cannot be parsed instead of emitting a broken proxy', () => {
    const broken = { ...sudokuEntry(), link: 'sudoku://not-json' } as any;
    const doc = YAML.parse(clashProfile([broken, ssEntry()]));
    expect(doc.proxies).toHaveLength(1);
    expect(doc.proxies[0].type).toBe('ss');
  });

  it('rejects a Sudoku payload without a client key', () => {
    const noKey = sudokuEntry({}, { k: undefined });
    expect(clientSupports('clash', noKey)).toBe(false);
    expect(YAML.parse(clashProfile([noKey])).proxies).toHaveLength(0);
  });

  it('keeps only the entries it is given (no cross-user leakage)', () => {
    const doc = YAML.parse(clashProfile([sudokuEntry({}, { k: 'b'.repeat(128) })]));
    expect(doc.proxies).toHaveLength(1);
    expect(doc.proxies[0].key).toBe('b'.repeat(128));
  });

  it('is still absent from the Xray and sing-box exports', () => {
    const e = sudokuEntry();
    const xray = JSON.parse(render('xray', [e], { fragment: { packets: '', length: '', interval: '' } }).body);
    expect(xray).toEqual([]);
    const singbox = JSON.parse(render('singbox', [e], { fragment: { packets: '', length: '', interval: '' } }).body);
    expect(singbox.outbounds.filter((o: any) => o.type === 'sudoku')).toHaveLength(0);
  });
});

describe('Clash regression', () => {
  it('keeps the SS link parseable after the SIP002 change', () => {
    const back = parseShareLink(shareLink(ssParams()));
    expect(back.address).toBe('203.0.113.9');
    expect(back.port).toBe(443);
  });

  it('emits a valid empty profile when nothing is representable', () => {
    const doc = YAML.parse(clashProfile([]));
    expect(doc.proxies).toEqual([]);
    expect(doc['proxy-groups']).toHaveLength(2);
    expect(doc['proxy-groups'][0].proxies).toEqual(['Fastest']);
    expect(doc['proxy-groups'][1].proxies).toEqual(['DIRECT']);
  });
});
