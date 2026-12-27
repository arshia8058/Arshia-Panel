import net from 'node:net';
import http from 'node:http';
import http2 from 'node:http2';
import crypto from 'node:crypto';
import { looksLikeHttp } from '../adapters/mtproto/obfs.js';
import type { GatewayRoute } from '../adapters/xray/service.js';

const H2_PREFACE = 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n';
const H2_STREAM_WINDOW = 4 << 20;
const H2_SESSION_WINDOW = 16 << 20;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'expect']);
/** Idle limit while sniffing the first bytes of a connection from an untrusted peer. */
export const SNIFF_IDLE_MS = 30_000;
/** A trusted peer is a reverse proxy / HTTPS edge pooling keep-alive connections: it may sit idle in the pool
 *  for minutes before sending a request, and killing it there surfaces as a 502 at the edge. */
export const TRUSTED_SNIFF_IDLE_MS = 600_000;
/** Absolute sniff caps, so a peer trickling one byte per idle window cannot hold the connection forever. */
export const SNIFF_MAX_MS = 120_000;
export const TRUSTED_SNIFF_MAX_MS = 1_800_000;
/** HTTP/2 PING cadence for gRPC sessions (both directions); a session that misses one ack deadline is destroyed. */
export const H2_PING_MS = 30_000;
/** After the upstream half-closes, how long the client gets to finish before its socket is destroyed. */
export const HALF_CLOSE_GRACE_MS = 30_000;
const TCP_KEEPALIVE_MS = 15_000;

/** Server name from a TLS ClientHello record (null when absent or malformed). */
export function clientHelloSni(b: Buffer): string | null {
  try {
    if (b[0] !== 0x16 || b[5] !== 0x01) return null;
    let p = 5 + 4 + 2 + 32;
    p += 1 + b[p];
    p += 2 + b.readUInt16BE(p);
    p += 1 + b[p];
    const end = p + 2 + b.readUInt16BE(p);
    p += 2;
    while (p + 4 <= end && p + 4 <= b.length) {
      const type = b.readUInt16BE(p);
      const len = b.readUInt16BE(p + 2);
      p += 4;
      if (type === 0 && b[p + 2] === 0) return b.subarray(p + 5, p + 5 + b.readUInt16BE(p + 3)).toString('latin1').toLowerCase();
      p += len;
    }
  } catch {
    /* truncated */
  }
  return null;
}

export const WS_CHECK_PATH = '/.well-known/arshia-ws-check';

/** One real transport connection that the gateway is relaying to a core inbound. */
export interface TunnelSession {
  /** Unique id of this TCP connection (never the client IP). */
  id: string;
  ip: string;
  protocol: string;
  inboundTag: string;
  startedAt: number;
  close(): void;
}

