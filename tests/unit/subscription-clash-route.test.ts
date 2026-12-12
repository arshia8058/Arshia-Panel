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

function appWith(entries: ConfigEntry[], opts: { sourceMode?: string; external?: ConfigEntry[] | null } = {}) {
  const sourceMode = opts.sourceMode ?? 'main';
  const externalEntries = opts.external === undefined ? [] : opts.external;
  const app = Fastify();
  const ctx: any = {
    config: { basePath: '' },
    publicUrl: { value: null },
    subLimiter: { tryHit: () => true },
    logs: { event: () => {} },
    db: { prepare: () => ({ run: () => {} }) },
    external: {
      entriesFor: () => {
        if (externalEntries === null) throw new Error('panel unreachable');
        return externalEntries;
      }
    },
    core: {
      publicPort: 2096,
      httpsName: () => null,
      directName: () => 'panel.example',
      configsFor: async (_id: number, opts: { protocol?: string; limit?: number } = {}) =>
        opts.protocol ? entries.filter((e) => e.protocol === opts.protocol) : entries,
      sudokuLinkHost: () => '203.0.113.9',
      users: {
        byToken: (t: string) => (t === 'tok' ? { id: 1, username: 'u1', usedUp: 0, usedDown: 0, used: 0, quotaBytes: 0, expireAt: null, effectiveStatus: 'active', serviceSource: sourceMode } : undefined),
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

  it('merges the external panel into the same subscription and de-duplicates', async () => {
    const ext: ConfigEntry = sudokuEntry(sudokuLink, 'Sudoku · us');
    const app = appWith([ss], { sourceMode: 'both', external: [ext, ss] });
    const res = await app.inject({ url: '/sub/tok?format=clash', headers: { 'user-agent': 'clash-verge/2.0' } });
    expect(res.statusCode).toBe(200);
    expect((res.body.match(/type: ss/g) ?? []).length).toBe(1); // the duplicate is dropped
    expect(res.body).toContain('Sudoku · us');
    await app.close();
  });

  it('serves only external configs for an external-only account', async () => {
    const app = appWith([ss], { sourceMode: 'external', external: [sudokuEntry(sudokuLink, 'Sudoku · us')] });
    const res = await app.inject({ url: '/sub/tok?format=clash', headers: { 'user-agent': 'clash-verge/2.0' } });
    expect(res.body).not.toContain('type: ss');
    expect(res.body).toContain('type: sudoku');
    await app.close();
  });

  it('keeps the local configs when the external panel throws', async () => {
    const app = appWith([ss], { sourceMode: 'both', external: null });
    const res = await app.inject({ url: '/sub/tok?format=clash' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('type: ss');
    await app.close();
  });

  it('marks an empty subscription instead of pretending it is normal', async () => {
    const app = appWith([], { sourceMode: 'external' });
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
