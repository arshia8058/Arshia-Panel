import http from 'node:http';
import net from 'node:net';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { fetchUsers, identity, login, nodeInfo, normaliseNodeUrl, NodeError } from '../../src/services/nodes/client.js';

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

  it('accepts public http with an explicit port, https as before', async () => {
    await expect(normaliseNodeUrl('http://93.184.216.34:2053', false)).resolves.toBe('http://93.184.216.34:2053');
    await expect(normaliseNodeUrl('http://93.184.216.34:2053/base/', false)).resolves.toBe('http://93.184.216.34:2053/base');
    await expect(normaliseNodeUrl('https://93.184.216.34', false)).resolves.toBe('https://93.184.216.34');
    // An explicitly typed default port counts as a port (the URL parser would otherwise drop it), and it
    // survives normalisation so the stored address passes the same rule on the next call.
    await expect(normaliseNodeUrl('http://93.184.216.34:80', false)).resolves.toBe('http://93.184.216.34:80');
  });

  it('refuses http without a port, with the port message', async () => {
    await expect(normaliseNodeUrl('http://93.184.216.34', true)).rejects.toThrow(/حتماً پورت/);
    await expect(normaliseNodeUrl('http://93.184.216.34', false)).rejects.toThrow(/حتماً پورت/);
    await expect(normaliseNodeUrl('http://127.0.0.1', true)).rejects.toThrow(/حتماً پورت/);
  });

  it('still blocks private http unless allowed, port or not', async () => {
    await expect(normaliseNodeUrl('http://127.0.0.1:8388', false)).rejects.toThrow(/خصوصی|private/);
    await expect(normaliseNodeUrl('http://192.168.1.10:2053', false)).rejects.toThrow(/خصوصی|private/);
    await expect(normaliseNodeUrl('http://192.168.1.10:2053', true)).resolves.toBe('http://192.168.1.10:2053');
  });

  it('blocks the full IPv6 private ranges, including mapped IPv4', async () => {
    for (const host of ['[::1]', '[::]', '[fe80::1]', '[fe90::1]', '[febf::1]', '[fc00::1]', '[fd12::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:10.0.0.5]']) {
      await expect(normaliseNodeUrl(`https://${host}`, false), host).rejects.toThrow(/خصوصی|private/);
    }
    // fec0:: is outside fe80::/10 and a mapped public IPv4 is public: neither is private.
    await expect(normaliseNodeUrl('https://[fec0::1]', false)).resolves.toBe('https://[fec0::1]');
    await expect(normaliseNodeUrl('https://[::ffff:5db8:d822]', false)).resolves.toContain('::ffff');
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

  it('reports TOTP before the missing cookie (that answer has no cookie by design)', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ totpRequired: true }));
    });
    let err: NodeError | null = null;
    try {
      await login({ url, username: 'a', password: 'b', allowPrivate: true });
    } catch (e) {
      err = e as NodeError;
    }
    expect(err).toBeInstanceOf(NodeError);
    expect(err!.kind).toBe('auth');
    expect(err!.message).toMatch(/TOTP|دومرحله/);
  });

  it('classifies a 429 login answer as api, not auth (no re-login retry into a rate limit)', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'slow down' }));
    });
    let err: NodeError | null = null;
    try {
      await login({ url, username: 'a', password: 'b', allowPrivate: true });
    } catch (e) {
      err = e as NodeError;
    }
    expect(err!.kind).toBe('api');
    expect(err!.status).toBe(429);
  });

  it('classifies 401/403 on API calls as auth with the status attached', async () => {
    const url = await serve((req, res) => {
      res.writeHead(req.url?.includes('users') ? 403 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no' }));
    });
    const session = { base: url, cookie: 'sid=stale' };
    let err: NodeError | null = null;
    try {
      await identity(session);
    } catch (e) {
      err = e as NodeError;
    }
    expect(err!.kind).toBe('auth');
    expect(err!.status).toBe(401);
    err = null;
    try {
      await fetchUsers(session);
    } catch (e) {
      err = e as NodeError;
    }
    expect(err!.kind).toBe('auth');
    expect(err!.status).toBe(403);
  });

  it('nodeInfo treats 403 as "operator without permission" (null) but 401 as auth', async () => {
    const forbidden = await serve((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no' }));
    });
    await expect(nodeInfo({ base: forbidden, cookie: 'sid=x' })).resolves.toBeNull();
    const unauthorised = await serve((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no' }));
    });
    let err: NodeError | null = null;
    try {
      await nodeInfo({ base: unauthorised, cookie: 'sid=x' });
    } catch (e) {
      err = e as NodeError;
    }
    expect(err!.kind).toBe('auth');
    expect(err!.status).toBe(401);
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
