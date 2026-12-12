import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { sudokuYaml, sudokuYamlFromEntries, type SudokuNode } from '../../src/adapters/sudoku/yaml.js';
import { clashProfile, clientSupports, detectFormat, entriesForFormat, render, tailorFor } from '../../src/modules/subscriptions/formats.js';
import { singboxProfile, singboxSupports } from '../../src/adapters/singbox/format.js';
import type { ConfigEntry } from '../../src/adapters/types.js';

// Sudoku has exactly two official outputs: the native sudoku:// link and the mihomo (Clash Meta) YAML profile.
// Field reference: https://wiki.metacubex.one/en/config/proxies/sudoku

const KEY = 'ab'.repeat(64);

function node(over: Partial<SudokuNode> = {}): SudokuNode {
  return {
    name: 'ali',
    server: '203.0.113.7',
    port: 8388,
    key: KEY,
    aead: 'chacha20-poly1305',
    paddingMin: 5,
    paddingMax: 15,
    tableType: 'prefer_entropy',
    enablePureDownlink: true,
    multiplex: 'off',
    httpmask: { disable: false, mode: 'auto', tls: false, host: '', pathRoot: '' },
    ...over
  };
}

function sudokuEntry(name = 'ali', key = KEY): ConfigEntry {
  return {
    protocol: 'sudoku',
    transport: 'raw',
    variant: 'Native',
    inboundTag: 'sudoku',
    remark: `Sudoku · ${name}`,
    link: `sudoku://${key}`,
    endpoint: { serverId: null, name: 'sudoku', address: '203.0.113.7', port: 8388, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' },
    params: { sudoku: node({ name, key }) }
  };
}

function vlessEntry(): ConfigEntry {
  return {
    protocol: 'vless',
    transport: 'ws',
    variant: 'WS',
    inboundTag: 'vless-ws',
    remark: 'ali · vless-ws',
    link: 'vless://11111111-1111-4111-8111-111111111111@203.0.113.7:8080?type=ws&security=none#ali',
    endpoint: { serverId: 1, name: 'Direct', address: '203.0.113.7', port: 8080, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' },
    params: { protocol: 'vless', address: '203.0.113.7', port: 8080, uuid: '11111111-1111-4111-8111-111111111111', transport: 'ws', path: '/ws', tls: false, security: 'none' }
  };
}

describe('Sudoku YAML profile (mihomo type: sudoku)', () => {
  it('is valid YAML and uses the real per-user values', () => {
    const doc = parse(sudokuYaml([node()])) as any;
    expect(Array.isArray(doc.proxies)).toBe(true);
    expect(doc.proxies).toHaveLength(1);
    const p = doc.proxies[0];
    expect(p).toMatchObject({
      name: 'ali',
      type: 'sudoku',
      server: '203.0.113.7',
      port: 8388,
      key: KEY,
      'aead-method': 'chacha20-poly1305',
      'padding-min': 5,
      'padding-max': 15,
      'table-type': 'prefer_entropy',
      multiplex: 'off',
      'enable-pure-downlink': true
    });
    expect(p.httpmask).toEqual({ disable: false, mode: 'auto', tls: false, host: '', 'path-root': '' });
    expect(doc['proxy-groups'][0].proxies).toContain('ali');
  });

  it('keeps two users apart and makes duplicate names unique', () => {
    const a = node({ name: 'ali', key: 'aa'.repeat(64) });
    const b = node({ name: 'ali', key: 'bb'.repeat(64) });
    const doc = parse(sudokuYaml([a, b])) as any;
    expect(doc.proxies.map((p: any) => p.key)).toEqual(['aa'.repeat(64), 'bb'.repeat(64)]);
    expect(doc.proxies[0].name).not.toBe(doc.proxies[1].name);
    expect(doc.proxies.every((p: any) => p.type === 'sudoku')).toBe(true);
  });

  it('escapes names and hosts that need quoting', () => {
    const doc = parse(sudokuYaml([node({ name: 'a "b": c', server: '2001:db8::1' })])) as any;
    expect(doc.proxies[0].name).toBe('a "b": c');
    expect(doc.proxies[0].server).toBe('2001:db8::1');
  });

  it('builds from entries and ignores non-Sudoku or incomplete entries', () => {
    const doc = parse(sudokuYamlFromEntries([vlessEntry(), sudokuEntry()])) as any;
    expect(doc.proxies).toHaveLength(1);
    expect(doc.proxies[0].type).toBe('sudoku');
    const incomplete: ConfigEntry = { ...sudokuEntry(), params: { sudoku: { server: 'x', port: 1 } } };
    expect((parse(sudokuYamlFromEntries([incomplete])) as any).proxies).toEqual([]);
  });

  it('emits an empty but valid profile when there is no Sudoku entry', () => {
    const doc = parse(sudokuYamlFromEntries([vlessEntry()])) as any;
    expect(doc.proxies).toEqual([]);
    expect(doc['proxy-groups'][0].proxies).toEqual(['DIRECT']);
  });

  it('renders the yaml format with the yaml content type and extension', () => {
    const out = render('yaml', [sudokuEntry()], { fragment: { packets: '1-3', length: '100-200', interval: '10' } });
    expect(out.type).toContain('text/yaml');
    expect(out.ext).toBe('yaml');
    expect((parse(out.body) as any).proxies[0].type).toBe('sudoku');
  });

  it('is selected by ?format=yaml and ?format=sudoku-yaml', () => {
    expect(detectFormat('curl/8.5.0', '', 'yaml')).toBe('yaml');
    expect(detectFormat('curl/8.5.0', '', 'sudoku-yaml')).toBe('yaml');
  });
});

describe('Sudoku leaves the formats it cannot be expressed in', () => {
  it('is not a Clash proxy in the mixed Clash profile', () => {
    const body = clashProfile([vlessEntry(), sudokuEntry()]);
    expect(body).toContain('type: vless');
    expect(body).not.toContain('sudoku');
    expect(() => clashProfile([sudokuEntry()])).not.toThrow();
    expect(clashProfile([sudokuEntry()])).not.toContain('sudoku://');
  });

  it('is not a sing-box outbound and is never written as Trojan', () => {
    expect(singboxSupports(sudokuEntry())).toBe(false);
    const profile = JSON.stringify(singboxProfile([vlessEntry(), sudokuEntry()]));
    expect(profile).toContain('"type":"vless"');
    expect(profile).not.toContain('sudoku');
    expect(profile).not.toContain('"type":"trojan"');
  });

  it('is not an Xray JSON config', () => {
    const body = render('xray', [vlessEntry(), sudokuEntry()], { fragment: { packets: '1-3', length: '100-200', interval: '10' } }).body;
    expect(body).toContain('vless');
    expect(body).not.toContain('sudoku');
  });

  it('keeps the native link in the link formats', () => {
    const plain = render('plain', [vlessEntry(), sudokuEntry()], { fragment: { packets: '1-3', length: '100-200', interval: '10' } }).body;
    expect(plain.split('\n')).toContain(`sudoku://${KEY}`);
    const b64 = Buffer.from(render('base64', [sudokuEntry()], { fragment: { packets: '1-3', length: '100-200', interval: '10' } }).body, 'base64').toString();
    expect(b64).toBe(`sudoku://${KEY}`);
  });

  it('filters entries per format and reports what it dropped', () => {
    const all = [vlessEntry(), sudokuEntry()];
    for (const f of ['clash', 'singbox', 'xray', 'fragment'] as const) {
      const r = entriesForFormat(f, all);
      expect(r.entries.some((e) => e.protocol === 'sudoku')).toBe(false);
      expect(r.dropped.map((e) => e.protocol)).toContain('sudoku');
    }
    for (const f of ['base64', 'plain', 'yaml', 'html', 'json'] as const) {
      const r = entriesForFormat(f, all);
      if (f !== 'yaml') expect(r.dropped).toEqual([]);
      if (f === 'yaml') { expect(r.entries.map((e) => e.protocol)).toEqual(['sudoku']); expect(r.dropped.map((e) => e.protocol)).toEqual(['vless']); }
      else expect(r.entries).toHaveLength(2);
    }
  });

  it('gives the native link only to clients that take raw Sudoku links', () => {
    const e = sudokuEntry();
    expect(clientSupports('unknown', e)).toBe(true);
    expect(clientSupports('browser', e)).toBe(true);
    for (const c of ['v2rayng', 'v2rayn', 'streisand', 'happ', 'hiddify', 'nekobox', 'singbox', 'clash', 'shadowrocket'] as const) {
      expect(clientSupports(c, e)).toBe(false);
    }
    expect(tailorFor('v2rayng', [e])).toHaveLength(0);
    expect(tailorFor('unknown', [e])).toHaveLength(1);
  });
});
