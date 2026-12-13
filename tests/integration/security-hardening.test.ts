import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, login, ADMIN } from '../helpers/app.js';

/**
 * Regression tests for the hardening audit.
 *
 * Every block gets its own app: the limits under test are deliberately in-memory and shared per context, so
 * reusing one instance would make the blocks starve each other (and hide the behaviour they are checking).
 */

const CSRF = { 'x-arshia-csrf': '1' };

function harness() {
  let app: FastifyInstance;
  let close: () => Promise<void>;
  const from = (ip: string, opts: { method?: string; url: string; payload?: unknown; headers?: Record<string, string>; cookie?: string }) =>
    app.inject({
      method: (opts.method ?? 'GET') as any,
      url: opts.url,
      payload: opts.payload as any,
      remoteAddress: ip,
      headers: { ...CSRF, ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.headers ?? {}) }
    });
  return {
    from,
    get app() {
      return app;
    },
    start: async () => {
      const t = await makeApp();
      app = t.app;
      close = t.close;
    },
    stop: async () => {
      await close?.();
    }
  };
}

describe('login brute-force protection', () => {
  const h = harness();
  beforeAll(h.start);
  afterAll(h.stop);

  it('locks the attacker out without locking the real owner out', async () => {
    const attacker = '198.51.100.10';
    for (let i = 0; i < 6; i++) {
      const r = await h.from(attacker, { method: 'POST', url: '/api/auth/login', payload: { username: ADMIN.username, password: 'Wrong-Pass-' + i } });
      expect([401, 429]).toContain(r.statusCode);
    }
    const blocked = await h.from(attacker, { method: 'POST', url: '/api/auth/login', payload: { username: ADMIN.username, password: 'Wrong-Pass-x' } });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeTruthy();

    // the owner, arriving from their own address, still gets in: one stranger cannot take the panel down
    const legit = await h.from('198.51.100.11', { method: 'POST', url: '/api/auth/login', payload: ADMIN });
    expect(legit.statusCode).toBe(200);
  });

  it('never spends more than a fixed budget of credential checks per address', async () => {
    const ip = '198.51.100.20';
    const codes: number[] = [];
    for (let i = 0; i < 26; i++) {
      const r = await h.from(ip, { method: 'POST', url: '/api/auth/login', payload: { username: 'ghost_' + i, password: 'Wrong-Pass-123' } });
      codes.push(r.statusCode);
    }
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(21);
  });

  it('answers the same way for an unknown user and a wrong password (no user enumeration)', async () => {
    const a = await h.from('198.51.100.30', { method: 'POST', url: '/api/auth/login', payload: { username: 'no_such_admin', password: 'Wrong-Pass-123' } });
    const b = await h.from('198.51.100.31', { method: 'POST', url: '/api/auth/login', payload: { username: ADMIN.username, password: 'Wrong-Pass-123' } });
    expect(a.statusCode).toBe(b.statusCode);
    expect(JSON.parse(a.body).error).toBe(JSON.parse(b.body).error);
  });
});

describe('flood ceilings', () => {
  const h = harness();
  beforeAll(h.start);
  afterAll(h.stop);

  it('keeps answering under a 100-way concurrent login burst', async () => {
    const burst = [];
    for (let i = 0; i < 100; i++) {
      burst.push(h.from(`10.9.${i % 10}.${i}`, { method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'Flood-' + i } }));
    }
    const results = await Promise.all(burst);
    expect(results.every((r) => [401, 429].includes(r.statusCode))).toBe(true);
    const hz = await h.from('10.10.10.10', { url: '/healthz' });
    expect(hz.statusCode).toBe(200);
  }, 30_000);

  it('applies a global ceiling that per-address limits cannot provide', async () => {
    // a *fresh* app: the sliding window counts the previous window too, and the burst test above would
    // otherwise leave this ceiling already saturated
    const g = harness();
    await g.start();
    try {
      const cookie = await login(g.app);
      const set = await g.app.inject({ method: 'PUT', url: '/api/admin/settings/general', headers: { cookie, ...CSRF }, payload: { globalRateLimitPerMin: 100 } });
      expect(set.statusCode).toBe(200);
      const codes: number[] = [];
      for (let i = 0; i < 160; i++) codes.push((await g.from(`203.0.113.${i % 50}`, { url: '/api/auth/status' })).statusCode);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
      expect(codes.filter((c) => c === 200).length).toBeGreaterThan(20);
    } finally {
      await g.stop();
    }
  });
});

