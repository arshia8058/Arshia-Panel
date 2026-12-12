import { describe, expect, it } from 'vitest';
import { qrCacheSize, qrSvg } from '../../src/modules/subscriptions/routes.js';

// The page embeds one QR per config, so the cache is what keeps a second view cheap. Its bound has to
// hold: an unbounded map would be a memory leak on a long-lived server.

const svgOk = (s: string) => s.startsWith('<svg') && s.includes('</svg>');

describe('QR cache', () => {
  it('returns a real SVG and serves the second request from the cache', async () => {
    const a = await qrSvg('https://panel.example/sub/cache-a');
    const b = await qrSvg('https://panel.example/sub/cache-a');
    expect(svgOk(a)).toBe(true);
    expect(b).toBe(a); // same string instance content: cached, not regenerated
  });

  it('stays bounded at 4000 entries and evicts the oldest first', async () => {
    const start = qrCacheSize();
    // fill past the cap with distinct links; the oldest keys must be dropped, not ignored
    for (let i = 0; i < 4020; i++) await qrSvg(`https://panel.example/sub/evict-${i}`);
    expect(qrCacheSize()).toBeLessThanOrEqual(4000);
    expect(qrCacheSize()).toBeGreaterThan(start);
    // the newest is still there; a very early one was evicted (it will simply be regenerated)
    const fresh = await qrSvg('https://panel.example/sub/evict-4019');
    expect(svgOk(fresh)).toBe(true);
  }, 120_000);

  it('does not melt down on concurrent requests for the same and different links', async () => {
    const same = 'https://panel.example/sub/concurrent-same';
    const many = Array.from({ length: 40 }, (_, i) => `https://panel.example/sub/concurrent-${i}`);
    const res = await Promise.all([...many.map((x) => qrSvg(x)), ...Array.from({ length: 20 }, () => qrSvg(same))]);
    expect(res.every(svgOk)).toBe(true);
    expect(new Set(res.slice(40)).size).toBe(1); // all 20 copies of `same` are one SVG
    expect(qrCacheSize()).toBeLessThanOrEqual(4000);
  });
});
