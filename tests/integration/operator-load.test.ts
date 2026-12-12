import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const N = 5000;

/**
 * Part 5: a controlled load test with many users. It does not touch real data (a throwaway data folder).
 * The wall-clock limits are generous so the test is not flaky on a slow CI machine; the printed numbers are
 * the measurement, the assertions only catch a real regression (for example a full-table scan per request).
 */
describe('many users: list, search, credit and the expiry pass', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let opId = 0;
  const ms = { list: 0, search: 0, credit: 0, statusRows: 0, release: 0, transitions: 0, resets: 0 };

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const op = await owner('POST', '/api/admin/operators', { username: 'load-op', password: 'Operator-Load-1', quotaGb: 100 });
    expect(op.status).toBe(200);
    opId = op.json.item.id;
    const now = Date.now();
    const cred = t.ctx.box.encrypt(JSON.stringify({ uuid: crypto.randomUUID(), password: 'x'.repeat(18), mtSecret: 'y' }));
    const tokenEnc = t.ctx.box.encrypt('load-token');
    const ins = t.ctx.db.prepare(
      'INSERT INTO users(username, cred_enc, status, created_at, updated_at, expire_at, quota_bytes, reset_period, last_reset_at, allowed_protocols, created_by, quota_released, sub_token_hash, sub_token_enc) VALUES (?, ?, \'active\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const started = performance.now();
    t.ctx.db.transaction(() => {
      for (let i = 0; i < N; i++) {
        // 500 users already past their expiry (their reservation still held), the rest valid for 30 days
        const expired = i < 500;
        ins.run(`load-${i}`, cred, now, now, expired ? now - 1000 : now + 30 * 86_400_000, MiB, i % 7 === 0 ? 'daily' : 'none', now, '["vless"]', opId, expired ? 0 : 0, crypto.randomBytes(16).toString('hex'), tokenEnc);
      }
    })();
    console.log(`inserted ${N} users in ${(performance.now() - started).toFixed(0)}ms`);
  });
  afterAll(async () => t?.close());

  it('serves a page, a search and the credit without scanning every row in JS', async () => {
    const rss0 = process.memoryUsage().rss;
    const cpu0 = process.cpuUsage();
    let s = performance.now();
    const page = await owner('GET', '/api/admin/operators/' + opId + '/users?pageSize=25');
    ms.list = performance.now() - s;
    expect(page.status).toBe(200);
    expect(page.json.total).toBe(N);
    expect(page.json.items.length).toBe(25);

    s = performance.now();
    const found = await owner('GET', '/api/admin/operators/' + opId + '/users?search=load-4999');
    ms.search = performance.now() - s;
    expect(found.json.items[0]?.username).toBe('load-4999');

    s = performance.now();
    const credit = t.ctx.operators.credit(opId);
    ms.credit = performance.now() - s;
    expect(credit.reserved).toBe(N * MiB);
    expect(credit.free).toBe(100 * GiB - N * MiB);

    s = performance.now();
    const rows = t.ctx.core.users.statusRowsFor(opId);
    ms.statusRows = performance.now() - s;
    expect(rows.length).toBe(N);
    expect(rows.filter((r) => r.effectiveStatus === 'expired').length).toBe(500);
    const cpu = process.cpuUsage(cpu0);
    console.log('timings (ms):', Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, +v.toFixed(1)])));
    console.log('process:', { rssMB: +(process.memoryUsage().rss / 1024 ** 2).toFixed(1), rssDeltaMB: +((process.memoryUsage().rss - rss0) / 1024 ** 2).toFixed(1), cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1) });
    expect(ms.list).toBeLessThan(1000);
    expect(ms.search).toBeLessThan(1000);
    expect(ms.credit).toBeLessThan(1000);
  });

  it('releases only the expired users once, also under this row count', async () => {
    let s = performance.now();
    const n = t.ctx.operators.releaseExpired();
    ms.release = performance.now() - s;
    expect(n).toBe(500);
    expect(t.ctx.operators.releaseExpired()).toBe(0);
    const c = t.ctx.operators.credit(opId);
    expect(c.reserved).toBe((N - 500) * MiB);

    t.ctx.core.users.statusTransitions(); // seed the snapshot, then expire one more user
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE username = ?').run(Date.now() - 1, 'load-4999');
    s = performance.now();
    const tr = t.ctx.core.users.statusTransitions();
    ms.transitions = performance.now() - s;
    expect(tr.some((x) => x.user.username === 'load-4999' && x.to === 'expired')).toBe(true);

    s = performance.now();
    t.ctx.core.users.applyPeriodicResets();
    ms.resets = performance.now() - s;
    console.log('scheduler timings (ms):', { release: +ms.release.toFixed(1), transitions: +ms.transitions.toFixed(1), resets: +ms.resets.toFixed(1) });
    expect(ms.release).toBeLessThan(2000);
    expect(ms.transitions).toBeLessThan(2000);
    expect(ms.resets).toBeLessThan(2000);
  });
});