describe('anonymous information surface', () => {
  const h = harness();
  beforeAll(h.start);
  afterAll(h.stop);

  it('does not name the running release on the public health endpoint', async () => {
    const r = await h.from('10.10.10.11', { url: '/healthz' });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.ok).toBe(true);
    expect(body.version).toBeUndefined();
    expect(Object.keys(body)).not.toContain('version');
  });

  it('keeps every admin endpoint closed to an anonymous caller', async () => {
    const paths = ['/api/admin/dashboard', '/api/admin/users', '/api/admin/settings', '/api/admin/admins', '/api/admin/backup/snapshots', '/api/admin/system', '/api/admin/operators'];
    for (const p of paths) expect((await h.from('10.10.10.12', { url: p })).statusCode).toBe(401);
  });

  it('rejects a state-changing request without the CSRF header or from a foreign origin', async () => {
    const cookie = await login(h.app);
    const noHeader = await h.app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie }, payload: { username: 'csrf_probe' } });
    expect(noHeader.statusCode).toBe(403);
    const foreign = await h.app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie, ...CSRF, origin: 'https://evil.example' }, payload: { username: 'csrf_probe' } });
    expect(foreign.statusCode).toBe(403);
  });
});

describe('transport hardening', () => {
  const h = harness();
  beforeAll(h.start);
  afterAll(h.stop);

  it('sends HSTS only when the request is actually encrypted', async () => {
    const plain = await h.from('10.10.10.13', { url: '/' });
    expect(plain.headers['strict-transport-security']).toBeUndefined();
    const edge = await h.from('10.10.10.13', { url: '/', headers: { 'x-forwarded-proto': 'https' } });
    expect(edge.headers['strict-transport-security']).toBe('max-age=31536000');
  });

  it('marks the session cookie Secure behind a TLS edge', async () => {
    const r = await h.from('10.10.10.14', { method: 'POST', url: '/api/auth/login', payload: ADMIN, headers: { 'x-forwarded-proto': 'https' } });
    expect(r.statusCode).toBe(200);
    const cookie = String(r.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Secure/i);
  });
});

describe('access control stays enforced', () => {
  const h = harness();
  beforeAll(h.start);
  afterAll(h.stop);

  it('lets an operator manage its own users but not admin surfaces', async () => {
    const owner = await login(h.app);
    const made = await h.app.inject({ method: 'POST', url: '/api/admin/operators', headers: { cookie: owner, ...CSRF }, payload: { username: 'op_regress', password: 'Operator-Pass-1', quotaGb: 5 } });
    expect(made.statusCode).toBe(200);
    const op = await login(h.app, 'op_regress', 'Operator-Pass-1');
    const asOp = (method: string, url: string, payload?: unknown) => h.app.inject({ method: method as any, url, payload: payload as any, headers: { cookie: op, ...CSRF } });
    expect((await asOp('GET', '/api/admin/users')).statusCode).toBe(200);
    for (const [m, u] of [
      ['GET', '/api/admin/admins'],
      ['PUT', '/api/admin/settings/general'],
      ['POST', '/api/admin/backup/snapshots'],
      ['POST', '/api/admin/update/install'],
      ['POST', '/api/admin/maintenance/restart']
    ] as const) {
      expect((await asOp(m, u, m === 'GET' ? undefined : {})).statusCode).toBe(403);
    }
  });

  it('keeps another operator’s users out of reach (404, never a 200)', async () => {
    const owner = await login(h.app);
    const created = await h.app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie: owner, ...CSRF }, payload: { username: 'owner_user_1', quotaGb: 5, allowedSchemes: ['http'] } });
    expect(created.statusCode).toBe(200);
    const id = JSON.parse(created.body).id;
    const op = await login(h.app, 'op_regress', 'Operator-Pass-1');
    expect((await h.app.inject({ method: 'GET', url: `/api/admin/users/${id}`, headers: { cookie: op, ...CSRF } })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'DELETE', url: `/api/admin/users/${id}`, headers: { cookie: op, ...CSRF } })).statusCode).toBe(404);
  });
});
