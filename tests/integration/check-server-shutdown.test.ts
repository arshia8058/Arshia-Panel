import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

/**
 * Regression for the v1.22.0 CI failure (Release workflow #74 / CI #121): creating a server fires a
 * background checkServer() probe (up to 8 s); when the panel/test shut down and closed the DB while the
 * probe was still in flight, the result UPDATE threw "database is not open" (ERR_INVALID_STATE) as an
 * unhandled rejection and failed the whole run. A background probe must never do that.
 * No proxy core is started: the "server" under check is a local stub HTTP endpoint.
 */

let stub: http.Server | null = null;
let apps: Array<Awaited<ReturnType<typeof makeApp>>> = [];

async function delayedStub(delayMs: number): Promise<number> {
  stub = http.createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ instance: 'someone-else' }));
    }, delayMs);
  });
  await new Promise<void>((r) => stub!.listen(0, '127.0.0.1', r));
  return (stub.address() as { port: number }).port;
}

afterEach(async () => {
  for (const t of apps) await t.close().catch(() => undefined);
  apps = [];
  if (stub) await new Promise<void>((r) => stub!.close(() => r()));
  stub = null;
  vi.restoreAllMocks();
});

describe('checkServer vs shutdown (v1.22.0 CI regression)', () => {
  it('resolves when the panel stops and closes the DB while the probe is in flight', async () => {
    const port = await delayedStub(400);
    const t = await makeApp();
    apps.push(t);
    const call = api(t.app, await login(t.app));
    const created = await call('POST', '/api/admin/servers', { name: 'Slow', address: '127.0.0.1', port, tls: false, enabled: true });
    expect(created.status).toBe(200);
    const sv = t.ctx.core.getServer(created.json.id)!;
    const probe = t.ctx.core.checkServer(sv);
    // shutdown (core.stop + DB close) lands long before the 400 ms probe answers
    await t.close();
    apps = [];
    await expect(probe).resolves.toMatchObject({ status: 'mismatch' });
    // give the route's own background probe time to finish too: an unhandled rejection here fails the run
    await new Promise((r) => setTimeout(r, 600));
  });

  it('resolves when the DB write itself hits a closed database (no stop flag)', async () => {
    const port = await delayedStub(0);
    const t = await makeApp();
    apps.push(t);
    const call = api(t.app, await login(t.app));
    const created = await call('POST', '/api/admin/servers', { name: 'Fast', address: '127.0.0.1', port, tls: false, enabled: true });
    expect(created.status).toBe(200);
    const sv = t.ctx.core.getServer(created.json.id)!;
    const db = (t.ctx.core as any).db;
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (/^UPDATE servers SET status/.test(sql)) {
        return { run: () => { throw Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' }); } };
      }
      return realPrepare(sql);
    };
    try {
      await expect(t.ctx.core.checkServer(sv)).resolves.toMatchObject({ status: 'mismatch' });
    } finally {
      db.prepare = realPrepare;
    }
  });

  it('checkServers isolates a failing server and still checks the rest', async () => {
    const t = await makeApp();
    apps.push(t);
    const servers = t.ctx.core.listServers().filter((s) => s.enabled);
    expect(servers.length).toBeGreaterThan(1);
    const seen: number[] = [];
    vi.spyOn(t.ctx.core, 'checkServer').mockImplementation(async (s: any) => {
      seen.push(s.id);
      if (seen.length === 1) throw new Error('boom');
      return { status: 'online', error: null, ms: 1 };
    });
    await expect(t.ctx.core.checkServers()).resolves.toBeUndefined();
    expect(seen).toEqual(servers.map((s) => s.id));
  });
});
