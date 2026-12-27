import { describe, expect, it } from 'vitest';
import { sudokuAdvertisedHost } from '../../src/services/core.js';
import { clientSupports, isXrayConfig, render, tailorFor } from '../../src/modules/subscriptions/formats.js';
import { parseShareLink, shareLink } from '../../src/adapters/xray/config.js';

// Sudoku advertises a raw TCP listener and Shadowsocks is WS + v2ray-plugin: both are checked here
// without starting any core, proxy or panel process.

describe('sudokuAdvertisedHost', () => {
  it('prefers the direct A record over the HTTPS edge name', () => {
    expect(sudokuAdvertisedHost({ directName: 'd.example.com', publicHost: '203.0.113.9', httpsName: 'panel.example.com' })).toBe('d.example.com');
  });

  it('falls back to the public IP, never to the HTTPS edge name or an unreachable host', () => {
    expect(sudokuAdvertisedHost({ publicHost: '203.0.113.9', httpsName: 'panel.example.com' })).toBe('203.0.113.9');
    // the edge does not forward the raw Sudoku port: no host means no link is issued
    expect(sudokuAdvertisedHost({ httpsName: 'panel.example.com' })).toBe('');
    expect(sudokuAdvertisedHost({ publicHost: '127.0.0.1' })).toBe('');
    expect(sudokuAdvertisedHost({ directName: 'localhost', publicHost: '192.168.1.5' })).toBe('');
  });

  it('returns an empty string when nothing is known', () => {
    expect(sudokuAdvertisedHost({})).toBe('');
    expect(sudokuAdvertisedHost({ directName: '  ', publicHost: ' ' })).toBe('');
  });
});

const ssParams = (over: Record<string, unknown> = {}) =>
  ({
    protocol: 'shadowsocks',
    method: 'aes-256-gcm',
    password: 'p@ss:w/rd!',
    address: '203.0.113.9',
    port: 443,
    transport: 'ws',
    path: '/ss-path',
    host: 'panel.example.com',
    tls: true,
    sni: 'panel.example.com',
    security: 'none',
    remark: 'SS · test',
    ...over
  }) as any;

const ssEntry = (over: Record<string, unknown> = {}) => ({ protocol: 'shadowsocks', transport: 'ws', params: ssParams(over) }) as any;

describe('Shadowsocks in subscriptions', () => {
  it('is still an Xray-family config (the Sudoku filter must not drop it)', () => {
    expect(isXrayConfig({ protocol: 'shadowsocks' })).toBe(true);
  });

  it('is left out of the apps that cannot run the SIP003 v2ray-plugin', () => {
    for (const client of ['v2rayng', 'v2rayn', 'streisand', 'happ'] as const) {
      expect(clientSupports(client, ssEntry())).toBe(false);
    }
  });

  it('is offered to the clients that can run the plugin', () => {
    for (const client of ['clash', 'singbox', 'hiddify', 'nekobox', 'shadowrocket'] as const) {
      expect(clientSupports(client, ssEntry())).toBe(true);
    }
    expect(clientSupports('unknown', ssEntry())).toBe(true);
  });

  it('survives tailoring for a capable client', () => {
    expect(tailorFor('hiddify' as any, [ssEntry()]).map((e) => e.protocol)).toEqual(['shadowsocks']);
  });

  it('builds SIP002: host, port, plugin and tag are visible outside the base64', () => {
    const link = shareLink(ssParams());
    expect(link.startsWith('ss://')).toBe(true);
    const u = new URL(link);
    expect(u.hostname).toBe('203.0.113.9');
    expect(u.port).toBe('443');
    expect(u.searchParams.get('plugin')).toContain('v2ray-plugin');
    expect(u.searchParams.get('plugin')).toContain('mode=websocket');
    expect(decodeURIComponent(u.hash.slice(1))).toBe('SS · test');
  });

  it('round-trips through the panel parser (clients see the same config)', () => {
    const p = ssParams();
    const back = parseShareLink(shareLink(p));
    expect(back.protocol).toBe('shadowsocks');
    expect(back.address).toBe(p.address);
    expect(back.port).toBe(p.port);
    expect(back.method).toBe(p.method);
    expect(back.password).toBe(p.password);
    expect(back.path).toBe(p.path);
    expect(back.host).toBe(p.host);
    expect(back.tls).toBe(true);
    expect(back.remark).toBe(p.remark);
  });

  it('keeps special characters in the password intact', () => {
    const p = ssParams({ password: 'a:b@c/d?e&f%g' });
    expect(parseShareLink(shareLink(p)).password).toBe('a:b@c/d?e&f%g');
  });

  it('emits one usable link per SS config', () => {
    const links = [ssParams({ remark: 'SS · one' }), ssParams({ remark: 'SS · two', path: '/other' })].map((p) => shareLink(p));
    expect(links).toHaveLength(2);
    const back = links.map((l) => parseShareLink(l));
    expect(back[0].path).toBe('/ss-path');
    expect(back[1].path).toBe('/other');
    expect(back[1].remark).toBe('SS · two');
  });

  it('appears, decodable, in the base64 subscription body', () => {
    const entry = { ...ssEntry(), link: shareLink(ssParams()) } as any;
    const { body } = render('base64', [entry], { fragment: { packets: '', length: '', interval: '' } });
    const decoded = Buffer.from(body, 'base64').toString('utf8').trim();
    expect(decoded.startsWith('ss://')).toBe(true);
    const back = parseShareLink(decoded);
    expect(back.address).toBe('203.0.113.9');
    expect(back.port).toBe(443);
    expect(back.remark).toBe('SS · test');
  });
});
