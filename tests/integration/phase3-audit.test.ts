import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { migrate, schemaVersion } from '../../src/db/database.js';

const GiB = 1024 ** 3;

describe('phase 3: permissions, bulk atomicity, Sudoku sync and analytics', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let op: ReturnType<typeof api>;

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    await owner('POST', '/api/admin/operators', { username: 'op-p3', password: 'Operator-P3-123', quotaGb: 50 });
    op = api(t.app, await login(t.app, 'op-p3', 'Operator-P3-123'));
  });
  afterAll(async () => t?.close());

  const sub = (tok: string) => t.app.inject({ method: 'GET', url: `/sub/${tok}?format=json` });

  it('an operator cannot use the raw Sudoku core admin API', async () => {
    expect((await op('GET', '/api/admin/sudoku/users')).status).toBe(403);
    expect((await op('POST', '/api/admin/sudoku/users', { alias: 'hack' })).status).toBe(403);
    expect((await op('PUT', '/api/admin/sudoku/users/x', { blocked: true })).status).toBe(403);
    expect((await op('DELETE', '/api/admin/sudoku/users/x')).status).toBe(403);
    // its own user API still works
    expect((await op('GET', '/api/admin/users')).status).toBe(200);
  });

  it('bulk regenerate-token is all-or-nothing and old tokens stop working', async () => {
    const a = (await owner('POST', '/api/admin/users', { username: 'p3-tok-a', quotaGb: 1, days: 10 })).json;
    const b = (await owner('POST', '/api/admin/users', { username: 'p3-tok-b', quotaGb: 1, days: 10 })).json;
    const oldA = t.ctx.core.users.subToken(a.id);
    const oldB = t.ctx.core.users.subToken(b.id);

    // a failure on the second user must roll the first one back to its old token
    const orig = t.ctx.core.users.regenerateToken.bind(t.ctx.core.users);
    let n = 0;
    (t.ctx.core.users as any).regenerateToken = (id: number) => {
      n++;
      if (n === 2) throw new Error('simulated failure');
      return orig(id);
    };
    const failed = await owner('POST', '/api/admin/users/bulk', { ids: [a.id, b.id], action: 'regenerate-token', confirm: true });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    (t.ctx.core.users as any).regenerateToken = orig;
    expect(t.ctx.core.users.subToken(a.id)).toBe(oldA);
    expect(t.ctx.core.users.subToken(b.id)).toBe(oldB);
    expect((await sub(oldA)).statusCode).toBe(200);

    // now the real run: both old links die at once, both new links work immediately
    const ok = await owner('POST', '/api/admin/users/bulk', { ids: [a.id, b.id], action: 'regenerate-token', confirm: true });
    expect(ok.status, ok.body).toBe(200);
    expect((await sub(oldA)).statusCode).toBe(404);
    expect((await sub(oldB)).statusCode).toBe(404);
    for (const id of [a.id, b.id]) {
      const tok = t.ctx.core.users.subToken(id);
      expect(tok).not.toBe(oldA);
      const r = await sub(tok);
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.body).username).toMatch(/^p3-tok-/);
    }
  });

  it('bulk suspend/reactivate/delete keep the Sudoku core in step, and a failed sync is retried', async () => {
    const u = (await owner('POST', '/api/admin/users', { username: 'p3-sud', quotaGb: 1, days: 10, allowedProtocols: ['sudoku'], allowedSchemes: ['http'], allowedSecurities: ['none'], allowedTransports: ['raw'] })).json;
    expect(u.allowedProtocols).toEqual(['sudoku']);
    // the real Sudoku binary is not installed in this test environment: a stub proves the calls and the retry
    const sud = t.ctx.core.sudoku as any;
    const calls: any[] = [];
    const deleted: string[] = [];
    sud.state = 'running';
    sud.syncUser = async (i: any) => { calls.push(i); return null; };
    sud.findUserByAlias = (alias: string) => (alias === 'p3-sud' ? { id: 'su-1' } : undefined);
    sud.deleteUser = async (id: string) => { deleted.push(id); };

    expect((await owner('POST', '/api/admin/users/bulk', { ids: [u.id], action: 'suspend', confirm: true })).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ username: 'p3-sud', canConnect: false });
    expect((await owner('POST', '/api/admin/users/bulk', { ids: [u.id], action: 'reactivate', confirm: true })).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ username: 'p3-sud', canConnect: true });

    // a failing sync at the time of the change is healed by the periodic reconciliation
    sud.syncUser = async () => { throw new Error('core down'); };
    expect((await owner('POST', '/api/admin/users/bulk', { ids: [u.id], action: 'suspend', confirm: true })).status).toBe(200);
    await expect(t.ctx.core.reconcileSudoku(true)).resolves.toBeUndefined();
    let healed: any = null;
    sud.syncUser = async (i: any) => { healed = i; return null; };
    await t.ctx.core.reconcileSudoku(true);
    expect(healed).toMatchObject({ username: 'p3-sud', canConnect: false });

    // bulk delete removes the Sudoku account too
    expect((await owner('POST', '/api/admin/users/bulk', { ids: [u.id], action: 'delete', confirm: true })).status).toBe(200);
    expect(deleted).toContain('su-1');
  });

  it('analytics keeps the traffic of a deleted user and matches the log table', async () => {
    const u = (await owner('POST', '/api/admin/users', { username: 'p3-gone', quotaGb: 5, days: 10 })).json;
    t.ctx.core.users.addTraffic([{ userId: u.id, protocol: 'vless', up: 1 * GiB, down: 1 * GiB }]);
    expect((await owner('DELETE', `/api/admin/users/${u.id}`)).status).toBe(200);
    const a = (await owner('GET', '/api/admin/analytics?days=30')).json;
    expect(a.total.up + a.total.down).toBeGreaterThanOrEqual(2 * GiB);
    const row = a.users.find((x: any) => x.username === 'p3-gone');
    expect(row).toBeTruthy();
    expect(row.deleted).toBe(true);
    expect(row.period.up + row.period.down).toBe(2 * GiB);
    expect(row.lifetime).toBe(2 * GiB);
    const dbSum = t.ctx.db.prepare('SELECT COALESCE(SUM(up + down), 0) n FROM traffic_logs WHERE user_id = ?').get(u.id) as any;
    expect(dbSum.n).toBe(2 * GiB);
  });

  it('concurrent quota increases never overdraw the operator credit', async () => {
    // a small operator: 10 GiB total, one 5 GiB user, so only 5 GiB is free
    const a = await owner('POST', '/api/admin/operators', { username: 'op-p3-c', password: 'Operator-P3C-123', quotaGb: 10 });
    const opId = a.json.item.id;
    const c = api(t.app, await login(t.app, 'op-p3-c', 'Operator-P3C-123'));
    const cat = (await c('GET', '/api/admin/config-catalog')).json;
    const mk = (username: string, quotaGb: number) => ({
      username, quotaGb,
      allowedProtocols: cat.protocols.filter((o: any) => o.available).map((o: any) => o.value),
      allowedSchemes: cat.schemes.filter((o: any) => o.available).map((o: any) => o.value),
      allowedSecurities: cat.securities.filter((o: any) => o.available).map((o: any) => o.value),
      allowedTransports: cat.transports.filter((o: any) => o.available).map((o: any) => o.value),
      deviceLimit: 0, connLimitEnabled: false, note: '', resetPeriod: 'none', quotaMsgTitle: '', quotaMsgBody: '', expiryMsgTitle: '', expiryMsgBody: '',
      startOnFirstUse: false, days: 30
    });
    const u = await c('POST', '/api/admin/users', mk('p3-conc', 5));
    expect(u.status, u.body).toBe(200);
    // five simultaneous increases with different targets: only 7 and 9 GiB fit (reserved 9, free 1)
    const targets = [7, 9, 11, 13, 15];
    const rs = await Promise.all(targets.map((gb) => c('PUT', `/api/admin/users/${u.json.id}`, { quotaGb: gb })));
    const ok = rs.filter((r) => r.status === 200).length;
    expect(ok).toBe(2);
    expect(rs.filter((r) => r.status === 409).length).toBe(3);
    const stored = t.ctx.db.prepare('SELECT quota_bytes FROM users WHERE id = ?').get(u.json.id) as any;
    expect(stored.quota_bytes).toBe(9 * GiB);
    const credit = t.ctx.operators.credit(opId);
    expect(credit.reserved).toBe(9 * GiB);
    expect(credit.free).toBe(1 * GiB);
    // +2 more no longer fits
    expect((await c('PUT', `/api/admin/users/${u.json.id}`, { quotaGb: 11 })).status).toBe(409);
  });

  it('migrations are idempotent on a fresh database with real data and keep every row', async () => {
    expect(t.ctx.db.pragma('user_version', { simple: true })).toBe(schemaVersion());
    const before = (t.ctx.db.prepare('SELECT COUNT(*) n FROM users').get() as any).n;
    const creditBefore = t.ctx.operators.credit(2);
    expect(() => migrate(t.ctx.db)).not.toThrow();
    expect(t.ctx.db.pragma('user_version', { simple: true })).toBe(schemaVersion());
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM users').get() as any).n).toBe(before);
    expect(t.ctx.operators.credit(2)).toEqual(creditBefore);
  });
});
