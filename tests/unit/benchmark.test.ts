import { describe, expect, it } from 'vitest';
import net from 'node:net';
import http from 'node:http';
import { benchThroughSocks, qualityScore } from '../../src/services/benchmark.js';

/** Minimal SOCKS5 server (no auth, CONNECT) forwarding every name to 127.0.0.1:<port>. */
function socksServer(targetPort: number, dropEvery = 0): Promise<{ port: number; close: () => void }> {
  let n = 0;
  const srv = net.createServer((c) => {
    c.once('data', () => {
      c.write(Buffer.from([5, 0]));
      c.once('data', () => {
        n++;
        if (dropEvery && n % dropEvery === 0) return c.destroy();
        const up = net.connect(targetPort, '127.0.0.1', () => {
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          c.pipe(up).pipe(c);
        });
        up.on('error', () => c.destroy());
        c.on('error', () => up.destroy());
      });
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: (srv.address() as net.AddressInfo).port, close: () => srv.close() })));
}

function target(): Promise<{ port: number; close: () => void }> {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/__down') {
      const n = Number(u.searchParams.get('bytes'));
      res.writeHead(200, { 'content-length': n });
      return res.end(Buffer.alloc(n, 1));
    }
    if (u.pathname === '/__up') {
      let n = 0;
      req.on('data', (d) => (n += d.length));
      // chunked response on purpose
      req.on('end', () => res.end(String(n)));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: (srv.address() as net.AddressInfo).port, close: () => srv.close() })));
}

describe('benchmark', () => {
  it('measures ping, jitter, cold start, down and up through a SOCKS tunnel', async () => {
    const t = await target();
    const s = await socksServer(t.port);
    const r = await benchThroughSocks(s.port, { target: `http://bench.test:${t.port}`, samples: 5, cold: 2, downBytes: 2 << 20, upBytes: 1 << 20 });
    s.close();
    t.close();
    expect(r.ok).toBe(true);
    expect(r.lossPct).toBe(0);
    expect(r.probes).toBe(7);
    expect(r.pingMs).toBeGreaterThan(0);
    expect(r.ttfbMs).toBeGreaterThan(0);
    expect(r.handshakeMs).toBeNull();
    expect(r.downMbps).toBeGreaterThan(0);
    expect(r.upMbps).toBeGreaterThan(0);
    expect(r.bytes).toBe(3 << 20);
    expect(qualityScore(r)).toBeGreaterThan(50);
  });

  it('counts dropped connections as loss and never invents values', async () => {
    const t = await target();
    const s = await socksServer(t.port, 1); // every tunnel is dropped
    const r = await benchThroughSocks(s.port, { target: `http://bench.test:${t.port}`, samples: 3, cold: 2, downBytes: 1024, upBytes: 1024, probeTimeoutMs: 2000 });
    s.close();
    t.close();
    expect(r.ok).toBe(false);
    expect(r.lossPct).toBe(100);
    expect([r.pingMs, r.jitterMs, r.ttfbMs, r.downMbps, r.upMbps]).toEqual([null, null, null, null, null]);
    expect(qualityScore(r)).toBe(0);
  });

  it('scores reliability above raw speed', () => {
    const base = { ok: true, pingMs: 60, jitterMs: 5, ttfbMs: 200, downMbps: 50, upMbps: 20 };
    const clean = qualityScore({ ...base, lossPct: 0 })!;
    const lossy = qualityScore({ ...base, downMbps: 400, upMbps: 200, pingMs: 30, lossPct: 20 })!;
    expect(clean).toBeGreaterThan(lossy);
    expect(qualityScore({ ...base, pingMs: null, lossPct: 0 })).toBeNull();
  });
});
