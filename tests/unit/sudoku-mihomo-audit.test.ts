import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { clashProfile, clientSupports, parseSudokuLink } from '../../src/modules/subscriptions/formats.js';

// End-to-end (code level) audit of the Sudoku -> Mihomo path: the payload the core puts in a
// sudoku:// link must survive into YAML field for field, and it must never be turned into another
// protocol. No core, proxy or network is started here.

/** Exactly the fields BuildShortLinkFromConfig writes for a panel-managed server (mode auto, pure downlink). */
const panelPayload = (over: Record<string, unknown> = {}) => ({
  h: '203.0.113.9',
  p: 8388,
  k: 'f'.repeat(128), // client private key (split key from -keygen -more)
  a: 'entropy', // panel writes ascii: prefer_entropy
  e: 'chacha20-poly1305',
  x: false, // PackedDownlink = !EnablePureDownlink; the panel enables pure downlink
  hd: false,
  hm: 'auto',
  ht: false,
  hh: '',
  hy: '',
  ...over
});

const linkOf = (payload: Record<string, unknown>) => `sudoku://${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
const entryOf = (payload: Record<string, unknown>) => ({ protocol: 'sudoku', transport: 'raw', params: {}, link: linkOf(payload), remark: 'Sudoku · u1' }) as any;

const proxyOf = (payload: Record<string, unknown>) => YAML.parse(clashProfile([entryOf(payload)])).proxies[0];

describe('Sudoku link -> Mihomo audit', () => {
  it('carries the same server, port and client key the core link has', () => {
    const payload = panelPayload();
    const p = proxyOf(payload);
    expect(p.type).toBe('sudoku');
    expect(p.server).toBe(payload.h);
    expect(p.port).toBe(payload.p);
    expect(p.key).toBe(payload.k);
  });

  it('keeps AEAD, table mode, httpmask and downlink mode identical to the link', () => {
    const p = proxyOf(panelPayload());
    expect(p['aead-method']).toBe('chacha20-poly1305');
    expect(p['table-type']).toBe('prefer_entropy');
    expect(p.httpmask).toEqual({ disable: false, mode: 'auto', tls: false, host: '', 'path-root': '', multiplex: 'off' });
    expect(p['enable-pure-downlink']).toBe(true);
  });

  it('applies the panel-core padding (percent thresholds) unchanged', () => {
    const p = proxyOf(panelPayload());
    // the core clamps padding to 0..100 and treats it as a per-slot ratio; the panel writes 5/15
    expect(p['padding-min']).toBe(5);
    expect(p['padding-max']).toBe(15);
  });

  it('maps the ascii mode both ways', () => {
    expect(proxyOf(panelPayload({ a: 'ascii' }))['table-type']).toBe('prefer_ascii');
    expect(proxyOf(panelPayload({ a: 'entropy' }))['table-type']).toBe('prefer_entropy');
    expect(proxyOf(panelPayload({ a: 'up_ascii_down_entropy' }))['table-type']).toBe('up_ascii_down_entropy');
    expect(proxyOf(panelPayload({ a: undefined }))['table-type']).toBe('prefer_entropy'); // core default
  });

  it('never disguises Sudoku as another protocol', () => {
    const p = proxyOf(panelPayload());
    expect(p.type).toBe('sudoku');
    expect(['ss', 'shadowsocks', 'vless', 'vmess', 'trojan']).not.toContain(p.type);
    expect(p.cipher).toBeUndefined();
    expect(p.uuid).toBeUndefined();
    expect(p.plugin).toBeUndefined();
  });

  it('keeps the workspace tidy: only Sudoku fields are emitted', () => {
    const allowed = new Set([
      'name', 'type', 'server', 'port', 'key', 'aead-method', 'padding-min', 'padding-max',
      'table-type', 'custom-table', 'custom-tables', 'multiplex', 'httpmask', 'enable-pure-downlink'
    ]);
    for (const k of Object.keys(proxyOf(panelPayload()))) expect(allowed.has(k)).toBe(true);
  });

  it('refuses to build an entry from a payload the core could not have produced', () => {
    expect(parseSudokuLink('sudoku://')).toBeNull();
    expect(parseSudokuLink(linkOf({ h: '1.2.3.4', p: 1 }))).toBeNull(); // no key
    expect(parseSudokuLink(linkOf({ h: '1.2.3.4', k: 'f'.repeat(128) }))).toBeNull(); // no port
    expect(YAML.parse(clashProfile([entryOf({ h: '1.2.3.4', p: 1 })])).proxies).toHaveLength(0);
  });

  it('uses the link, not the user record, so two users never share a key', () => {
    const a = proxyOf(panelPayload({ k: 'a'.repeat(128) }));
    const b = proxyOf(panelPayload({ k: 'b'.repeat(128) }));
    expect(a.key).not.toBe(b.key);
  });

  it('stays out of every client family that has no sudoku type', () => {
    for (const c of ['v2rayng', 'v2rayn', 'streisand', 'happ', 'singbox', 'hiddify', 'nekobox', 'shadowrocket'] as const) {
      expect(clientSupports(c, entryOf(panelPayload()))).toBe(false);
    }
    expect(clientSupports('clash', entryOf(panelPayload()))).toBe(true);
  });
});
