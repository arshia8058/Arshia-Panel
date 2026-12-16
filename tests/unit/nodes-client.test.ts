import http from 'node:http';
import net from 'node:net';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { login, normaliseNodeUrl, NodeError } from '../../src/services/nodes/client.js';

/**
 * URL policy, redirects and timeouts, without any panel: a plain HTTP stub stands in for a hostile or
 * broken target. These are the paths that decide whether the panel can be talked into connecting somewhere
 * it must not, or hanging forever.
 */

const servers: Array<{ close: () => Promise<void> }> = [];

async function serve(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  servers.push({ close: () => new Promise<void>((r) => srv.close(() => r())) });
  return `http://127.0.0.1:${port}`;
}

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close().catch(() => undefined)));
});

describe('node URL policy', () => {
  it('refuses a private/loopback target unless the build allows it', async () => {
    await expect(normaliseNodeUrl('http://127.0.0.1:8388', false)).rejects.toThrow(/خصوصی|private/);
    await expect(normaliseNodeUrl('https://10.1.2.3', false)).rejects.toThrow(/خصوصی|private/);
    await expect(normaliseNodeUrl('https://192.168.1.10', false)).rejects.toThrow(/خصوصی|private/);
  });

  it('accepts a loopback target only when allowed, and then only over the private path', async () => {
    await expect(normaliseNodeUrl('http://127.0.0.1:8388', true)).resolves.toBe('http://127.0.0.1:8388');
    // https to loopback is fine with the flag as well (TLS terminates on the node)
    await expect(normaliseNodeUrl('https://127.0.0.1:8388', true)).resolves.toBe('https://127.0.0.1:8388');
  });

  it('refuses http to a public address even when private targets are allowed', async () => {
    await expect(normaliseNodeUrl('http://93.184.216.34', true)).rejects.toThrow(/HTTPS|http/);
  });

  it('refuses credentials in the URL, other schemes and empty input', async () => {
    await expect(normaliseNodeUrl('https://user:pass@panel.example.com', true)).rejects.toThrow(/credential|نام کاربری/);
    await expect(normaliseNodeUrl('ftp://panel.example.com', true)).rejects.toThrow(/HTTPS|http/);
    await expect(normaliseNodeUrl('', true)).rejects.toThrow();
  });

  it('drops a fragment and a trailing slash', async () => {
    await expect(normaliseNodeUrl('https://93.184.216.34/base/#x', true)).resolves.toBe('https://93.184.216.34/base');
  });
});

describe('node client failure modes', () => {
  it('does not follow a redirect (the classic SSRF escape)', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/admin' });
      res.end();
    });
    let err: NodeError | null = null;
    try {
      await login({ url, username: 'a', password: 'b', allowPrivate: true });
    } catch (e) {
      err = e as NodeError;
    }
    expect(err).toBeInstanceOf(NodeError);
    expect(err!.message).toMatch(/ریدایرکت|redirect/i);
  });

  it('refuses a target with no session cookie instead of pretending to be logged in', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await expect(login({ url, username: 'a', password: 'b', allowPrivate: true })).rejects.toThrow(/cookie|کوکی/i);
  });

  it('reports 404 as "not an Arshia-Panel", not as a crash', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(404);
      res.end('nope');
    });
    await expect(login({ url, username: 'a', password: 'b', allowPrivate: true })).rejects.toThrow(/404/);
  });

  it('times out on a server that accepts the connection and never answers', async () => {
    const sockets = new Set<net.Socket>();
    const srv = net.createServer((s) => {
      // deliberately silent: hold the socket open
      sockets.add(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    const started = Date.now();
    try {
      await expect(login({ url: `http://127.0.0.1:${port}`, username: 'a', password: 'b', allowPrivate: true })).rejects.toThrow(/زمان|timeout/i);
      const took = Date.now() - started;
      // the client must give up on its own, well before a test/host timeout
      expect(took).toBeGreaterThan(5_000);
      expect(took).toBeLessThan(20_000);
    } finally {
      // srv.close() waits for open connections: destroy the silent sockets first
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }, 30_000);
});