function inCidr4(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (!net.isIPv4(ip) || !net.isIPv4(base) || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const toInt = (a: string) => a.split('.').reduce((n, x) => (n * 256 + Number(x)) >>> 0, 0);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (toInt(ip) & mask) === (toInt(base) & mask);
}

/** Peers whose X-Forwarded-For / CF-Connecting-IP header may be believed (loopback / private / TRUSTED_PROXIES). */
export function trustedPeer(ip: string): boolean {
  if (!ip) return false;
  if (ip === '::1' || /^127\./.test(ip)) return true;
  if (/^(10\.|192\.168\.|169\.254\.)/.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  // an explicit allow-list for a CDN / reverse proxy that reaches the panel from a public address
  const extra = (process.env.TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return extra.some((c) => (c.includes('/') ? inCidr4(ip, c) : c === ip));
}

/**
 * The connection's real source IP. The socket address is used unless the TCP peer is a trusted proxy
 * (loopback / private network / TRUSTED_PROXIES); only then are the forwarding headers read, and only a
 * syntactically valid IP is accepted. A header from an untrusted client is ignored.
 */
export function clientIpOf(sock: net.Socket, headers: http.IncomingHttpHeaders | http2.IncomingHttpHeaders): string {
  const peer = (sock.remoteAddress || '').replace(/^::ffff:/, '');
  if (!trustedPeer(peer)) return peer || 'unknown';
  const cf = String(headers['cf-connecting-ip'] || '').trim();
  if (net.isIP(cf)) return cf.replace(/^::ffff:/, '');
  const xff = String(headers['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const first = xff.find((a) => net.isIP(a));
  return (first || peer || 'unknown').replace(/^::ffff:/, '');
}

/**
 * SNI routing for a TLS ClientHello on the panel port. An exact match wins. An unknown (or absent) name is handed
 * to a REALITY route only when exactly one distinct REALITY route exists — it borrows a real site's handshake.
 * With several REALITY inbounds an unknown SNI is ambiguous, and a duplicate SNI owned by two distinct inbounds
 * is a configuration error: both are refused (the caller drops the connection) instead of silently picking the
 * first match. A raw-TLS route is never a fallback: its certificate would not match the requested name.
 * Exported for tests.
 */
export function pickSniRoute<T extends { sni?: string; realityFallback?: boolean; port?: number; tag?: string }>(routes: T[], sni: string | null | undefined): T | undefined {
  const distinct = (list: T[]): T[] => {
    const seen = new Map<string, T>();
    for (const r of list) {
      const key = `${r.port ?? ''}|${r.tag ?? ''}|${(r.sni || '').toLowerCase()}|${r.realityFallback ? 1 : 0}`;
      if (!seen.has(key)) seen.set(key, r);
    }
    return [...seen.values()];
  };
  const name = (sni || '').toLowerCase();
  if (name) {
    const exact = distinct(routes.filter((r) => (r.sni || '').toLowerCase() === name));
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return undefined; // duplicate SNI: deterministic refusal, never first-match
  }
  const fallback = distinct(routes.filter((r) => r.realityFallback));
  return fallback.length === 1 ? fallback[0] : undefined;
}

export interface GatewayDeps {
  httpServer: http.Server;
  basePath: string;
  routes(): Map<string, GatewayRoute>;
  mtproto(sock: net.Socket, head: Buffer): void;
  mtprotoEnabled(): boolean;
  /** Test/diagnostic overrides; production uses the exported defaults. */
  sniffIdleMs?: number;
  trustedSniffIdleMs?: number;
  sniffMaxMs?: number;
  trustedSniffMaxMs?: number;
  h2PingMs?: number;
  halfCloseGraceMs?: number;
}

/**
 * Single public TCP port, decided from the first bytes of each connection:
 *  - TLS ClientHello                                  → REALITY / raw-TLS inbound chosen by SNI (whole connection,
 *                                                        PROXY v1 header); unmatched or ambiguous TLS is dropped,
 *                                                        never handed to MTProto
 *  - HTTP/2 prior-knowledge preface (gRPC, cleartext)  → internal h2c proxy, streams routed by gRPC service name
 *  - HTTP/1 request for an XHTTP path                  → proxied per request to that XHTTP inbound (fresh loopback
 *                                                        connection + PROXY v1 header per request, so a shared
 *                                                        edge keep-alive connection can carry many clients)
 *  - other HTTP (panel, API, subscriptions)            → Fastify's http.Server; an Upgrade on a WS/HTTPUpgrade
 *                                                        path is piped to the matching loopback Xray inbound
 *  - anything else (MTProto obfuscated2)               → the MTProto adapter
 * Relayed connections are half-close aware: a FIN from either side is propagated only after queued bytes flush,
 * so tail bytes are never truncated by the peer closing its write side.
 * Byte counters here are real socket counts (used for the live speed widget).
 */
export class Gateway {
  private server: net.Server | null = null;
  bytesIn = 0;
  bytesOut = 0;
  perProtocol = new Map<string, { in: number; out: number; active: number; total: number }>();
  private rateSamples: Array<{ t: number; i: number; o: number }> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly d: GatewayDeps) {
    // An HTTPS edge pools keep-alive connections to us; closing one early (Node's 5s default, Fastify's 65s)
    // races the edge reusing it and surfaces as a 502. Hold pooled connections longer, headers included.
    try {
      if (d.httpServer.keepAliveTimeout < 120_000) d.httpServer.keepAliveTimeout = 120_000;
      if (d.httpServer.headersTimeout > 0 && d.httpServer.headersTimeout < d.httpServer.keepAliveTimeout + 5_000) {
        d.httpServer.headersTimeout = d.httpServer.keepAliveTimeout + 5_000;
      }
    } catch {
      /* server without tunable timeouts */
    }
    d.httpServer.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket as net.Socket, head));
    // Every XHTTP request is proxied one request at a time, ahead of the panel's own request handler. This used
    // to depend on detecting a reverse proxy via X-Forwarded-*; edges that send only CF-Connecting-IP / X-Real-IP
    // (or nothing) were piped whole-connection, losing every subsequent request on the shared connection.
    const panel = d.httpServer.listeners('request') as Array<(req: http.IncomingMessage, res: http.ServerResponse) => void>;
    d.httpServer.removeAllListeners('request');
    d.httpServer.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const r = this.xhttpRoute(`${req.method} ${req.url} HTTP/1.1`);
      if (r) return this.proxyXhttp(req, res, r);
      for (const l of panel) l.call(d.httpServer, req, res);
    });
  }

  /** Proxies one XHTTP request to the XHTTP inbound: a fresh loopback connection per request (with a PROXY v1
   *  header carrying the real client IP), no buffering, backpressure both ways, no idle timeouts (packet-up GETs
   *  and stream-up / stream-one POSTs live for minutes and stream in both directions at once). */
  private proxyXhttp(req: http.IncomingMessage, res: http.ServerResponse, route: GatewayRoute) {
    const st = this.stat(route.protocol);
    st.total++;
    st.active++;
    try {
      req.socket.setTimeout(0);
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
    } catch {
      /* socket gone */
    }
    const client = clientIpOf(req.socket, req.headers);
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) headers[k] = v;
    const up = http.request({
      method: req.method,
      path: req.url,
      headers,
      // no agent override: the default agent dials via createConnection below and does not pool keep-alive
      // sockets, so every request gets its own upstream connection (agent:false would ignore createConnection)
      createConnection: () => {
        const s = net.connect({ host: '127.0.0.1', port: route.port });
        const ip = net.isIP(client) ? client : '127.0.0.1';
        const v6 = ip.includes(':');
        s.write(`PROXY ${v6 ? 'TCP6' : 'TCP4'} ${ip} ${v6 ? '::1' : '127.0.0.1'} ${req.socket.remotePort || 0} ${route.port}\r\n`);
        s.setNoDelay(true);
        s.setKeepAlive(true, TCP_KEEPALIVE_MS);
        return s;
      }
    });
    let ended = false;
    let tunnelId = '';
    const end = () => {
      if (!ended) {
        ended = true;
        st.active--;
        if (tunnelId) this.untrack(tunnelId);
      }
    };
    tunnelId = this.track(client, route.protocol, route.tag, () => {
      // only this request's upstream connection: the client socket may be a reverse proxy's shared keep-alive
      // connection that carries other users' requests too
      end();
      up.destroy();
      try {
        res.destroy();
      } catch {
        /* gone */
      }
    }).id;
    up.on('response', (r) => {
      const h: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) h[k] = v;
      res.writeHead(r.statusCode || 502, h);
      res.flushHeaders();
      r.on('data', (d: Buffer) => {
        st.out += d.length;
        this.bytesOut += d.length;
        if (!res.write(d)) r.pause();
      });
      res.on('drain', () => r.resume());
      r.on('end', () => {
        res.end();
        end();
      });
      r.on('error', () => res.destroy());
    });
    up.on('error', () => {
      end();
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on('data', (d: Buffer) => {
      st.in += d.length;
      this.bytesIn += d.length;
      if (!up.write(d)) req.pause();
    });
    up.on('drain', () => req.resume());
    req.on('end', () => up.end());
    req.on('error', () => up.destroy());
    req.on('close', () => {
      if (!req.complete) up.destroy();
    });
    res.on('close', () => {
      end();
      if (!res.writableFinished) up.destroy();
    });
  }

  async listen(port: number, host: string): Promise<number> {
    await this.startH2();
    return new Promise((resolve, reject) => {
      // allowHalfOpen: a client FIN must not auto-close our write side before the upstream tail is delivered
      const s = net.createServer({ pauseOnConnect: false, allowHalfOpen: true }, (sock) => this.onConnection(sock));
      s.on('error', reject);
      s.listen(port, host, () => {
        this.server = s;
        s.off('error', reject);
        this.timer = setInterval(() => this.sample(), 2000);
        this.timer.unref();
        resolve((s.address() as net.AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const t of [...this.tunnels.values()]) {
      try {
        t.close();
      } catch {
        /* already gone */
      }
    }
    for (const s of this.h2Up.values()) s.destroy();
    for (const s of this.h2Sessions) s.destroy();
    this.h2?.close();
    const done = new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    // stop accepting, then end every client connection (panel keep-alive, proxy tunnels, MTProto)
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await done;
  }

  private sample() {
    this.rateSamples.push({ t: Date.now(), i: this.bytesIn, o: this.bytesOut });
    if (this.rateSamples.length > 30) this.rateSamples.shift();
  }

  /** Bytes/second over the last ~10 seconds. */
  rate(): { up: number; down: number } {
    const s = this.rateSamples;
    if (s.length < 2) return { up: 0, down: 0 };
    const a = s[Math.max(0, s.length - 6)];
    const b = s[s.length - 1];
    const dt = (b.t - a.t) / 1000 || 1;
    return { up: Math.max(0, (b.i - a.i) / dt), down: Math.max(0, (b.o - a.o) / dt) };
  }

  activeTunnels(): number {
    let n = 0;
    for (const v of this.perProtocol.values()) n += v.active;
    return n;
  }

  private sockets = new Set<net.Socket>();
  private tunnels = new Map<string, TunnelSession>();

  /** Live relayed transport connections (one entry per real client connection, not per IP). */
  listTunnels(): TunnelSession[] {
    return [...this.tunnels.values()];
  }

  /** Closes exactly one relayed connection. Never restarts Xray. */
  closeTunnel(id: string): boolean {
    const t = this.tunnels.get(id);
    if (!t) return false;
    this.tunnels.delete(id);
    try {
      t.close();
    } catch {
      /* already gone */
    }
    return true;
  }

  private track(ip: string, protocol: string, inboundTag: string, close: () => void): TunnelSession {
    const t: TunnelSession = { id: crypto.randomUUID(), ip, protocol, inboundTag, startedAt: Date.now(), close };
    this.tunnels.set(t.id, t);
    return t;
  }

  private untrack(id: string) {
    this.tunnels.delete(id);
  }

  private onConnection(sock: net.Socket) {
    this.sockets.add(sock);
    sock.once('close', () => this.sockets.delete(sock));
    try {
      sock.setNoDelay(true);
      sock.setKeepAlive(true, TCP_KEEPALIVE_MS);
    } catch {
      /* socket gone */
    }
    const peer = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    const trusted = trustedPeer(peer);
    const idleMs = trusted ? this.d.trustedSniffIdleMs ?? TRUSTED_SNIFF_IDLE_MS : this.d.sniffIdleMs ?? SNIFF_IDLE_MS;
    const maxMs = Math.max(idleMs, trusted ? this.d.trustedSniffMaxMs ?? TRUSTED_SNIFF_MAX_MS : this.d.sniffMaxMs ?? SNIFF_MAX_MS);
    let buf: Buffer = Buffer.alloc(0);
    let finished = false;
    let idleTimer: NodeJS.Timeout | null = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => sock.destroy(), idleMs);
      idleTimer.unref();
    };
    const maxTimer = setTimeout(() => sock.destroy(), maxMs);
    maxTimer.unref();
    armIdle();
    const finish = () => {
      finished = true;
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      sock.off('data', onData);
      sock.off('end', onSniffEnd);
      sock.pause();
    };
    // FIN before a routing decision means an incomplete hello/request/header: nothing can be relayed
    const onSniffEnd = () => {
      if (!finished) sock.destroy();
    };
    const onData = (d: Buffer) => {
      armIdle(); // the limit is idleness, not total time: a slow hello on a bad network still gets through
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (buf.length < 5) return;
      // TLS record (handshake / alert / app-data / change-cipher): routed by ClientHello SNI or dropped
      // explicitly. It must never fall through to MTProto, whatever routes exist.
      if (buf[0] >= 0x14 && buf[0] <= 0x17 && buf[1] === 0x03) {
        const need = 5 + buf.readUInt16BE(3);
        if (buf.length < need && buf.length < 16 * 1024) return; // wait for the whole record (PQ key shares)
        finish();
        if (buf[0] !== 0x16 || buf[5] !== 0x01) return void sock.destroy(); // not a ClientHello
        const routes = [...this.d.routes().values()].filter((r) => r.sni);
        const r = pickSniRoute(routes, clientHelloSni(buf));
        if (r) return this.pipe(sock, buf, r);
        return void sock.destroy(); // unmatched / ambiguous SNI: drop, never MTProto, never first-match
      }
      if (looksLikeHttp(buf)) {
        // HTTP/2 prior knowledge (gRPC without TLS)
        const head = buf.subarray(0, H2_PREFACE.length).toString('latin1');
        if (head.startsWith('PRI')) {
          if (buf.length < H2_PREFACE.length && H2_PREFACE.startsWith(head)) return;
          if (head === H2_PREFACE) {
            finish();
            return this.toH2(sock, buf);
          }
        }
        // Panel, API, subscriptions and XHTTP (per-request, in the request handler above)
        finish();
        sock.unshift(buf);
        this.d.httpServer.emit('connection', sock);
        sock.resume();
        return;
      }
      if (buf.length < 64) return; // non-HTTP: wait for the full 64-byte MTProto header
      finish();
      if (this.d.mtprotoEnabled()) {
        // the MTProto adapter's lifecycle is close-driven; restore classic FIN-closes-socket semantics for it
        sock.allowHalfOpen = false;
        this.d.mtproto(sock, buf);
      } else sock.destroy();
    };
    sock.on('data', onData);
    sock.once('end', onSniffEnd);
    sock.on('error', () => {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
    });
    sock.on('close', () => {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
    });
  }

  /** XHTTP inbound whose path prefixes the request target; longest prefix wins, an exact tie is refused. */
  private xhttpRoute(line: string): GatewayRoute | null {
    const target = line.split(' ')[1] || '';
    if (!target.startsWith('/')) return null;
    const p = target.split('?')[0];
    let best: GatewayRoute | null = null;
    let bestLen = -1;
    let ambiguous = false;
    for (const [path, r] of this.d.routes()) {
      if (r.kind !== 'pipe' || r.sni) continue;
      const full = this.d.basePath + path;
      if (!(p === full || p.startsWith(full.endsWith('/') ? full : full + '/'))) continue;
      if (full.length > bestLen) {
        best = r;
        bestLen = full.length;
        ambiguous = false;
      } else if (full.length === bestLen && best && (r.port !== best.port || r.tag !== best.tag)) ambiguous = true;
    }
    return ambiguous ? null : best;
  }

  private stat(protocol: string) {
    const st = this.perProtocol.get(protocol) ?? { in: 0, out: 0, active: 0, total: 0 };
    this.perProtocol.set(protocol, st);
    return st;
  }

  /**
   * Half-close aware relay between a client socket and a loopback upstream.
   * Lifecycle handlers attach immediately; data handlers attach on start() (after the caller writes any prefix
   * such as a PROXY header), with the client paused until then so no byte can overtake the prefix.
   * A FIN from either side ends only the opposite write side, after queued bytes flush — the other direction
   * keeps flowing, so tail bytes survive. onDone fires once both sockets are fully closed.
   */
  private beginRelay(
    client: net.Socket,
    upstream: net.Socket,
    st: { in: number; out: number },
    onDone: () => void
  ): { start(): void; forceClose(): void } {
    let clientClosed = false;
    let upstreamClosed = false;
    let done = false;
    let started = false;
    let clientEnded = false;
    let upstreamEnded = false;
    let grace: NodeJS.Timeout | null = null;
    const finish = () => {
      if (done || !clientClosed || !upstreamClosed) return;
      done = true;
      if (grace) clearTimeout(grace);
      onDone();
    };
    const armGrace = () => {
      if (grace || done) return;
      grace = setTimeout(() => {
        try {
          client.destroy();
        } catch {
          /* gone */
        }
      }, this.d.halfCloseGraceMs ?? HALF_CLOSE_GRACE_MS);
      grace.unref();
    };
    // A FIN can arrive before start() (the caller is still connecting / writing its prefix): remember it and
    // propagate in start(), or the prefix write would land after end() and kill the tunnel.
    const endClient = (force = false) => {
      upstreamEnded = true;
      if (!started && !force) return;
      if (!client.destroyed && !client.writableEnded) {
        try {
          client.end();
        } catch {
          /* gone */
        }
      }
      armGrace();
    };
    const endUpstream = () => {
      clientEnded = true;
      if (!started) return;
      if (!upstream.destroyed && !upstream.writableEnded) {
        try {
          upstream.end();
        } catch {
          /* gone */
        }
      }
    };
    client.pause();
    upstream.pause();
    client.on('end', endUpstream);
    upstream.on('end', () => endClient());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => {
      // flush whatever tail is already queued to the client instead of destroying it mid-write;
      // forced because a connect error means start() will never be called
      endClient(true);
      upstream.destroy();
    });
    client.on('close', () => {
      clientClosed = true;
      if (!upstreamClosed) upstream.destroy(); // client fully gone: nothing left to deliver to
      finish();
    });
    upstream.on('close', () => {
      upstreamClosed = true;
      if (!clientClosed) endClient(true); // queued tail still flushes; grace bounds a client that never closes
      finish();
    });
    return {
      start: () => {
        if (started) return;
        started = true;
        client.on('data', (d: Buffer) => {
          st.in += d.length;
          this.bytesIn += d.length;
          if (!upstream.destroyed && !upstream.writableEnded && !upstream.write(d)) client.pause();
        });
        upstream.on('drain', () => client.resume());
        upstream.on('data', (d: Buffer) => {
          st.out += d.length;
          this.bytesOut += d.length;
          if (!client.destroyed && !client.writableEnded && !client.write(d)) upstream.pause();
        });
        client.on('drain', () => upstream.resume());
        if (clientEnded || client.readableEnded) endUpstream();
        if (upstreamEnded && upstream.readableEnded) endClient();
        client.resume();
        upstream.resume();
      },
      forceClose: () => {
        client.destroy();
        upstream.destroy();
      }
    };
  }

  /** Whole-connection pipe to a loopback Xray inbound, prefixed with a PROXY v1 header (real client IP for Xray). */
  private pipe(sock: net.Socket, head: Buffer, route: GatewayRoute) {
    const st = this.stat(route.protocol);
    st.active++;
    st.total++;
    const upstream = net.connect({ host: '127.0.0.1', port: route.port, allowHalfOpen: true });
    let tunnelId = '';
    const relay = this.beginRelay(sock, upstream, st, () => {
      st.active--;
      if (tunnelId) this.untrack(tunnelId);
    });
    tunnelId = this.track((sock.remoteAddress || '').replace(/^::ffff:/, ''), route.protocol, route.tag, relay.forceClose).id;
    upstream.on('connect', () => {
      upstream.setNoDelay(true);
      upstream.setKeepAlive(true, TCP_KEEPALIVE_MS);
      sock.setNoDelay(true);
      sock.setKeepAlive(true, TCP_KEEPALIVE_MS);
      const ip = (sock.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
      const v6 = ip.includes(':');
      upstream.write(`PROXY ${v6 ? 'TCP6' : 'TCP4'} ${ip} ${v6 ? '::1' : '127.0.0.1'} ${sock.remotePort || 0} ${route.port}\r\n`);
      upstream.write(head);
      st.in += head.length;
      this.bytesIn += head.length;
      relay.start();
    });
  }

  // ---------------------------------------------------------------- gRPC (h2c) reverse proxy
  private h2: http2.Http2Server | null = null;
  private h2Port = 0;
  private h2Peers = new Map<number, string>();
  private h2Tunnels = new Map<number, string>();
  private h2Sessions = new Set<http2.Http2Session>();
  /** Test/diagnostic hook: entries in the h2c port → client-IP map (must return to 0 when connections close). */
  h2PeerCount() {
    return this.h2Peers.size;
  }
  private h2Up = new Map<number, http2.ClientHttp2Session>();

  /** PING an h2 session on a cadence; a missed ack deadline means a dead peer, so destroy the session
   *  (its streams then close and error propagation terminates the other side instead of hanging). */
  private watchH2Session(session: http2.Http2Session | http2.ClientHttp2Session) {
    const ms = this.d.h2PingMs ?? H2_PING_MS;
    if (!ms || ms <= 0) return;
    let deadline: NodeJS.Timeout | null = null;
    const cleanup = () => {
      clearInterval(timer);
      if (deadline) clearTimeout(deadline);
    };
    const timer = setInterval(() => {
      if (session.closed || session.destroyed) return cleanup();
      let acked = false;
      try {
        session.ping((err) => {
          acked = true;
          if (deadline) clearTimeout(deadline);
          deadline = null;
          if (err && !session.destroyed) session.destroy();
        });
      } catch {
        session.destroy();
        return;
      }
      deadline = setTimeout(() => {
        if (!acked && !session.destroyed) session.destroy();
      }, ms);
      deadline.unref();
    }, ms);
    timer.unref();
    session.once('close', cleanup);
  }

  /** Node's HTTP/2 server reads the socket handle directly (pre-read bytes cannot be unshifted), so cleartext
   *  HTTP/2 goes through a loopback h2c listener; the client IP is kept in a port → IP map for X-Forwarded-For. */
  private toH2(sock: net.Socket, head: Buffer) {
    const st = this.stat('grpc');
    const up = net.connect({ host: '127.0.0.1', port: this.h2Port, allowHalfOpen: true });
    const ip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    // remember the port: a destroyed socket no longer reports localPort, which leaked one map entry per gRPC connection
    let localPort = 0;
    let tunnelId = '';
    const cleanupPeer = () => {
      if (localPort && this.h2Tunnels.get(localPort) === tunnelId) {
        this.h2Peers.delete(localPort);
        this.h2Tunnels.delete(localPort);
      }
    };
    const relay = this.beginRelay(sock, up, { in: 0, out: 0 }, () => {
      // per-protocol bytes/active are counted per stream below; global bytes are counted by the relay
      cleanupPeer();
      if (tunnelId) this.untrack(tunnelId);
    });
    // one h2 TCP connection carries every stream of one client device; the protocol is filled from the first stream
    tunnelId = this.track(ip, '', '', relay.forceClose).id;
    up.once('close', cleanupPeer);
    up.on('connect', () => {
      up.setNoDelay(true);
      up.setKeepAlive(true, TCP_KEEPALIVE_MS);
      localPort = up.localPort ?? 0;
      if (localPort) {
        this.h2Peers.set(localPort, ip);
        this.h2Tunnels.set(localPort, tunnelId);
      }
      up.write(head);
      this.bytesIn += head.length;
      st.in += head.length;
      relay.start();
    });
  }

  private upstreamSession(port: number): http2.ClientHttp2Session {
    let s = this.h2Up.get(port);
    if (!s || s.closed || s.destroyed) {
      s = http2.connect(`http://127.0.0.1:${port}`, { settings: { initialWindowSize: H2_STREAM_WINDOW } });
      s.once('connect', () => {
        try {
          s!.setLocalWindowSize(H2_SESSION_WINDOW);
          s!.socket?.setNoDelay(true);
          s!.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS);
        } catch {
          /* closed */
        }
      });
      const forget = () => {
        if (this.h2Up.get(port) === s) this.h2Up.delete(port);
      };
      s.on('error', forget);
      s.on('close', forget);
      s.on('goaway', () => {
        // no new streams on this session: forget it so the next request dials fresh, let in-flight streams finish
        forget();
        try {
          s!.close();
        } catch {
          /* closed */
        }
      });
      this.watchH2Session(s);
      this.h2Up.set(port, s);
    }
    return s;
  }

  private async startH2(): Promise<void> {
    // Large HTTP/2 flow-control windows: Node's default (64 KiB per stream and per connection) caps a gRPC stream at
    // one window per round trip, measured 2-3 MB/s upload through the gateway before this.
    // allowHalfOpen is honoured by the underlying net.Server but missing from the http2 option types
    const srvOpts: http2.ServerOptions & { allowHalfOpen: boolean } = {
      maxSessionMemory: 64,
      allowHalfOpen: true,
      settings: { initialWindowSize: H2_STREAM_WINDOW }
    };
    const srv = http2.createServer(srvOpts);
    srv.on('session', (ss) => {
      this.h2Sessions.add(ss);
      ss.once('close', () => this.h2Sessions.delete(ss));
      try {
        ss.setLocalWindowSize(H2_SESSION_WINDOW);
        ss.socket?.setNoDelay(true);
        ss.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS);
      } catch {
        /* closed */
      }
      this.watchH2Session(ss);
    });
    srv.on('stream', (stream, headers) => {
      const path = String(headers[':path'] || '/');
      const svc = '/' + (path.split('/')[1] || '');
      const route = this.d.routes().get(svc);
      if (!route || route.kind !== 'grpc') {
        stream.respond({ ':status': 404 });
        return stream.end();
      }
      const st = this.stat(route.protocol);
      st.active++;
      st.total++;
      const fwd: http2.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(headers)) if (!k.startsWith(':') && k !== 'x-forwarded-for' && v !== undefined) fwd[k] = v;
      fwd[':method'] = headers[':method'];
      fwd[':path'] = path;
      const peerPort = stream.session?.socket?.remotePort ?? -1;
      const peer = this.h2Peers.get(peerPort);
      if (peer) fwd['x-forwarded-for'] = peer;
      // the h2 TCP connection is one client session: label it from the first stream that routes
      const tunnel = this.tunnels.get(this.h2Tunnels.get(peerPort) ?? '');
      if (tunnel && !tunnel.protocol) {
        tunnel.protocol = route.protocol;
        tunnel.inboundTag = route.tag;
      }
      let accounted = false;
      const account = () => {
        if (!accounted) {
          accounted = true;
          st.active--;
        }
      };
      let req: http2.ClientHttp2Stream;
      try {
        req = this.upstreamSession(route.port).request(fwd, { endStream: false });
      } catch {
        account();
        try {
          stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '14', 'grpc-message': 'upstream unavailable' });
          stream.end();
        } catch {
          /* closed */
        }
        return;
      }
      // gRPC status is never fabricated: real upstream trailers win, then a trailers-only status from the
      // response headers, and anything else (broken tunnel, clean close with no status) is UNAVAILABLE (14).
      let trailers: http2.IncomingHttpHeaders | null = null;
      let pendingGrpc: Record<string, string> | null = null;
      let upstreamEnded = false;
      let upstreamFailed = false;
      let responded = false;
      const endClient = () => {
        if (stream.destroyed || stream.closed || stream.writableEnded) return;
        try {
          if (!responded) {
            responded = true;
            stream.respond({
              ':status': 200,
              'content-type': 'application/grpc',
              ...(pendingGrpc ?? { 'grpc-status': '14', 'grpc-message': 'upstream unavailable' })
            });
          }
          stream.end(); // triggers wantTrailers when headers went out with waitForTrailers
        } catch {
          /* closed */
        }
      };
      const failUpstream = (message: string) => {
        if (upstreamEnded || upstreamFailed) return;
        upstreamFailed = true;
        pendingGrpc = { 'grpc-status': '14', 'grpc-message': message };
        endClient();
      };
      stream.on('wantTrailers', () => {
        const t: http2.OutgoingHttpHeaders = {};
        const src = trailers ?? pendingGrpc ?? { 'grpc-status': '14', 'grpc-message': 'upstream closed without grpc-status' };
        for (const [k, v] of Object.entries(src)) if (!k.startsWith(':')) t[k] = v;
        try {
          stream.sendTrailers(t);
        } catch {
          /* closed */
        }
      });
      req.on('response', (h) => {
        const out: http2.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(h)) {
          if (k === 'grpc-status' || k === 'grpc-message') {
            // trailers-only response: hold the status for the trailers instead of echoing it in headers
            pendingGrpc = { ...(pendingGrpc ?? {}), [k]: String(v) };
          } else if (k === ':status' || !k.startsWith(':')) out[k] = v;
        }
        if (stream.destroyed || stream.closed) return;
        try {
          responded = true;
          stream.respond(out, { waitForTrailers: true });
        } catch {
          /* closed */
        }
      });
      req.on('trailers', (t) => (trailers = t));
      stream.on('data', (d: Buffer) => {
        st.in += d.length;
        if (!req.destroyed && !req.writableEnded && !req.write(d)) stream.pause();
      });
      req.on('drain', () => stream.resume());
      stream.on('end', () => {
        if (!req.destroyed && !req.writableEnded) req.end();
      });
      req.on('data', (d: Buffer) => {
        st.out += d.length;
        if (!stream.destroyed && !stream.writableEnded && !stream.write(d)) req.pause();
      });
      stream.on('drain', () => req.resume());
      req.on('end', () => {
        upstreamEnded = true;
        endClient();
      });
      req.on('error', () => failUpstream('upstream error'));
      req.on('close', () => {
        // clean END_STREAM arrives as 'end' first; a close without it (reset, GOAWAY, dead session) is a failure
        if (!upstreamEnded) failUpstream('upstream closed');
        account();
      });
      stream.on('close', () => {
        account();
        if (!req.destroyed && !upstreamEnded) {
          try {
            req.close(http2.constants.NGHTTP2_CANCEL);
          } catch {
            /* closed */
          }
        }
      });
      stream.on('error', () => undefined);
    });
    srv.on('sessionError', () => undefined);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    this.h2 = srv;
    this.h2Port = (srv.address() as net.AddressInfo).port;
  }

  private onUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    let p = (req.url || '/').split('?')[0];
    const base = this.d.basePath;
    if (base && (p === base || p.startsWith(base + '/'))) p = p.slice(base.length) || '/';
    if (p === WS_CHECK_PATH) return this.wsCheck(req, socket);
    const route = this.d.routes().get(p);
    if (!route || route.kind !== 'upgrade') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    // the HTTP server socket would auto-close its write side on client FIN, truncating the upstream tail
    socket.allowHalfOpen = true;
    const st = this.stat(route.protocol);
    st.active++;
    st.total++;
    const upstream = net.connect({ host: '127.0.0.1', port: route.port, allowHalfOpen: true });
    let tunnelId = '';
    const relay = this.beginRelay(socket, upstream, st, () => {
      st.active--;
      if (tunnelId) this.untrack(tunnelId);
    });
    tunnelId = this.track(clientIpOf(socket, req.headers), route.protocol, route.tag, relay.forceClose).id;
    upstream.on('connect', () => {
      upstream.setNoDelay(true);
      upstream.setKeepAlive(true, TCP_KEEPALIVE_MS);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
      const clientIp = clientIpOf(socket, req.headers);
      const lines = [`GET ${p} HTTP/1.1`];
      const raw = req.rawHeaders;
      for (let i = 0; i < raw.length; i += 2) {
        if (/^x-forwarded-for$/i.test(raw[i])) continue;
        lines.push(`${raw[i]}: ${raw[i + 1]}`);
      }
      lines.push(`X-Forwarded-For: ${clientIp}`);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) {
        upstream.write(head);
        st.in += head.length;
        this.bytesIn += head.length;
      }
      relay.start();
    });
  }

  /** Minimal WebSocket handshake + one text frame, so the public connectivity check can prove WS passes the host. */
  private wsCheck(req: http.IncomingMessage, socket: net.Socket) {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const msg = Buffer.from('arshia-ws-ok');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
    socket.end(Buffer.from([0x88, 0]));
  }
}
