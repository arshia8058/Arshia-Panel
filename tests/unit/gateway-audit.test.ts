import { describe, expect, it } from 'vitest';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { Gateway, clientHelloSni, pickSniRoute } from '../../src/services/gateway.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal TLS ClientHello record carrying one SNI, enough for the gateway sniffer. */
function clientHello(sni: string): Buffer {
  const name = Buffer.from(sni, 'latin1');
  const sniExt = Buffer.alloc(9 + name.length);
  sniExt.writeUInt16BE(0, 0); // extension type server_name
  sniExt.writeUInt16BE(5 + name.length, 2);
  sniExt.writeUInt16BE(3 + name.length, 4); // server_name_list length
  sniExt[6] = 0; // host_name
  sniExt.writeUInt16BE(name.length, 7);
  name.copy(sniExt, 9);
  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]),
    Buffer.alloc(32, 7), // random
    Buffer.from([0]), // session id
    Buffer.from([0, 2, 0x13, 0x01]), // cipher suites
    Buffer.from([1, 0]), // compression
    Buffer.from([sniExt.length >> 8, sniExt.length & 0xff]),
    sniExt
  ]);
  const hs = Buffer.alloc(4 + body.length);
  hs[0] = 0x01;
  hs.writeUIntBE(body.length, 1, 3);
  body.copy(hs, 4);
  const rec = Buffer.alloc(5 + hs.length);
  rec[0] = 0x16;
  rec[1] = 0x03;
  rec[2] = 0x01;
  rec.writeUInt16BE(hs.length, 3);
  hs.copy(rec, 5);
  return rec;
}

interface Harness {
  gw: Gateway;
  port: number;
  mtprotoCalls: () => number;
  close(): Promise<void>;
}

async function harness(routes: Map<string, any>, opts: { mtprotoEnabled?: boolean; deps?: Record<string, unknown> } = {}): Promise<Harness> {
  const httpServer = http.createServer((_q, s) => s.end('panel'));
  let mt = 0;
  const gw = new Gateway({
    httpServer,
    basePath: '',
    routes: () => routes,
    mtproto: (s) => {
      mt++;
      s.destroy();
    },
    mtprotoEnabled: () => !!opts.mtprotoEnabled,
    ...(opts.deps as any)
  } as any);
  const port = await gw.listen(0, '127.0.0.1');
  return {
    gw,
    port,
    mtprotoCalls: () => mt,
    close: async () => {
      await gw.close();
      httpServer.closeAllConnections?.();
      httpServer.close();
    }
  };
}

async function tcpServer(onSock: (s: net.Socket) => void, opts: net.ServerOpts = {}): Promise<{ srv: net.Server; port: number }> {
  const srv = net.createServer(opts, onSock);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, port: (srv.address() as net.AddressInfo).port };
}

function collect(sock: net.Socket, timeoutMs = 3000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const t = setTimeout(() => reject(new Error(`timeout, got ${Buffer.concat(chunks).length} bytes: ${Buffer.concat(chunks).toString('latin1').slice(0, 200)}`)), timeoutMs);
    sock.on('data', (d) => chunks.push(d));
    sock.on('error', () => undefined);
    sock.on('close', () => {
      clearTimeout(t);
      resolve(Buffer.concat(chunks));
    });
  });
}

