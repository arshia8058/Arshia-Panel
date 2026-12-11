import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

interface Result {
  n: number;
  ok: number;
  failed: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  rssMb: number;
  cpuMs: number;
  maxLagMs: number;
  timeouts: number;
}

const pct = (xs: number[], p: number) => xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : 0;

describe('high load HTTP (temp data dir)', () => {
  let app: any;
  let ctx: any;
  let base = '';
  let token = '';

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    const u = ctx.core.users.create({
      username: 'load-user',
      allowedProtocols: [],
      quotaBytes: 10 * 1024 ** 3,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    token = ctx.core.users.subToken(u.id);
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  }, 60000);

  afterAll(async () => {
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  async function run(n: number): Promise<Result> {
    const times: number[] = [];
    let failed = 0;
    let timeouts = 0;
    let maxLag = 0;
    let expected = Date.now() + 10;
    const timer = setInterval(() => {
      const now = Date.now();
      maxLag = Math.max(maxLag, Math.max(0, now - expected));
      expected = now + 10;
    }, 10);
    const cpu0 = process.cpuUsage();
    const mem0 = process.memoryUsage().rss;
    const started = Date.now();
    const requests = Array.from({ length: n }, async () => {
      const url = `${base}/health`;
      const t0 = performance.now();
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) failed++;
        await res.arrayBuffer();
      } catch (e) {
        if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') timeouts++;
        failed++;
      } finally {
        times.push(performance.now() - t0);
      }
    });
    await Promise.all(requests);
    clearInterval(timer);
    const cpu = process.cpuUsage(cpu0);
    times.sort((a, b) => a - b);
    const result: Result = {
      n,
      ok: n - failed,
      failed,
      avgMs: times.reduce((a, b) => a + b, 0) / Math.max(1, times.length),
      p95Ms: pct(times, 95),
      p99Ms: pct(times, 99),
      rssMb: Math.round((process.memoryUsage().rss - mem0) / 1024 / 1024),
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      maxLagMs: Math.round(maxLag),
      timeouts
    };
    console.log('[high-load]', JSON.stringify({ ...result, wallMs: Date.now() - started }));
    return result;
  }

  it('handles 100, 250, 500 and 1000 concurrent requests', async () => {
    const results: Result[] = [];
    for (const n of [100, 250, 500, 1000]) {
      const r = await run(n);
      expect(r.failed).toBe(0);
      expect(r.ok).toBe(n);
      expect(r.timeouts).toBe(0);
      results.push(r);
    }
    expect(results.map((r) => r.n)).toEqual([100, 250, 500, 1000]);
    expect(results.every((r) => r.p95Ms < 5000)).toBe(true);
  }, 300000);

  it('handles 100 concurrent subscription requests', async () => {
    const times: number[] = [];
    let failed = 0;
    await Promise.all(Array.from({ length: 100 }, async () => {
      const t0 = performance.now();
      try {
        const res = await fetch(`${base}/sub/${token}?format=json`, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) failed++;
        await res.arrayBuffer();
      } catch {
        failed++;
      } finally {
        times.push(performance.now() - t0);
      }
    }));
    times.sort((a, b) => a - b);
    console.log('[high-load-sub]', JSON.stringify({ n: 100, failed, avgMs: times.reduce((a, b) => a + b, 0) / 100, p95Ms: pct(times, 95), p99Ms: pct(times, 99) }));
    expect(failed).toBe(0);
  }, 120000);
});
