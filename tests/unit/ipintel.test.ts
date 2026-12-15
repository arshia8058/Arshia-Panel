import { describe, expect, it, vi } from 'vitest';
import { IpIntelService } from '../../src/services/ipintel.js';

function store() {
  const m = new Map<string, string>();
  return { getState: (k: string) => m.get(k) ?? null, setState: (k: string, v: string) => void m.set(k, v) };
}

const ipApiResponse = {
  status: 'success',
  country: 'United States',
  countryCode: 'US',
  city: 'Mountain View',
  isp: 'Google LLC',
  org: 'Google LLC',
  as: 'AS15169 Google LLC',
  reverse: 'dns.google',
  mobile: false,
  proxy: false,
  hosting: true
};

describe('IP intelligence', () => {
  it('analyzes a valid IP and caches the result', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ipApiResponse })) as any;
    const svc = new IpIntelService({ store: store(), fetchImpl, timeoutMs: 1000 });
    const r = await svc.analyze('8.8.8.8');
    expect(r.ip).toBe('8.8.8.8');
    expect(r.country).toBe('us');
    expect(r.city).toBe('Mountain View');
    expect(r.asn).toBe('AS15169');
    expect(r.ipType).toBe('Hosting');
    expect(r.qualityScore).toBeLessThanOrEqual(100);
    // cached
    const r2 = await svc.analyze('8.8.8.8');
    expect(r2.lastChecked).toBe(r.lastChecked);
    expect(fetchImpl).toHaveBeenCalled();
  });

  it('rejects invalid IP', async () => {
    const svc = new IpIntelService({ store: store(), fetchImpl: vi.fn() as any, timeoutMs: 1000 });
    await expect(svc.analyze('not-an-ip')).rejects.toThrow();
  });

  it('handles provider failure gracefully', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('down'); }) as any;
    const svc = new IpIntelService({ store: store(), fetchImpl, timeoutMs: 1000 });
    const r = await svc.analyze('1.1.1.1');
    expect(r.ip).toBe('1.1.1.1');
    // no crash; reputation unknown or clean based on empty
    expect(typeof r.qualityScore).toBe('number');
  });

  it('stores and reads API keys masked', async () => {
    const s = store();
    const svc = new IpIntelService({ store: s, fetchImpl: vi.fn() as any, timeoutMs: 1000, box: null });
    svc.setKeys({ ipqualityscore: 'secret123' });
    expect(svc.getKeysMasked().ipqualityscore).toBe(true);
  });
});