/** Read one HTTP/1.1 response (content-length framed) from a raw socket, leaving the socket open. */
function readHttpResponse(sock: net.Socket, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout reading response, got: ${buf.toString('latin1').slice(0, 200)}`));
    }, timeoutMs);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const headEnd = buf.indexOf('\r\n\r\n');
      if (headEnd < 0) return;
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, headEnd).toString('latin1'));
      const need = headEnd + 4 + (m ? Number(m[1]) : 0);
      if (buf.length >= need) {
        cleanup();
        resolve(buf.subarray(0, need).toString('latin1'));
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`socket closed before full response, got: ${buf.toString('latin1').slice(0, 200)}`));
    };
    const cleanup = () => {
      clearTimeout(t);
      sock.off('data', onData);
      sock.off('close', onClose);
    };
    sock.on('data', onData);
    sock.on('close', onClose);
  });
}

describe('gateway half-close (audit 1)', () => {
  it('client FIN after ClientHello does not truncate the upstream tail (SNI pipe)', async () => {
    let upstreamSaw = Buffer.alloc(0);
    const up = await tcpServer(
      (s) => {
        s.on('data', (d) => (upstreamSaw = Buffer.concat([upstreamSaw, d])));
        s.on('end', () => s.end('TAIL-BYTES'));
        s.on('error', () => undefined);
      },
      { allowHalfOpen: true }
    );
    const routes = new Map<string, any>([['sni:example.com', { kind: 'pipe', protocol: 'vless', tag: 'r1', port: up.port, sni: 'example.com', realityFallback: true }]]);
    const h = await harness(routes);
    try {
      const hello = clientHello('example.com');
      expect(clientHelloSni(hello)).toBe('example.com');
      const c = net.connect(h.port, '127.0.0.1');
      const got = collect(c);
      c.end(hello); // request bytes + FIN: the tail must still arrive
      expect((await got).toString('latin1')).toContain('TAIL-BYTES');
      expect(upstreamSaw.toString('latin1')).toContain('PROXY TCP4 127.0.0.1');
      for (let i = 0; i < 40 && h.gw.activeTunnels() > 0; i++) await wait(25);
      expect(h.gw.activeTunnels()).toBe(0);
    } finally {
      await h.close();
      up.srv.close();
    }
  });

  it('upstream FIN after a large tail does not truncate queued bytes to a slow client', async () => {
    const tail = Buffer.alloc(1024 * 1024, 0x61);
    const up = await tcpServer((s) => {
      s.on('data', () => undefined);
      s.on('error', () => undefined);
      // send the whole tail then FIN as soon as the PROXY header + hello arrive
      s.once('data', () => s.end(tail));
    });
    const routes = new Map<string, any>([['sni:example.com', { kind: 'pipe', protocol: 'vless', tag: 'r1', port: up.port, sni: 'example.com', realityFallback: true }]]);
    const h = await harness(routes);
    try {
      const c = net.connect(h.port, '127.0.0.1');
      c.pause(); // slow reader: bytes queue inside the gateway
      c.write(clientHello('example.com'));
      await wait(300);
      const got = collect(c, 5000);
      c.resume();
      const data = await got;
      expect(data.length).toBe(tail.length);
      expect(data.equals(tail)).toBe(true);
    } finally {
      await h.close();
      up.srv.close();
    }
  });

  it('client FIN after a WS upgrade does not truncate the upstream tail', async () => {
    const up = await tcpServer(
      (s) => {
        let buf = Buffer.alloc(0);
        s.on('data', (d) => {
          buf = Buffer.concat([buf, d]);
          if (buf.includes('\r\n\r\n') && !s.writableEnded) s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nHELLO');
        });
        s.on('end', () => s.end('WS-TAIL'));
        s.on('error', () => undefined);
      },
      { allowHalfOpen: true }
    );
    const routes = new Map<string, any>([['/ws', { kind: 'upgrade', protocol: 'vless', tag: 'w1', port: up.port }]]);
    const h = await harness(routes);
    try {
      const c = net.connect(h.port, '127.0.0.1');
      const got = collect(c);
      c.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      await wait(200);
      c.end(); // FIN after the upgrade: upstream tail must still be delivered
      const data = (await got).toString('latin1');
      expect(data).toContain('HELLO');
      expect(data).toContain('WS-TAIL');
    } finally {
      await h.close();
      up.srv.close();
    }
  });
});

describe('gateway XHTTP shared edge (audit 2)', () => {
  /** HTTP upstream behind a PROXY-v1 stripper, like an Xray inbound with acceptProxyProtocol. */
  async function proxyHttpUpstream(handler: http.RequestListener) {
    const inner = http.createServer(handler);
    let conns = 0;
    const srv = net.createServer((s) => {
      conns++;
      s.on('error', () => undefined);
      let buf = Buffer.alloc(0);
      const onData = (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        s.off('data', onData);
        const rest = buf.subarray(nl + 2);
        if (rest.length) s.unshift(rest);
        inner.emit('connection', s);
        s.resume();
      };
      s.on('data', onData);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return {
      srv,
      port: (srv.address() as net.AddressInfo).port,
      conns: () => conns,
      close: () => {
        inner.closeAllConnections?.();
        inner.close();
        srv.close();
      }
    };
  }

  async function xhttpUpstream() {
    let reqs = 0;
    const up = await proxyHttpUpstream((req, res) => {
      reqs++;
      const n = reqs;
      req.resume();
      req.on('end', () => {
        const body = `resp-${n}:${req.url}`;
        res.writeHead(200, { 'content-length': Buffer.byteLength(body), connection: 'close' });
        res.end(body);
      });
    });
    return { ...up, reqs: () => reqs };
  }

  it.each([
    ['CF-Connecting-IP only', 'CF-Connecting-IP: 203.0.113.9\r\n'],
    ['X-Real-IP only', 'X-Real-IP: 203.0.113.9\r\n'],
    ['no forwarding headers at all', '']
  ])('subsequent request on the same connection is not lost (%s)', async (_name, extra) => {
    const up = await xhttpUpstream();
    const routes = new Map<string, any>([['/xhttp', { kind: 'pipe', protocol: 'vless', tag: 'x1', port: up.port }]]);
    const h = await harness(routes);
    try {
      const c = net.connect(h.port, '127.0.0.1');
      c.on('error', () => undefined);
      c.write(`GET /xhttp/one HTTP/1.1\r\nHost: x\r\n${extra}\r\n`);
      const r1 = await readHttpResponse(c);
      expect(r1).toContain('resp-1:/xhttp/one');
      // the edge reuses its keep-alive connection for the next request
      c.write(`GET /xhttp/two HTTP/1.1\r\nHost: x\r\n${extra}\r\n`);
      const r2 = await readHttpResponse(c);
      expect(r2).toContain('resp-2:/xhttp/two');
      expect(up.reqs()).toBe(2);
      c.destroy();
    } finally {
      await h.close();
      up.close();
    }
  });

  it('stream-one style bidirectional streaming is not buffered', async () => {
    const up = await proxyHttpUpstream((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      req.on('data', (d) => res.write(Buffer.concat([Buffer.from('echo:'), d])));
      req.on('end', () => res.end());
    });
    const upPort = up.port;
    const routes = new Map<string, any>([['/xhttp', { kind: 'pipe', protocol: 'vless', tag: 'x1', port: upPort }]]);
    const h = await harness(routes);
    try {
      const c = net.connect(h.port, '127.0.0.1');
      c.on('error', () => undefined);
      let buf = '';
      c.on('data', (d) => (buf += d.toString('latin1')));
      c.write('POST /xhttp/stream HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n');
      for (let i = 0; i < 60 && !buf.includes('echo:first'); i++) await wait(25);
      expect(buf).toContain('echo:first'); // response chunk arrived before the request body ended
      c.write('6\r\nsecond\r\n0\r\n\r\n');
      for (let i = 0; i < 60 && !buf.includes('echo:second'); i++) await wait(25);
      expect(buf).toContain('echo:second');
      c.destroy();
    } finally {
      await h.close();
      up.close();
    }
  });
});

describe('gateway TLS / SNI routing (audit 3+4)', () => {
  it('unmatched TLS is dropped explicitly and never falls into MTProto', async () => {
    const up = await tcpServer((s) => s.destroy());
    const routes = new Map<string, any>([['sni:panel.example', { kind: 'pipe', protocol: 'vless', tag: 't1', port: up.port, sni: 'panel.example' }]]);
    const h = await harness(routes, { mtprotoEnabled: true });
    try {
      const c = net.connect(h.port, '127.0.0.1');
      const got = collect(c);
      c.write(Buffer.concat([clientHello('unknown.example'), Buffer.alloc(64, 1)]));
      await got; // socket closed by the gateway
      expect(h.mtprotoCalls()).toBe(0);
    } finally {
      await h.close();
      up.srv.close();
    }
  });

  it('TLS with no SNI routes at all is dropped, not handed to MTProto', async () => {
    const h = await harness(new Map(), { mtprotoEnabled: true });
    try {
      const c = net.connect(h.port, '127.0.0.1');
      const got = collect(c);
      c.write(Buffer.concat([clientHello('anything.example'), Buffer.alloc(64, 1)]));
      await got;
      expect(h.mtprotoCalls()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('pickSniRoute: exact wins, sole REALITY absorbs unknown, ambiguity is refused', () => {
    const a = { sni: 'a.example', realityFallback: true, port: 1, tag: 'a' };
    const b = { sni: 'b.example', realityFallback: true, port: 2, tag: 'b' };
    const raw = { sni: 'panel.example', port: 3, tag: 'raw' };
    expect(pickSniRoute([a, b, raw], 'b.example')).toBe(b);
    expect(pickSniRoute([a, raw], 'unknown.example')).toBe(a); // sole REALITY fallback
    expect(pickSniRoute([a, b], 'unknown.example')).toBeUndefined(); // ambiguous first-match refused
    expect(pickSniRoute([raw], 'unknown.example')).toBeUndefined(); // raw TLS never a fallback
    expect(pickSniRoute([a, { ...a, port: 9, tag: 'a2' }], 'a.example')).toBeUndefined(); // duplicate SNI, distinct inbounds
    expect(pickSniRoute([a, { ...a }], 'a.example')).toBe(a); // identical duplicate collapses
    expect(pickSniRoute([a], null)).toBe(a); // no SNI -> sole REALITY
    expect(pickSniRoute([a, b], null)).toBeUndefined();
  });

  it('unknown SNI with two REALITY routes is dropped instead of first-match', async () => {
    let hits = 0;
    const up = await tcpServer((s) => {
      hits++;
      s.destroy();
    });
    const routes = new Map<string, any>([
      ['sni:a.example', { kind: 'pipe', protocol: 'vless', tag: 'a', port: up.port, sni: 'a.example', realityFallback: true }],
      ['sni:b.example', { kind: 'pipe', protocol: 'trojan', tag: 'b', port: up.port, sni: 'b.example', realityFallback: true }]
    ]);
    const h = await harness(routes, { mtprotoEnabled: true });
    try {
      const c = net.connect(h.port, '127.0.0.1');
      const got = collect(c);
      c.write(clientHello('unknown.example'));
      await got;
      expect(hits).toBe(0);
      expect(h.mtprotoCalls()).toBe(0);
      // exact SNI still routes
      const c2 = net.connect(h.port, '127.0.0.1');
      c2.on('error', () => undefined);
      c2.write(clientHello('b.example'));
      for (let i = 0; i < 40 && hits === 0; i++) await wait(25);
      expect(hits).toBe(1);
      c2.destroy();
    } finally {
      await h.close();
      up.srv.close();
    }
  });
});

interface GrpcResult {
  headers: http2.IncomingHttpHeaders | null;
  trailers: http2.IncomingHttpHeaders | null;
  body: string;
  error: string | null;
}

function grpcCall(port: number, timeoutMs = 3000): Promise<GrpcResult> {
  return new Promise((resolve) => {
    const c = http2.connect(`http://127.0.0.1:${port}`);
    const out: GrpcResult = { headers: null, trailers: null, body: '', error: null };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      c.destroy();
      resolve(out);
    };
    const t = setTimeout(() => {
      out.error = out.error ?? 'TIMEOUT';
      finish();
    }, timeoutMs);
    c.on('error', (e) => {
      out.error = out.error ?? String((e as Error).message || e);
      finish();
    });
    const req = c.request({ ':method': 'POST', ':path': '/svc.vless-grpc/Tun', 'content-type': 'application/grpc' });
    req.on('response', (h) => (out.headers = h));
    req.on('trailers', (tr) => (out.trailers = tr));
    req.on('data', (d) => (out.body += d));
    req.on('error', (e) => {
      out.error = out.error ?? String((e as Error).message || e);
      finish();
    });
    req.on('end', finish);
    req.on('close', finish);
    req.end(Buffer.from('ping'));
  });
}

