import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';

export function freePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, host, () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export function tcpProbe(host: string, port: number, timeoutMs = 5000): Promise<{ ok: boolean; ms: number; error?: string }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: timeoutMs });
    const done = (ok: boolean, error?: string) => {
      s.destroy();
      resolve({ ok, ms: Date.now() - t0, error });
    };
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false, 'timeout'));
    s.once('error', (e: NodeJS.ErrnoException) => done(false, e.code || e.message));
  });
}

/** GET with redirects; returns body (bounded). */
export function httpGet(url: string, opts: { timeout?: number; maxBytes?: number; headers?: Record<string, string>; follow?: number } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const { timeout = 15000, maxBytes = 2 * 1024 * 1024, follow = 5 } = opts;
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { timeout, headers: { 'user-agent': 'Arshia-Panel', ...(opts.headers || {}) } }, (res) => {
      const loc = res.headers.location;
      if (loc && res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && follow > 0) {
        res.resume();
        httpGet(new URL(loc, url).toString(), { ...opts, follow: follow - 1 }).then(resolve, reject);
        return;
      }
      const chunks: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => {
        n += c.length;
        if (n > maxBytes) {
          req.destroy(new Error('response too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Streams a download to a file, returning its SHA-256. */
export function download(url: string, dest: string, opts: { timeout?: number; maxBytes?: number; follow?: number } = {}): Promise<{ sha256: string; size: number }> {
  const { timeout = 60000, maxBytes = 200 * 1024 * 1024, follow = 6 } = opts;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout, headers: { 'user-agent': 'Arshia-Panel' } }, (res) => {
      const loc = res.headers.location;
      if (loc && res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && follow > 0) {
        res.resume();
        download(new URL(loc, url).toString(), dest, { ...opts, follow: follow - 1 }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(dest, { mode: 0o600 });
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) req.destroy(new Error('download too large'));
        hash.update(c);
      });
      res.pipe(out);
      out.on('finish', () => resolve({ sha256: hash.digest('hex'), size }));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * Minimal SOCKS5 client: CONNECT host:port through a local SOCKS proxy and return the connected socket.
 * Used by the real connection tests (traffic goes through a real Xray client).
 */
export function socks5Connect(proxyPort: number, host: string, port: number, timeoutMs = 15000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port: proxyPort });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('socks timeout'));
    }, timeoutMs);
    let stage = 0;
    let buf = Buffer.alloc(0);
    s.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[0] !== 5 || buf[1] !== 0) return fail('socks auth rejected');
        buf = buf.subarray(2);
        stage = 1;
        const h = Buffer.from(host);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
      }
      if (stage === 1 && buf.length >= 10) {
        if (buf[1] !== 0) return fail(`socks connect failed (code ${buf[1]})`);
        stage = 2;
        clearTimeout(timer);
        s.off('data', onData);
        resolve(s);
      }
    };
    const fail = (m: string) => {
      clearTimeout(timer);
      s.destroy();
      reject(new Error(m));
    };
    s.on('data', onData);
  });
}

/** HTTP/1.1 GET over an already-connected socket; resolves with status line + byte count. */
export function rawHttpGet(sock: net.Socket, host: string, path: string, timeoutMs = 15000): Promise<{ status: number; bytes: number; body: string }> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('http timeout'));
    }, timeoutMs);
    sock.on('data', (d: Buffer) => {
      data = Buffer.concat([data, d]);
    });
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    let done = false;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const text = data.toString('latin1');
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(text);
      if (!m) return reject(new Error('no HTTP response through tunnel'));
      const i = text.indexOf('\r\n\r\n');
      resolve({ status: Number(m[1]), bytes: data.length, body: i >= 0 ? text.slice(i + 4, i + 4 + 2000) : '' });
    }
    sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Arshia-Panel-ConnTest\r\nConnection: close\r\n\r\n`);
  });
}
