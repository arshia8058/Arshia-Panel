import net from 'node:net';
import tls from 'node:tls';
import { socks5Connect } from '../utils/net.js';

/**
 * Real tunnel benchmark: every number comes from traffic sent through a real proxy client (SOCKS port of a local Xray
 * client dialled with a config's share link) to an HTTP test target. Nothing is estimated or extrapolated.
 *
 * Target protocol (the one speed.cloudflare.com speaks): GET <base>/__down?bytes=N returns N bytes, POST <base>/__up
 * swallows the body. A plain http:// target is used by the local benchmark scripts and CI.
 */
export interface BenchOptions {
  target: string;
  /** warm round-trip samples on one kept-alive tunnel connection */
  samples?: number;
  intervalMs?: number;
  /** fresh tunnel connections (cold start: tunnel setup + TLS to the target + first byte) */
  cold?: number;
  downBytes?: number;
  upBytes?: number;
  probeTimeoutMs?: number;
}

export interface BenchResult {
  ok: boolean;
  /** median warm round trip through the tunnel (ms) */
  pingMs: number | null;
  /** mean absolute difference of consecutive warm round trips (ms) */
  jitterMs: number | null;
  /** median cold start: new tunnel connection → first response byte (ms) */
  ttfbMs: number | null;
  /** median cold tunnel + TLS handshake with the target (ms; null for an http:// target) */
  handshakeMs: number | null;
  downMbps: number | null;
  upMbps: number | null;
  /** failed probes / all probes, percent */
  lossPct: number;
  probes: number;
  bytes: number;
  error: string | null;
}

export const BENCH_LIMITS = { samples: 60, cold: 10, downBytes: 50 << 20, upBytes: 25 << 20 };
export const DEFAULT_BENCH_TARGET = 'https://speed.cloudflare.com';

const median = (a: number[]) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTP/1.1 keep-alive client on one socket (Content-Length or chunked responses). */
class H1 {
  private buf: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private dead: Error | null = null;
  constructor(readonly sock: net.Socket) {
    sock.on('data', (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this.waiter?.();
    });
    const die = (e?: Error) => {
      this.dead = e || new Error('connection closed');
      this.waiter?.();
    };
    sock.on('error', die);
    sock.on('close', () => die());
  }

  private async more(deadline: number) {
    if (this.dead) throw this.dead;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('probe timeout')), Math.max(1, deadline - Date.now()));
      this.waiter = () => {
        clearTimeout(t);
        this.waiter = null;
        resolve();
      };
    });
    if (this.dead && !this.buf.length) throw this.dead;
  }

  /** Sends one request; returns time to first response byte and time to the end of the body (ms from the call). */
  async request(method: string, path: string, host: string, timeoutMs: number, body = 0): Promise<{ status: number; firstMs: number; endMs: number; bytes: number }> {
    const t0 = performance.now();
    const deadline = Date.now() + timeoutMs;
    this.buf = Buffer.alloc(0);
    this.sock.write(`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Arshia-Panel-Benchmark\r\nAccept-Encoding: identity\r\n${body ? `Content-Type: application/octet-stream\r\nContent-Length: ${body}\r\n` : ''}\r\n`);
    if (body) {
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let left = body;
      while (left > 0) {
        const n = Math.min(left, chunk.length);
        left -= n;
        if (!this.sock.write(n === chunk.length ? chunk : chunk.subarray(0, n))) await new Promise<void>((r, j) => {
          const t = setTimeout(() => j(new Error('upload timeout')), Math.max(1, deadline - Date.now()));
          this.sock.once('drain', () => (clearTimeout(t), r()));
        });
        if (this.dead) throw this.dead;
      }
    }
    while (!this.buf.length) await this.more(deadline);
    const firstMs = performance.now() - t0;
    let he: number;
    while ((he = this.buf.indexOf('\r\n\r\n')) < 0) await this.more(deadline);
    const head = this.buf.subarray(0, he).toString('latin1');
    const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
    if (!m) throw new Error('no HTTP response through the tunnel');
    const cl = /\r\ncontent-length:\s*(\d+)/i.exec(head);
    const chunked = /\r\ntransfer-encoding:\s*chunked/i.test(head);
    let got = this.buf.length - he - 4;
    if (cl) {
      const want = Number(cl[1]);
      // count without keeping the whole body
      this.buf = Buffer.alloc(0);
      while (got < want) {
        await this.more(deadline);
        got += this.buf.length;
        this.buf = Buffer.alloc(0);
      }
    } else if (chunked) {
      let tail = this.buf.subarray(he + 4);
      while (!tail.subarray(-5).equals(Buffer.from('0\r\n\r\n'))) {
        this.buf = Buffer.alloc(0);
        await this.more(deadline);
        got += this.buf.length;
        tail = Buffer.concat([tail.subarray(-5), this.buf]);
      }
    } else if (Number(m[1]) !== 204 && Number(m[1]) !== 304) throw new Error('response without length');
    this.buf = Buffer.alloc(0);
    return { status: Number(m[1]), firstMs, endMs: performance.now() - t0, bytes: got };
  }
}

