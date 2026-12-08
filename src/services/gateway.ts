import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { looksLikeHttp } from '../adapters/mtproto/obfs.js';

export const WS_CHECK_PATH = '/.well-known/arshia-ws-check';

export interface GatewayDeps {
  httpServer: http.Server;
  basePath: string;
  routes(): Map<string, { port: number; tag: string; protocol: string }>;
  mtproto(sock: net.Socket, head: Buffer): void;
  mtprotoEnabled(): boolean;
}

/**
 * Single public TCP port, three kinds of traffic:
 *  - HTTP (panel, API, subscriptions)                → Fastify's http.Server
 *  - HTTP Upgrade on a transport path (WS/HTTPUpgrade) → raw TCP pipe to the matching loopback Xray inbound
 *  - anything that is not HTTP (MTProto obfuscated2)  → the MTProto adapter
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
  }

  listen(port: number, host: string): Promise<number> {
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

  close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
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

  private onConnection(sock: net.Socket) {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => sock.destroy(), 15000);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4) return;
      const http = looksLikeHttp(buf);
      if (!http && buf.length < 64) return; // non-HTTP: wait for the full 64-byte MTProto header
      {
        clearTimeout(timer);
        sock.off('data', onData);
        sock.pause();
        if (http) {
          sock.unshift(buf);
          this.d.httpServer.emit('connection', sock);
          sock.resume();
        } else if (this.d.mtprotoEnabled()) {
          this.d.mtproto(sock, buf);
        } else {
          sock.destroy();
        }
      }
    };
    sock.on('data', onData);
    sock.on('error', () => clearTimeout(timer));
    sock.on('close', () => clearTimeout(timer));
  }

  private onUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    let p = (req.url || '/').split('?')[0];
    const base = this.d.basePath;
    if (base && (p === base || p.startsWith(base + '/'))) p = p.slice(base.length) || '/';
    if (p === WS_CHECK_PATH) return this.wsCheck(req, socket);
    const route = this.d.routes().get(p);
    if (!route) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const st = this.perProtocol.get(route.protocol) ?? { in: 0, out: 0, active: 0, total: 0 };
    this.perProtocol.set(route.protocol, st);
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
    upstream.on('connect', () => {
      upstream.setNoDelay(true);
      socket.setNoDelay(true);
      const clientIp = String(req.headers['cf-connecting-ip'] || '') || (socket.remoteAddress || '').replace(/^::ffff:/, '');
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
