import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerSubscriptionRoutes } from '../../src/modules/subscriptions/routes.js';
import type { ConfigEntry } from '../../src/adapters/types.js';
import { entryFromParams, parseShareLink } from '../../src/adapters/xray/config.js';

// The subscription route is the only place a real user can obtain the Mihomo YAML, so it is exercised
// end to end here: Fastify inject, no socket, no core, no network.

const sudokuLink = `sudoku://${Buffer.from(
  JSON.stringify({ h: '203.0.113.9', p: 8388, k: 'c'.repeat(128), a: 'entropy', e: 'chacha20-poly1305', x: false, hd: false, hm: 'auto', ht: false })
).toString('base64url')}`;

const ep = (address: string, port: number, tls = false) => ({ serverId: null, name: 'x', address, port, tls, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' });
const sudokuEntry = (link: string, remark = 'Sudoku · u1'): ConfigEntry => ({ protocol: 'sudoku', transport: 'raw', variant: 'Sudoku', remark, link, params: {}, inboundTag: 'sudoku', endpoint: ep('203.0.113.9', 8388) });

const ssLink = 'ss://YWVzLTI1Ni1nY206cGFzcw@203.0.113.10:443?plugin=v2ray-plugin%3Btls%3Bhost%3Da.example%3Bpath%3D%2Fss#SS';
const vlessLink = 'vless://11111111-2222-3333-4444-555555555555@203.0.113.11:443?type=ws&security=tls&sni=a.example&path=%2Fws#VLESS';
const ss: ConfigEntry = { ...entryFromParams(parseShareLink(ssLink), 'ss', ep('203.0.113.10', 443)), endpoint: { serverId: null, name: 'x', address: '203.0.113.10', port: 443, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' } };
const vless: ConfigEntry = { ...entryFromParams(parseShareLink(vlessLink), 'vless', ep('203.0.113.11', 443, true)), endpoint: { serverId: null, name: 'y', address: '203.0.113.11', port: 443, tls: true, sni: 'a.example', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' } };
// A link the core could never have produced: no key. The exporter must drop it instead of emitting a broken proxy.
const broken: ConfigEntry = sudokuEntry('sudoku://', 'Sudoku · broken');

function appWith(entries: ConfigEntry[]) {
  const app = Fastify();
  const ctx: any = {
    config: { basePath: '' },
    publicUrl: { value: null },
    subLimiter: { tryHit: () => true },
    core: {
      publicPort: 2096,
      httpsName: () => null,
      directName: () => 'panel.example',
      configsFor: async (_id: number, opts: { protocol?: string; limit?: number } = {}) =>
        opts.protocol ? entries.filter((e) => e.protocol === opts.protocol) : entries,
      sudokuLinkHost: () => '203.0.113.9',
      users: {
        byToken: (t: string) => (t === 'tok' ? { id: 1, username: 'u1', usedUp: 0, usedDown: 0, used: 0, quotaBytes: 0, expireAt: null, effectiveStatus: 'active' } : undefined),
        noteSubAccess: () => {}
      }
    },
    settings: {
      network: { subUpdateHours: 6, supportUrl: '', fragmentPackets: 'tlshello', fragmentLength: '100-200', fragmentInterval: '10-20' },
      general: { instanceName: 'panel' }
    }
  };
  registerSubscriptionRoutes(app, ctx);
  return app;
}

describe('GET /sub/:token?format=clash', () => {
  it('returns YAML that carries Sudoku next to Shadowsocks and VLESS', async () => {
    const app = appWith([ss, vless, sudokuEntry(sudokuLink)]);
    const res = await app.inject({ url: '/sub/tok?format=clash', headers: { 'user-agent': 'clash-verge/2.0' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/yaml');
    expect(res.body).toContain('type: sudoku');
    expect(res.body).toContain('type: ss');
    expect(res.body).toContain('type: vless');
    expect(res.body).toContain('server: "203.0.113.9"');
    await app.close();
  });

  it('keeps Sudoku when the request comes from a plain browser', async () => {
    const app = appWith([sudokuEntry(sudokuLink)]);
    const res = await app.inject({ url: '/sub/tok?format=clash', headers: { 'user-agent': 'Mozilla/5.0 Chrome/141', accept: '*/*' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('type: sudoku');
    await app.close();
  });

  it('drops a broken Sudoku link but still serves the other protocols', async () => {
    const app = appWith([ss, broken]);
    const res = await app.inject({ url: '/sub/tok?format=clash' });
    expect(res.body).toContain('type: ss');
    expect(res.body).not.toContain('type: sudoku');
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('serves every format for a mixed subscription without losing a config', async () => {
    const trojan: ConfigEntry = { ...entryFromParams(parseShareLink('trojan://pass@203.0.113.12:443?security=tls&type=ws&path=%2Ft#T'), 'trojan', ep('203.0.113.12', 443, true)) };
    const vmess: ConfigEntry = { ...entryFromParams(parseShareLink('vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'V', add: '203.0.113.13', port: '443', id: '11111111-2222-3333-4444-555555555555', net: 'ws', tls: 'tls', path: '/v', host: 'a.example' })).toString('base64')), 'vmess', ep('203.0.113.13', 443, true)) };
    const all = [ss, vless, trojan, vmess, sudokuEntry(sudokuLink, 'Sudoku · us')];
    const app = appWith(all);
    for (const f of ['base64', 'plain', 'clash', 'singbox', 'xray']) {
      const res = await app.inject({ url: `/sub/tok?format=${f}`, headers: { 'user-agent': 'v2rayNG/1.9' } });
      expect(res.statusCode, f).toBe(200);
      expect(res.body.length, f).toBeGreaterThan(50);
    }
    // clash keeps the clash-capable protocols and drops what mihomo cannot read
    const clash = await app.inject({ url: '/sub/tok?format=clash', headers: { 'user-agent': 'clash-verge/2.0' } });
    for (const t of ['type: ss', 'type: vless', 'type: trojan', 'type: vmess', 'type: sudoku']) expect(clash.body, t).toContain(t);
    // a generic client gets every valid link, including Sudoku
    const b64 = await app.inject({ url: '/sub/tok?format=base64', headers: { 'user-agent': 'Mozilla/5.0' } });
    const decoded = Buffer.from(b64.body.trim(), 'base64').toString('utf8');
    expect(decoded).toContain('sudoku://');
    expect(decoded).toContain('vless://');
    // an explicit ?format= is honoured without UA tailoring: v2rayNG asking for base64 gets the full list
    const ng = await app.inject({ url: '/sub/tok?format=base64', headers: { 'user-agent': 'v2rayNG/1.9' } });
    expect(Buffer.from(ng.body.trim(), 'base64').toString('utf8')).toContain('sudoku://');
    expect(Buffer.from(ng.body.trim(), 'base64').toString('utf8')).toContain('vless://');
    // the format-less smart URL is still tailored: v2rayNG cannot import Sudoku, so it is removed there
    const smart = await app.inject({ url: '/sub/tok', headers: { 'user-agent': 'v2rayNG/1.9' } });
    expect(Buffer.from(smart.body.trim(), 'base64').toString('utf8')).not.toContain('sudoku://');
    expect(Buffer.from(smart.body.trim(), 'base64').toString('utf8')).toContain('vless://');
    // and v2RayTun / V2Box are recognised Xray clients on the smart URL (no Sudoku either)
    for (const ua of ['v2RayTun/1.5.0', 'V2Box/2.0']) {
      const r = await app.inject({ url: '/sub/tok', headers: { 'user-agent': ua } });
      expect(r.headers['x-subscription-client'], ua).toBe(ua.startsWith('v2Ray') ? 'v2raytun' : 'v2box');
      expect(Buffer.from(r.body.trim(), 'base64').toString('utf8'), ua).not.toContain('sudoku://');
    }
    await app.close();
  });

  it('marks an empty subscription instead of pretending it is normal', async () => {
    const app = appWith([]);
    const res = await app.inject({ url: '/sub/tok' });
    expect(res.headers['x-subscription-empty']).toBe('1');
    await app.close();
  });

  it('still answers 404 for an unknown token (no user enumeration)', async () => {
    const app = appWith([ss]);
    const res = await app.inject({ url: '/sub/nope?format=clash' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('filters by ?proto=sudoku when asked explicitly', async () => {
    const app = appWith([ss, sudokuEntry(sudokuLink)]);
    const res = await app.inject({ url: '/sub/tok?format=clash&proto=sudoku', headers: { 'user-agent': 'v2rayNG/1.9' } });
    expect(res.body).toContain('type: sudoku');
    expect(res.body).not.toContain('type: ss');
    await app.close();
  });
});