async function grpcHarness(onStream: (stream: http2.ServerHttp2Stream) => void, deps?: Record<string, unknown>) {
  const inbound = http2.createServer();
  inbound.on('stream', onStream);
  inbound.on('sessionError', () => undefined);
  await new Promise<void>((r) => inbound.listen(0, '127.0.0.1', () => r()));
  const inPort = (inbound.address() as net.AddressInfo).port;
  const routes = new Map<string, any>([['/svc.vless-grpc', { kind: 'grpc', protocol: 'vless', tag: 'g1', port: inPort }]]);
  const h = await harness(routes, { deps });
  return {
    h,
    inbound,
    close: async () => {
      await h.close();
      inbound.close();
    }
  };
}

describe('gateway gRPC error propagation (audit 5)', () => {
  it('normal trailers are preserved', async () => {
    const { h, close } = await grpcHarness((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(Buffer.from('pong'));
    });
    try {
      const r = await grpcCall(h.port);
      expect(r.body).toBe('pong');
      expect(r.trailers?.['grpc-status']).toBe('0');
      expect(r.error).toBeNull();
    } finally {
      await close();
    }
  });

  it('upstream breaking mid-stream yields grpc-status 14, not fabricated 0, and does not hang', async () => {
    const { h, close } = await grpcHarness((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      stream.write(Buffer.from('partial'));
      setTimeout(() => stream.session?.destroy(), 50);
    });
    try {
      const r = await grpcCall(h.port);
      expect(r.error).not.toBe('TIMEOUT');
      expect(r.trailers?.['grpc-status']).toBe('14');
    } finally {
      await close();
    }
  });

  it('upstream clean close without trailers yields grpc-status 14, not fabricated 0', async () => {
    const { h, close } = await grpcHarness((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      stream.end(Buffer.from('no-trailers'));
    });
    try {
      const r = await grpcCall(h.port);
      expect(r.body).toBe('no-trailers');
      expect(r.trailers?.['grpc-status']).toBe('14');
    } finally {
      await close();
    }
  });

  it('trailers-only upstream error status is propagated', async () => {
    const { h, close } = await grpcHarness((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '7', 'grpc-message': 'denied' });
      stream.end();
    });
    try {
      const r = await grpcCall(h.port);
      const status = r.trailers?.['grpc-status'] ?? r.headers?.['grpc-status'];
      expect(status).toBe('7');
      expect(r.trailers?.['grpc-status']).not.toBe('0');
    } finally {
      await close();
    }
  });

  it('upstream session dying before any response closes the client stream promptly', async () => {
    const { h, close } = await grpcHarness((stream) => {
      setTimeout(() => stream.session?.destroy(), 30);
    });
    try {
      const r = await grpcCall(h.port);
      expect(r.error).not.toBe('TIMEOUT');
      const status = r.trailers?.['grpc-status'] ?? r.headers?.['grpc-status'];
      expect(status === '14' || r.error !== null).toBe(true);
      for (let i = 0; i < 40 && h.gw.activeTunnels() > 0; i++) await wait(25);
      expect(h.gw.activeTunnels()).toBe(0);
    } finally {
      await close();
    }
  });

  it('client cancel propagates to the upstream stream', async () => {
    let upstreamClosed = false;
    const { h, close } = await grpcHarness((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      stream.write(Buffer.from('hi'));
      stream.on('close', () => (upstreamClosed = true));
      stream.on('error', () => undefined);
    });
    try {
      const c = http2.connect(`http://127.0.0.1:${h.port}`);
      c.on('error', () => undefined);
      const req = c.request({ ':method': 'POST', ':path': '/svc.vless-grpc/Tun', 'content-type': 'application/grpc' });
      req.on('error', () => undefined);
      req.on('data', () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.end(Buffer.from('ping'));
      for (let i = 0; i < 60 && !upstreamClosed; i++) await wait(25);
      expect(upstreamClosed).toBe(true);
      c.destroy();
    } finally {
      await close();
    }
  });

  it('dead upstream session (no PING ack) is torn down and the client stream errors', async () => {
    // raw fake h2 upstream: sends one empty SETTINGS frame, then silence forever
    const up = await tcpServer((s) => {
      s.on('error', () => undefined);
      s.write(Buffer.from([0, 0, 0, 0x04, 0, 0, 0, 0, 0])); // SETTINGS, length 0
      s.on('data', () => undefined);
    });
    const routes = new Map<string, any>([['/svc.vless-grpc', { kind: 'grpc', protocol: 'vless', tag: 'g1', port: up.port }]]);
    const h = await harness(routes, { deps: { h2PingMs: 100 } });
    try {
      const r = await grpcCall(h.port, 4000);
      expect(r.error).not.toBe('TIMEOUT');
      const status = r.trailers?.['grpc-status'] ?? r.headers?.['grpc-status'];
      expect(status === '14' || r.error !== null).toBe(true);
    } finally {
      await h.close();
      up.srv.close();
    }
  });

  it('gateway pings the client h2 session and drops a peer that never acks', async () => {
    const { h, close } = await grpcHarness(
      (stream) => stream.end(),
      { h2PingMs: 100 }
    );
    try {
      const c = net.connect(h.port, '127.0.0.1');
      c.on('error', () => undefined);
      const frames: number[] = [];
      let buf = Buffer.alloc(0);
      c.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 9) {
          const len = buf.readUIntBE(0, 3);
          if (buf.length < 9 + len) break;
          frames.push(buf[3]);
          buf = buf.subarray(9 + len);
        }
      });
      const closed = new Promise<void>((r) => c.on('close', () => r()));
      c.write('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
      c.write(Buffer.from([0, 0, 0, 0x04, 0, 0, 0, 0, 0])); // empty SETTINGS
      await Promise.race([closed, wait(4000)]);
      expect(frames).toContain(0x06); // PING
      expect(c.destroyed).toBe(true); // dropped after ack timeout, not left hanging
    } finally {
      await close();
    }
  });
});

describe('gateway sniff timer (audit 6)', () => {
  it('trusted (edge) peer idle past the untrusted sniff limit is still served', async () => {
    const h = await harness(new Map(), { deps: { sniffIdleMs: 120, trustedSniffIdleMs: 5000 } });
    try {
      const c = net.connect(h.port, '127.0.0.1'); // loopback = trusted edge peer
      c.on('error', () => undefined);
      await wait(450); // idle in the edge pool, sends nothing yet
      c.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      const r = await readHttpResponse(c);
      expect(r).toContain('panel');
      c.destroy();
    } finally {
      await h.close();
    }
  });

  it('a connection that never sends anything is eventually dropped', async () => {
    const h = await harness(new Map(), { deps: { sniffIdleMs: 100, trustedSniffIdleMs: 250 } });
    try {
      const c = net.connect(h.port, '127.0.0.1');
      c.on('error', () => undefined);
      const closed = await Promise.race([
        new Promise<boolean>((r) => c.on('close', () => r(true))),
        wait(3000).then(() => false)
      ]);
      expect(closed).toBe(true);
    } finally {
      await h.close();
    }
  });
});
