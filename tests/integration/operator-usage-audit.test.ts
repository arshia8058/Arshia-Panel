import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

// Business-logic audit: deleting, expiring or renewing a user must never give spent traffic back to the
// operator's credit, never erase traffic history, and never leave records pointing at a deleted admin.
describe('operator credit and usage history', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let op: ReturnType<typeof api>;
  let opId = 0;
  let cat: any;

  const body = (username: string, quotaGb: number) => ({
    username,
    quotaGb,
    allowedProtocols: cat.protocols.filter((o: any) => o.available).map((o: any) => o.value),
    allowedSchemes: cat.schemes.filter((o: any) => o.available).map((o: any) => o.value),
    allowedSecurities: cat.securities.filter((o: any) => o.available).map((o: any) => o.value),
    allowedTransports: cat.transports.filter((o: any) => o.available).map((o: any) => o.value),
    deviceLimit: 0,
    connLimitEnabled: false,
    note: '',
    resetPeriod: 'none',
    quotaMsgTitle: '',
    quotaMsgBody: '',
    expiryMsgTitle: '',
    expiryMsgBody: '',
    startOnFirstUse: false,
    days: 30
  });

  const credit = async () => (await op('GET', '/api/admin/my/summary')).json.credit;

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const a = await owner('POST', '/api/admin/operators', { username: 'op-audit', password: 'Operator-Audit-123', quotaGb: 400 });
    expect(a.status, a.body).toBe(200);
    opId = a.json.item.id;
    op = api(t.app, await login(t.app, 'op-audit', 'Operator-Audit-123'));
    cat = (await op('GET', '/api/admin/config-catalog')).json;
  });
  afterAll(async () => t?.close());

  it('400 GiB operator, 10 GiB user deleted after 4 GiB used: credit keeps the 4 GiB spent and history stays', async () => {
    const ua = await op('POST', '/api/admin/users', body('audit-a', 10));
    const ub = await op('POST', '/api/admin/users', body('audit-b', 20));
    expect(ua.status, ua.body).toBe(200);
    expect(ub.status, ub.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: ua.json.id, protocol: 'vless', up: 2 * GiB, down: 2 * GiB }]);

    let c = await credit();
    expect(c.reserved).toBe(30 * GiB);
    expect(c.consumed).toBe(0);
    expect(c.free).toBe(370 * GiB);

    const before = t.ctx.db.prepare('SELECT COUNT(*) n FROM traffic_logs WHERE user_id = ?').get(ua.json.id) as { n: number };
    expect(before.n).toBeGreaterThan(0);

    const del = await op('DELETE', `/api/admin/users/${ua.json.id}`);
    expect(del.status, del.body).toBe(200);

    c = await credit();
    expect(c.reserved).toBe(20 * GiB); // the deleted user's reservation is gone
    expect(c.consumed).toBe(4 * GiB); // but its traffic is still charged
    expect(c.free).toBe(376 * GiB); // 400 - 20 - 4, never back to 400

    // history: traffic logs kept, archive row holds the usage
    const after = t.ctx.db.prepare('SELECT COUNT(*) n FROM traffic_logs WHERE user_id = ?').get(ua.json.id) as { n: number };
    expect(after.n).toBe(before.n);
    const arch = t.ctx.db.prepare('SELECT created_by, used_bytes, lifetime_used FROM usage_archive WHERE user_id = ?').get(ua.json.id) as any;
    expect(arch.created_by).toBe(opId);
    expect(arch.used_bytes).toBe(4 * GiB);
    expect(arch.lifetime_used).toBe(4 * GiB);

    // dashboard lifetime total still matches the real traffic
    const dash = (await owner('GET', '/api/admin/dashboard')).json;
    expect(dash.lifetimeTraffic).toBe(4 * GiB);

    // ledger has the delete
    const led = (await owner('GET', `/api/admin/operators/${opId}/ledger`)).json;
    expect(led.items.some((e: any) => e.action === 'user.delete')).toBe(true);
  });

  it('a credit cut below reserved + consumed is refused', async () => {
    // reserved 20 + consumed 4 = 24 GiB
    const r = await owner('PUT', `/api/admin/operators/${opId}`, { quotaGb: 23 });
    expect(r.status).toBe(409);
    const ok = await owner('PUT', `/api/admin/operators/${opId}`, { quotaGb: 24 });
    expect(ok.status, ok.body).toBe(200);
    expect(ok.json.item.credit.free).toBe(0);
    await owner('PUT', `/api/admin/operators/${opId}`, { quotaGb: 400 });
  });

  it('expiry frees only the unused part; renewal reserves the whole quota again', async () => {
    const uc = await op('POST', '/api/admin/users', body('audit-c', 5));
    expect(uc.status, uc.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: uc.json.id, protocol: 'vless', up: 1 * GiB, down: 0 }]);
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, uc.json.id);
    expect(t.ctx.operators.releaseExpired()).toBeGreaterThanOrEqual(1);
    let c = await credit();
    expect(c.reserved).toBe(20 * GiB);
    expect(c.consumed).toBe(5 * GiB); // 4 archived + 1 expired
    expect(c.free).toBe(375 * GiB);

    const ren = await op('POST', `/api/admin/users/${uc.json.id}/renew`, { days: 30 });
    expect(ren.status, ren.body).toBe(200);
    c = await credit();
    expect(c.reserved).toBe(25 * GiB);
    expect(c.consumed).toBe(4 * GiB); // the expired user's consumed bytes are inside its live reservation again
    expect(c.free).toBe(371 * GiB);
  });

  it('bulk delete uses the same archive path and does not remove traffic logs', async () => {
    const u = t.ctx.core.users.getByUsername('audit-b')!;
    const log = t.ctx.db.prepare('INSERT INTO traffic_logs(bucket, user_id, protocol, up, down) VALUES (?, ?, ?, ?, ?)').run(1, u.id, 'vless', 512 * 1024 ** 2, 0);
    expect(log.changes).toBe(1);
    const before = await credit();
    const r = await owner('POST', '/api/admin/users/bulk', { ids: [u.id], action: 'delete', confirm: true });
    expect(r.status, r.body).toBe(200);
    const after = await credit();
    // the deleted user used 0 bytes, so only its 20 GiB reservation returns; consumed stays 4 GiB
    expect(after.free).toBe(before.free + 20 * GiB);
    expect(after.consumed).toBe(before.consumed);
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive WHERE user_id = ?').get(u.id) as any).n).toBe(1);
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM traffic_logs WHERE user_id = ?').get(u.id) as any).n).toBe(1);
  });

  it('deleting an operator hands its users to the owner, with no dangling created_by', async () => {
    const a = await owner('POST', '/api/admin/operators', { username: 'op-gone', password: 'Operator-Gone-123', quotaGb: 5 });
    const gone = api(t.app, await login(t.app, 'op-gone', 'Operator-Gone-123'));
    const gcat = (await gone('GET', '/api/admin/config-catalog')).json;
    const saved = cat;
    cat = gcat;
    const u = await gone('POST', '/api/admin/users', body('audit-owner-kept', 1));
    cat = saved;
    expect(u.status, u.body).toBe(200);
    const del = await owner('DELETE', `/api/admin/admins/${a.json.item.id}`);
    expect(del.status, del.body).toBe(200);
    const row = t.ctx.db.prepare('SELECT created_by FROM users WHERE id = ?').get(u.json.id) as any;
    expect(row.created_by).toBeNull();
    const dangling = t.ctx.db.prepare('SELECT COUNT(*) n FROM users WHERE created_by IS NOT NULL AND created_by NOT IN (SELECT id FROM admins)').get() as any;
    expect(dangling.n).toBe(0);
  });

  it('a periodic usage reset does not give spent traffic back when the user later expires', async () => {
    const u = await op('POST', '/api/admin/users', body('audit-reset-expired', 10));
    expect(u.status, u.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: u.json.id, protocol: 'vless', up: 2 * GiB, down: 2 * GiB }]);
    // a period boundary resets the current counters, but lifetime_used keeps the spent bytes
    t.ctx.core.users.resetTraffic(u.json.id);
    const before = t.ctx.db.prepare('SELECT used_up, used_down, lifetime_used FROM users WHERE id = ?').get(u.json.id) as any;
    expect(before.used_up + before.used_down).toBe(0);
    expect(before.lifetime_used).toBe(4 * GiB);

    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 60_000, u.json.id);
    expect(t.ctx.operators.releaseExpired()).toBeGreaterThanOrEqual(1);

    const c = await credit();
    expect(c.consumed).toBeGreaterThanOrEqual(4 * GiB);
  });


  it('legacy rows without lifetime_used still contribute their current spent bytes', async () => {
    const u = await op('POST', '/api/admin/users', body('audit-legacy-active', 10));
    expect(u.status, u.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: u.json.id, protocol: 'vless', up: 1 * GiB, down: 1 * GiB }]);
    // simulate a pre-lifetime_used row: zero the authoritative column but keep the period counters
    t.ctx.db.prepare('UPDATE users SET lifetime_used = 0 WHERE id = ?').run(u.json.id);

    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 60_000, u.json.id);
    expect(t.ctx.operators.releaseExpired()).toBeGreaterThanOrEqual(1);

    const c = await credit();
    expect(c.consumed).toBeGreaterThanOrEqual(2 * GiB);
  });

  it('legacy archived rows without lifetime_used still contribute used_bytes', async () => {
    const u = await op('POST', '/api/admin/users', body('audit-legacy-archived', 10));
    expect(u.status, u.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: u.json.id, protocol: 'vless', up: 3 * GiB, down: 1 * GiB }]);
    t.ctx.db.prepare('UPDATE users SET lifetime_used = 0 WHERE id = ?').run(u.json.id);
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 60_000, u.json.id);
    expect(t.ctx.operators.releaseExpired()).toBeGreaterThanOrEqual(1);

    // force the archive row to look legacy too
    t.ctx.db.prepare('UPDATE usage_archive SET lifetime_used = 0 WHERE user_id = ?').run(u.json.id);

    const c = await credit();
    expect(c.consumed).toBeGreaterThanOrEqual(4 * GiB);
  });

});
