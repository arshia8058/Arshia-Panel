import net from 'node:net';
import http from 'node:http';
import http2 from 'node:http2';
import crypto from 'node:crypto';
import { looksLikeHttp } from '../adapters/mtproto/obfs.js';
import type { GatewayRoute } from '../adapters/xray/service.js';

const H2_PREFACE = 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n';
const H2_STREAM_WINDOW = 4 << 20;
const H2_SESSION_WINDOW = 16 << 20;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer', 'proxy-authorization']);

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

/** Peers whose X-Forwarded-For / CF-Connecting-IP header may be believed. */
function trustedPeer(ip: string): boolean {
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
 * SNI routing for a TLS ClientHello on the panel port. An exact match wins; an unknown name is handed to a
 * REALITY route (it borrows a real site's handshake) and never to a raw-TLS route, whose certificate would not
 * match the name the client asked for. Exported for tests.
 */
export function pickSniRoute<T extends { sni?: string; realityFallback?: boolean }>(routes: T[], sni: string | null | undefined): T | undefined {
  const name = (sni || '').toLowerCase();
  return routes.find((r) => (r.sni || '').toLowerCase() === name) ?? routes.find((r) => r.realityFallback);
}

export interface GatewayDeps {
  httpServer: http.Server;
  basePath: string;
  routes(): Map<string, GatewayRoute>;
  mtproto(sock: net.Socket, head: Buffer): void;
  mtprotoEnabled(): boolean;
}

/**
 * Single public TCP port, decided from the first bytes of each connection:
 *  - TLS ClientHello                                  → REALITY inbound chosen by SNI (whole connection, PROXY v1 header)
 *  - HTTP/2 prior-knowledge preface (gRPC, cleartext)  → internal h2c proxy, streams routed by gRPC service name
 *  - HTTP/1 request for an XHTTP path                  → that XHTTP inbound (whole connection, PROXY v1 header)
 *  - other HTTP (panel, API, subscriptions)            → Fastify's http.Server; an Upgrade on a WS/HTTPUpgrade
 *                                                        path is piped to the matching loopback Xray inbound
 *  - anything else (MTProto obfuscated2)               → the MTProto adapter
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
    d.httpServer.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket as net.Socket, head));
    // XHTTP requests that arrive on a shared (reverse-proxy) connection are proxied one request at a time,
    // ahead of the panel's own request handler.
    const panel = d.httpServer.listeners('request') as Array<(req: http.IncomingMessage, res: http.ServerResponse) => void>;
    d.httpServer.removeAllListeners('request');
    d.httpServer.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const r = this.xhttpRoute(`${req.method} ${req.url} HTTP/1.1`);
      if (r) return this.proxyXhttp(req, res, r);
      for (const l of panel) l.call(d.httpServer, req, res);
    });
  }

  /** Proxies one XHTTP request that arrived on a reverse proxy's shared keep-alive connection (HTTPS edge / CDN) to the
   *  XHTTP inbound: a fresh loopback connection per request (with a PROXY v1 header carrying the real client IP), no
   *  buffering, backpressure both ways, no idle timeouts (packet-up GETs and stream-up POSTs live for minutes). */
  private proxyXhttp(req: http.IncomingMessage, res: http.ServerResponse, route: GatewayRoute) {
    const st = this.stat(route.protocol);
    st.total++;
    st.active++;
    try {
      req.socket.setTimeout(0);
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true, 15000);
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
      createConnection: () => {
        const s = net.connect({ host: '127.0.0.1', port: route.port });
        const ip = net.isIP(client) ? client : '127.0.0.1';
        const v6 = ip.includes(':');
        s.write(`PROXY ${v6 ? 'TCP6' : 'TCP4'} ${ip} ${v6 ? '::1' : '127.0.0.1'} ${req.socket.remotePort || 0} ${route.port}\r\n`);
        s.setNoDelay(true);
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
    res.on('close', () => {
      end();
      if (!res.writableFinished) up.destroy();
    });
  }

  async listen(port: number, host: string): Promise<number> {
    await this.startH2();
    return new Promise((resolve, reject) => {
      const s = net.createServer({ pauseOnConnect: false }, (sock) => this.onConnection(sock));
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
    for (const s of this.h2Up.values()) s.destroy();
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
    let buf: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => sock.destroy(), 15000);
    const finish = () => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.pause();
    };
    const onData = (d: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (buf.length < 5) return;
      // TLS ClientHello → the inbound that owns this SNI (wait for the whole record: post-quantum key shares
      // make it larger than one segment). REALITY and raw TLS both live here: an exact SNI match wins; an unknown
      // SNI goes to a REALITY route (it borrows a real site's handshake) and is never handed to the raw-TLS
      // inbound, whose certificate would not match the name the client asked for.
      if (buf[0] === 0x16 && buf[1] === 0x03) {
        const need = 5 + buf.readUInt16BE(3);
        if (buf.length < need && buf.length < 16 * 1024) return;
        const routes = [...this.d.routes().values()].filter((r) => r.sni);
        if (routes.length) {
          const sni = clientHelloSni(buf);
          const r = pickSniRoute(routes, sni);
          if (r) {
            finish();
            return this.pipe(sock, buf, r);
          }
          // no inbound owns this SNI and no REALITY route can absorb it: drop it instead of leaking a mismatch
        }
      }
      const http = looksLikeHttp(buf);
      if (http) {
        // HTTP/2 prior knowledge (gRPC without TLS)
        if (buf.subarray(0, 3).toString('latin1') === 'PRI') {
          if (buf.length < H2_PREFACE.length) return;
          finish();
          return this.toH2(sock, buf);
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0 && buf.length < 8192) return;
        const xh = this.xhttpRoute(buf.subarray(0, nl < 0 ? buf.length : nl).toString('latin1'));
        if (xh) {
          // A connection from a reverse proxy (X-Forwarded-*) may carry many clients' requests: those go through the
          // per-request XHTTP proxy below. A direct client's connection is piped whole (fastest, PROXY header).
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0 && buf.length < 16384) return;
          finish();
          const head = buf.subarray(0, end < 0 ? buf.length : end).toString('latin1');
          if (!/\r\nx-forwarded-(for|proto|host):/i.test(head)) return this.pipe(sock, buf, xh);
        } else finish();
        sock.unshift(buf);
        this.d.httpServer.emit('connection', sock);
        sock.resume();
        return;
      }
      if (buf.length < 64) return; // non-HTTP: wait for the full 64-byte MTProto header
      finish();
      if (this.d.mtprotoEnabled()) this.d.mtproto(sock, buf);
      else sock.destroy();
    };
    sock.on('data', onData);
    sock.on('error', () => clearTimeout(timer));
    sock.on('close', () => clearTimeout(timer));
  }

  /** XHTTP inbound whose path prefixes the request target of an HTTP/1 request line. */
  private xhttpRoute(line: string): GatewayRoute | null {
    const target = line.split(' ')[1] || '';
    if (!target.startsWith('/')) return null;
    const p = target.split('?')[0];
    for (const [path, r] of this.d.routes()) {
      if (r.kind !== 'pipe' || r.sni) continue;
      const full = this.d.basePath + path;
      if (p === full || p.startsWith(full.endsWith('/') ? full : full + '/')) return r;
    }
    return null;
  }

  private stat(protocol: string) {
    const st = this.perProtocol.get(protocol) ?? { in: 0, out: 0, active: 0, total: 0 };
    this.perProtocol.set(protocol, st);
    return st;
  }

  /** Whole-connection pipe to a loopback Xray inbound, prefixed with a PROXY v1 header (real client IP for Xray). */
  private pipe(sock: net.Socket, head: Buffer, route: GatewayRoute) {
    const st = this.stat(route.protocol);
    st.active++;
    st.total++;
    const upstream = net.connect({ host: '127.0.0.1', port: route.port });
    let closed = false;
    let tunnelId = '';
    const done = () => {
      if (closed) return;
      closed = true;
      st.active--;
      if (tunnelId) this.untrack(tunnelId);
      sock.destroy();
      upstream.destroy();
    };
    tunnelId = this.track((sock.remoteAddress || '').replace(/^::ffff:/, ''), route.protocol, route.tag, done).id;
    upstream.on('connect', () => {
      upstream.setNoDelay(true);
      sock.setNoDelay(true);
      const ip = (sock.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
      const v6 = ip.includes(':');
      upstream.write(`PROXY ${v6 ? 'TCP6' : 'TCP4'} ${ip} ${v6 ? '::1' : '127.0.0.1'} ${sock.remotePort || 0} ${route.port}\r\n`);
      upstream.write(head);
      st.in += head.length;
      this.bytesIn += head.length;
      this.relay(sock, upstream, st);
    });
    upstream.on('error', done);
    upstream.on('close', done);
    sock.on('error', done);
    sock.on('close', done);
  }

  private relay(client: net.Socket, upstream: net.Socket, st: { in: number; out: number }) {
    client.on('data', (d: Buffer) => {
      st.in += d.length;
      this.bytesIn += d.length;
      if (!upstream.write(d)) client.pause();
    });
    upstream.on('drain', () => client.resume());
    upstream.on('data', (d: Buffer) => {
      st.out += d.length;
      this.bytesOut += d.length;
      if (!client.write(d)) upstream.pause();
    });
    client.on('drain', () => upstream.resume());
    client.resume();
  }

  // ---------------------------------------------------------------- gRPC (h2c) reverse proxy
  private h2: http2.Http2Server | null = null;
  private h2Port = 0;
  private h2Peers = new Map<number, string>();
  private h2Tunnels = new Map<number, string>();
  /** Test/diagnostic hook: entries in the h2c port → client-IP map (must return to 0 when connections close). */
  h2PeerCount() {
    return this.h2Peers.size;
  }
  private h2Up = new Map<number, http2.ClientHttp2Session>();

  /** Node's HTTP/2 server reads the socket handle directly (pre-read bytes cannot be unshifted), so cleartext
   *  HTTP/2 goes through a loopback h2c listener; the client IP is kept in a port → IP map for X-Forwarded-For. */
  private toH2(sock: net.Socket, head: Buffer) {
    const st = this.stat('grpc');
    const up = net.connect({ host: '127.0.0.1', port: this.h2Port });
    const ip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    let closed = false;
    // remember the port: a destroyed socket no longer reports localPort, which leaked one map entry per gRPC connection
    let localPort = 0;
    let tunnelId = '';
    const done = () => {
      if (closed) return;
      closed = true;
      if (localPort && this.h2Peers.get(localPort) === ip) {
        this.h2Peers.delete(localPort);
        this.h2Tunnels.delete(localPort);
      }
      if (tunnelId) this.untrack(tunnelId);
      sock.destroy();
      up.destroy();
    };
    // one h2 TCP connection carries every stream of one client device; the protocol is filled from the first stream
    tunnelId = this.track(ip, '', '', done).id;
    up.on('connect', () => {
      localPort = up.localPort ?? 0;
      if (localPort) {
        this.h2Peers.set(localPort, ip);
        this.h2Tunnels.set(localPort, tunnelId);
      }
      up.write(head);
      this.bytesIn += head.length;
      st.in += head.length;
      this.relay(sock, up, { in: 0, out: 0 }); // per-protocol bytes are counted per stream below
    });
    up.on('error', done);
    up.on('close', done);
    sock.on('error', done);
    sock.on('close', done);
  }

  private upstreamSession(port: number): http2.ClientHttp2Session {
    let s = this.h2Up.get(port);
    if (!s || s.closed || s.destroyed) {
      s = http2.connect(`http://127.0.0.1:${port}`, { settings: { initialWindowSize: H2_STREAM_WINDOW } });
      s.once('connect', () => {
        try {
          s!.setLocalWindowSize(H2_SESSION_WINDOW);
        } catch {
          /* closed */
        }
      });
      s.on('error', () => undefined);
      s.on('close', () => this.h2Up.get(port) === s && this.h2Up.delete(port));
      this.h2Up.set(port, s);
    }
    return s;
  }

  private async startH2(): Promise<void> {
    // Large HTTP/2 flow-control windows: Node's default (64 KiB per stream and per connection) caps a gRPC stream at
    // one window per round trip, measured 2-3 MB/s upload through the gateway before this.
    const srv = http2.createServer({ maxSessionMemory: 64, settings: { initialWindowSize: H2_STREAM_WINDOW } });
    srv.on('session', (ss) => {
      try {
        ss.setLocalWindowSize(H2_SESSION_WINDOW);
      } catch {
        /* closed */
      }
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
      let req: http2.ClientHttp2Stream;
      try {
        req = this.upstreamSession(route.port).request(fwd, { endStream: false });
      } catch {
        st.active--;
        stream.respond({ ':status': 502 });
        return stream.end();
      }
      let trailers: http2.IncomingHttpHeaders | null = null;
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        st.active--;
      };
      req.on('response', (h) => {
        const out: http2.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(h)) if (k === ':status' || !k.startsWith(':')) out[k] = v;
        if (!stream.destroyed) stream.respond(out, { waitForTrailers: true });
      });
      req.on('trailers', (t) => (trailers = t));
      stream.on('wantTrailers', () => {
        const t: http2.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(trailers ?? { 'grpc-status': '0' })) if (!k.startsWith(':')) t[k] = v;
        try {
          stream.sendTrailers(t);
        } catch {
          /* closed */
        }
      });
      stream.on('data', (d: Buffer) => {
        st.in += d.length;
        if (!req.write(d)) stream.pause();
      });
      req.on('drain', () => stream.resume());
      stream.on('end', () => req.end());
      req.on('data', (d: Buffer) => {
        st.out += d.length;
        if (!stream.write(d)) req.pause();
      });
      stream.on('drain', () => req.resume());
      req.on('end', () => {
        if (!stream.destroyed) stream.end();
      });
      req.on('close', () => {
        end();
        if (!stream.destroyed && !stream.headersSent) stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      });
      stream.on('close', () => {
        end();
        if (!req.destroyed) req.close();
      });
      req.on('error', () => undefined);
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
    const st = this.stat(route.protocol);
    const upstream = net.connect({ host: '127.0.0.1', port: route.port });
    st.active++;
    st.total++;
    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      st.active--;
      socket.destroy();
      upstream.destroy();
    };
    let upgradeTunnel = '';
    const upgradeDone = done;
    const removeUpgradeTunnel = () => {
      if (upgradeTunnel) this.untrack(upgradeTunnel);
    };
    upgradeTunnel = this.track(clientIpOf(socket, req.headers), route.protocol, route.tag, () => upgradeDone()).id;
    socket.once('close', removeUpgradeTunnel);
    upstream.on('connect', () => {
      upstream.setNoDelay(true);
      socket.setNoDelay(true);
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
      socket.on('data', (d: Buffer) => {
        st.in += d.length;
        this.bytesIn += d.length;
        if (!upstream.write(d)) socket.pause();
      });
      upstream.on('drain', () => socket.resume());
      upstream.on('data', (d: Buffer) => {
        st.out += d.length;
        this.bytesOut += d.length;
        if (!socket.write(d)) upstream.pause();
      });
      socket.on('drain', () => upstream.resume());
    });
    upstream.on('error', done);
    upstream.on('close', done);
    socket.on('error', done);
    socket.on('close', done);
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