async function openTunnel(socksPort: number, u: URL, timeoutMs: number): Promise<{ h: H1; handshakeMs: number | null; t0: number }> {
  const t0 = performance.now();
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const raw = await socks5Connect(socksPort, u.hostname, port, timeoutMs);
  raw.setNoDelay(true);
  if (u.protocol !== 'https:') return { h: new H1(raw), handshakeMs: null, t0 };
  const s = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const t = tls.connect({ socket: raw, servername: u.hostname, ALPNProtocols: ['http/1.1'] }, () => (clearTimeout(timer), resolve(t)));
    const timer = setTimeout(() => (t.destroy(), reject(new Error('TLS handshake timeout through the tunnel'))), timeoutMs);
    t.on('error', (e) => (clearTimeout(timer), reject(e)));
  });
  return { h: new H1(s as unknown as net.Socket), handshakeMs: performance.now() - t0, t0 };
}

const ok2xx = (s: number) => s >= 200 && s < 300;

/** Runs the benchmark through a SOCKS5 proxy (a local proxy client with the config under test). */
export async function benchThroughSocks(socksPort: number, o: BenchOptions): Promise<BenchResult> {
  const u = new URL(o.target);
  const base = u.pathname.replace(/\/+$/, '');
  const host = u.host;
  const samples = Math.min(Math.max(o.samples ?? 10, 1), BENCH_LIMITS.samples);
  const cold = Math.min(Math.max(o.cold ?? 3, 1), BENCH_LIMITS.cold);
  const downBytes = Math.min(Math.max(o.downBytes ?? 10 << 20, 0), BENCH_LIMITS.downBytes);
  const upBytes = Math.min(Math.max(o.upBytes ?? 5 << 20, 0), BENCH_LIMITS.upBytes);
  const pt = o.probeTimeoutMs ?? 8000;
  let probes = 0;
  let failed = 0;
  let bytes = 0;
  let lastErr: string | null = null;
  const ttfb: number[] = [];
  const hs: number[] = [];
  const close = (h: H1) => h.sock.destroy();
  // cold starts
  for (let i = 0; i < cold; i++) {
    probes++;
    let h: H1 | null = null;
    try {
      const t = await openTunnel(socksPort, u, pt);
      h = t.h;
      const r = await h.request('GET', `${base}/__down?bytes=0`, host, pt);
      if (!ok2xx(r.status)) throw new Error(`HTTP ${r.status}`);
      ttfb.push(performance.now() - t.t0 - (r.endMs - r.firstMs));
      if (t.handshakeMs !== null) hs.push(t.handshakeMs);
    } catch (e) {
      failed++;
      lastErr = (e as Error).message;
    } finally {
      if (h) close(h);
    }
  }
  // warm round trips on one connection (reopened after a failure)
  const rtt: number[] = [];
  let h: H1 | null = null;
  for (let i = 0; i < samples; i++) {
    probes++;
    try {
      if (!h) h = (await openTunnel(socksPort, u, pt)).h;
      const r = await h.request('GET', `${base}/__down?bytes=0`, host, pt);
      if (!ok2xx(r.status)) throw new Error(`HTTP ${r.status}`);
      rtt.push(r.endMs);
    } catch (e) {
      failed++;
      lastErr = (e as Error).message;
      if (h) close(h);
      h = null;
    }
    if (o.intervalMs) await sleep(o.intervalMs);
  }
  let downMbps: number | null = null;
  let upMbps: number | null = null;
  try {
    if (downBytes) {
      if (!h) h = (await openTunnel(socksPort, u, pt)).h;
      const r = await h.request('GET', `${base}/__down?bytes=${downBytes}`, host, Math.max(pt, 60000));
      if (!ok2xx(r.status) || r.bytes < downBytes) throw new Error(`download: HTTP ${r.status}, ${r.bytes} bytes`);
      bytes += r.bytes;
      downMbps = (r.bytes * 8) / 1e6 / (Math.max(1, r.endMs - r.firstMs) / 1000);
    }
    if (upBytes) {
      if (!h) h = (await openTunnel(socksPort, u, pt)).h;
      const r = await h.request('POST', `${base}/__up`, host, Math.max(pt, 60000), upBytes);
      if (!ok2xx(r.status)) throw new Error(`upload: HTTP ${r.status}`);
      bytes += upBytes;
      upMbps = (upBytes * 8) / 1e6 / (Math.max(1, r.endMs) / 1000);
    }
  } catch (e) {
    lastErr = (e as Error).message;
  } finally {
    if (h) close(h);
  }
  let jitter: number | null = null;
  if (rtt.length > 1) {
    let s = 0;
    for (let i = 1; i < rtt.length; i++) s += Math.abs(rtt[i] - rtt[i - 1]);
    jitter = s / (rtt.length - 1);
  }
  const transferOk = (!downBytes || downMbps !== null) && (!upBytes || upMbps !== null);
  return {
    ok: failed < probes && transferOk,
    pingMs: r1(median(rtt)),
    jitterMs: r1(jitter),
    ttfbMs: r1(median(ttfb)),
    handshakeMs: r1(median(hs)),
    downMbps: r1(downMbps),
    upMbps: r1(upMbps),
    lossPct: Math.round((failed / probes) * 1000) / 10,
    probes,
    bytes,
    error: lastErr
  };
}

