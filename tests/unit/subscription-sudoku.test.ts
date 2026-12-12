import { describe, expect, it } from 'vitest';
import { clientSupports, isXrayConfig, tailorFor } from '../../src/modules/subscriptions/formats.js';

// A Sudoku config is a sudoku:// link served by the Sudoku core, not an Xray outbound. It must stay
// in the full (base64) list — that is where a Sudoku client picks it up — and stay out of every
// Xray / Clash / sing-box profile.

const entry = (protocol: string) => ({ protocol, transport: 'raw', security: 'none', link: `${protocol}://x`, params: {} }) as any;

describe('isXrayConfig', () => {
  it('accepts the Xray protocols', () => {
    for (const p of ['vless', 'vmess', 'trojan', 'shadowsocks']) expect(isXrayConfig(entry(p))).toBe(true);
  });

  it('rejects MTProto and Sudoku', () => {
    expect(isXrayConfig(entry('mtproto'))).toBe(false);
    expect(isXrayConfig(entry('sudoku'))).toBe(false);
  });
});

describe('clientSupports / tailorFor', () => {
  it('never offers a Sudoku link to an app', () => {
    for (const client of ['v2rayng', 'v2rayn', 'streisand', 'happ', 'clash', 'singbox', 'hiddify', 'nekobox', 'shadowrocket'] as const) {
      expect(clientSupports(client, entry('sudoku'))).toBe(false);
    }
  });

  it('keeps Sudoku in the untailored full list', () => {
    // unknown clients and browsers get everything (this is the base64 list a Sudoku client reads)
    expect(clientSupports('unknown', entry('sudoku'))).toBe(true);
    expect(tailorFor('unknown' as any, [entry('vless'), entry('sudoku')])).toHaveLength(2);
  });

  it('drops Sudoku from a recognised client list', () => {
    expect(tailorFor('v2rayng' as any, [entry('vless'), entry('sudoku')]).map((e) => e.protocol)).toEqual(['vless']);
  });
});
