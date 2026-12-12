import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

/**
 * Part 1.3: a released reservation must stay released after a restart.
 * The first app expires the user and writes quota_released = 1; the second app opens the same data folder.
 * It must read the same free credit, and a new expiry pass must release nothing.
 */
describe('operator credit release survives a restart', () => {
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;

  beforeAll(async () => {
    first = await makeApp();
  });
  afterAll(async () => {
    await second?.close();
    await first?.close();
  });

  it('does not release the same quota twice after reopening the database', async () => {
    const owner = api(first.app, await login(first.app));
    const op = await owner('POST', '/api/admin/operators', { username: 'op-restart', password: 'Operator-Restart-1', quotaGb: 50 });
    expect(op.status).toBe(200);
    const opId = op.json.item.id;
    const opApi = api(first.app, await login(first.app, 'op-restart', 'Operator-Restart-1'));
    const u = await opApi('POST', '/api/admin/users', { username: 'restart-u1', quotaGb: 10, days: 30 });
    expect(u.status).toBe(200);

    first.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, u.json.id);
    expect(first.ctx.operators.releaseExpired()).toBe(1);
    const before = (await opApi('GET', '/api/admin/my/summary')).json.credit;
    expect(before.reserved).toBe(0);
    expect(before.free).toBe(50 * GiB);
    // the ledger wrote the release once
    const led = await owner('GET', `/api/admin/operators/${opId}/ledger?pageSize=100`);
    expect(led.json.items.filter((e: any) => e.action === 'quota.release').length).toBe(1);

    // close and reopen the same data directory: this is a real restart of the panel
    await first.close();
    second = await makeApp(first.dataDir);
    const op2 = api(second.app, await login(second.app, 'op-restart', 'Operator-Restart-1'));
    const after = (await op2('GET', '/api/admin/my/summary')).json.credit;
    expect(after.total).toBe(50 * GiB);
    expect(after.reserved).toBe(0);
    expect(after.free).toBe(50 * GiB);
    // a new expiry pass after the restart must not free the same reservation again (free must never become 60 GiB)
    expect(second.ctx.operators.releaseExpired()).toBe(0);
    const again = (await op2('GET', '/api/admin/my/summary')).json.credit;
    expect(again.free).toBe(50 * GiB);
  });
});