/**
 * Quality score 0..100 from measured values only (null = Not Tested). Reliability dominates: a config that drops
 * probes is ranked below a slower one that does not. Weights: latency 35 %, throughput down 25 % / up 15 %,
 * jitter 15 %, cold start 10 %, all multiplied by (1 - loss)².
 */
export function qualityScore(r: Pick<BenchResult, 'ok' | 'pingMs' | 'jitterMs' | 'ttfbMs' | 'downMbps' | 'upMbps' | 'lossPct'>): number | null {
  if (!r.ok || r.pingMs === null) return r.ok ? null : 0;
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const lat = clamp(1 - (r.pingMs - 10) / 600);
  const jit = r.jitterMs === null ? 0.5 : clamp(1 - r.jitterMs / 150);
  const cold = r.ttfbMs === null ? 0.5 : clamp(1 - (r.ttfbMs - 50) / 2500);
  const tput = (m: number | null) => (m === null ? 0.3 : clamp(Math.log10(1 + m) / Math.log10(1 + 200)));
  const f = 0.35 * lat + 0.15 * jit + 0.1 * cold + 0.25 * tput(r.downMbps) + 0.15 * tput(r.upMbps);
  const rel = 1 - r.lossPct / 100;
  return Math.round(100 * f * rel * rel);
}
