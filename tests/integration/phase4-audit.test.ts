import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

describe('phase 4: backup, rollback and credit lifecycle', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let opId = 0;
  let cat: any;

  const body = (username: string, quotaGb: number, extra: Record<string, unknown> = {}) => ({
    username,
    quotaGb,
    allowedProtocols: cat.protocols.filter((o: any) => o.available && o.value !== 'sudoku').map((o: any) => o.value),
    allowedSchemes: cat.schemes.filter((o: any) => o.available).map((o: any) => o.value),
    allowedSecurities: cat.securities.filter((o: any) => o.available).map((o: any) => o.value),
    allowedTransports: cat.transports.filter((o: any) => o.available).map((o: any) => o.value),
    deviceLimit: 0,
    connLimitEnabled: false,
    note: '',
    resetPeriod: 'none',
    startOnFirstUse: false,
    days: 30,
    ...extra
  });

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const a = await owner('POST', '/api/admin/operators', { username: 'op-p4', password: 'Operator-P4-123', quotaGb: 400 });
    opId = a.json.item.id;
    const op = api(t.app, await login(t.app, 'op-p4', 'Operator-P4-123'));
    cat = (await op('GET', '/api/admin/config-catalog')).json;
  });
  afterAll(async () => t?.close());

  it('overwrite restore replaces a duplicate user without orphan traffic rows or inflated totals', async () => {
    const op = api(t.app, await login(t.app, 'op-p4', 'Operator-P4-123'));
    const u = await op('POST', '/api/admin/users', body('p4-a', 10));
    expect(u.status, u.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: u.json.id, protocol: 'vless', up: 3 * GiB, down: 1 * GiB }]);

    const backup = (await owner('GET', '/api/admin/backup/users')).json;
    expect(backup.version).toBe(2);
    const totalBefore = (t.ctx.db.prepare('SELECT COUNT(*) n, COALESCE(SUM(up + down), 0) s FROM traffic_logs').get() as any);
    const creditBefore = (await op('GET', '/api/admin/my/summary')).json.credit;
    expect(creditBefore).toMatchObject({ reserved: 10 * GiB, consumed: 0 });

    for (let i = 0; i < 2; i++) {
      const imp = await owner('POST', '/api/admin/backup/users/import', { mode: 'overwrite', backup, confirm: true });
      expect(imp.status, imp.body).toBe(200);
      expect(imp.json.replaced).toBe(1);
      const cur = t.ctx.core.users.getByUsername('p4-a')!;
      const rows = t.ctx.db.prepare('SELECT COALESCE(SUM(up + down), 0) s FROM traffic_logs WHERE user_id = ?').get(cur.id) as any;
      expect(rows.s).toBe(4 * GiB);
      // no traffic row may point at an id that was replaced and no longer exists
      const orphans = t.ctx.db.prepare('SELECT COUNT(*) n FROM traffic_logs t LEFT JOIN users u ON u.id = t.user_id WHERE u.id IS NULL').get() as any;
      expect(Number(orphans.n)).toBe(0);
      const totalNow = (t.ctx.db.prepare('SELECT COUNT(*) n, COALESCE(SUM(up + down), 0) s FROM traffic_logs').get() as any);
      expect(totalNow.n).toBe(totalBefore.n);
      expect(totalNow.s).toBe(totalBefore.s);
      expect((await op('GET', '/api/admin/my/summary')).json.credit).toEqual(creditBefore);
    }
  }, 30_000);

  it('a failure after the insert rolls the user back without an archive row or a credit change', async () => {
    const op = api(t.app, await login(t.app, 'op-p4', 'Operator-P4-123'));
    const cBefore = (await op('GET', '/api/admin/my/summary')).json.credit;
    const archBefore = Number((t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n);
    const orig = t.ctx.activity.log.bind(t.ctx.activity);
    let thrown = false;
    t.ctx.activity.log = ((...args: any[]) => {
      if (!thrown && args[2] === 'users.create') {
        thrown = true;
        throw new Error('simulated failure after insert');
      }
      return (orig as any)(...args);
    }) as any;
    try {
      const r = await op('POST', '/api/admin/users', body('p4-half', 7));
      expect(r.status).toBe(500);
    } finally {
      t.ctx.activity.log = orig;
    }
    expect(t.ctx.core.users.getByUsername('p4-half')).toBeNull();
    expect(t.ctx.db.prepare("SELECT COUNT(*) n FROM subscriptions s LEFT JOIN users u ON u.id = s.user_id WHERE u.id IS NULL").get()).toEqual({ n: 0 });
    expect(Number((t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n)).toBe(archBefore);
    expect((await op('GET', '/api/admin/my/summary')).json.credit).toEqual(cBefore);
  }, 30_000);

  it('bulk renew rolls back every user when the operator credit cannot reserve the whole batch', async () => {
    const made = await owner('POST', '/api/admin/operators', { username: 'op-rb', password: 'Operator-RB-123', quotaGb: 16 });
    expect(made.status, made.body).toBe(200);
    const rbId = made.json.item.id;
    const rb = api(t.app, await login(t.app, 'op-rb', 'Operator-RB-123'));
    const u1 = (await rb('POST', '/api/admin/users', body('p4-rb-1', 8, { days: 1 }))).json;
    const u2 = (await rb('POST', '/api/admin/users', body('p4-rb-2', 8, { days: 1 }))).json;
    const past = Date.now() - 60_000;
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id IN (?, ?)').run(past, u1.id, u2.id);
    expect(t.ctx.operators.releaseExpired()).toBeGreaterThanOrEqual(2);
    // both reservations are released; the owner cuts the credit to exactly one user's quota
    const cut = await owner('PUT', `/api/admin/operators/${rbId}`, { quotaGb: 8 });
    expect(cut.status, cut.body).toBe(200);
    const before = t.ctx.db.prepare('SELECT id, quota_released, expire_at FROM users WHERE id IN (?, ?) ORDER BY id').all(u1.id, u2.id) as any[];

    const batch = await owner('POST', '/api/admin/users/bulk', { ids: [u1.id, u2.id], action: 'renew', days: 5, confirm: true });
    expect(batch.status).toBe(409);
    const after = t.ctx.db.prepare('SELECT id, quota_released, expire_at FROM users WHERE id IN (?, ?) ORDER BY id').all(u1.id, u2.id) as any[];
    expect(after).toEqual(before); // neither the first nor the second user was renewed or re-reserved

    // one user fits: renewing it succeeds; the other still cannot be renewed
    const one = await rb('POST', `/api/admin/users/${u1.id}/renew`, { days: 5 });
    expect(one.status, one.body).toBe(200);
    expect((t.ctx.db.prepare('SELECT quota_released FROM users WHERE id = ?').get(u1.id) as any).quota_released).toBe(0);
    const second = await rb('POST', `/api/admin/users/${u2.id}/renew`, { days: 5 });
    expect(second.status).toBe(409);
    expect((t.ctx.db.prepare('SELECT quota_released FROM users WHERE id = ?').get(u2.id) as any).quota_released).toBe(1);
  }, 30_000);

  it('400 GiB operator: credit formula, summary, dashboard and analytics stay consistent through every change', async () => {
    const a = await owner('POST', '/api/admin/operators', { username: 'op-life', password: 'Operator-Life-123', quotaGb: 400 });
    const lifeId = a.json.item.id;
    const life = api(t.app, await login(t.app, 'op-life', 'Operator-Life-123'));
    const uA = (await life('POST', '/api/admin/users', body('p4-active', 100))).json;
    const uB = (await life('POST', '/api/admin/users', body('p4-expired', 50))).json;
    const uC = (await life('POST', '/api/admin/users', body('p4-gone', 30))).json;
    t.ctx.core.users.addTraffic([{ userId: uA.id, protocol: 'vless', up: 10 * GiB, down: 5 * GiB }]);
    t.ctx.core.users.addTraffic([{ userId: uB.id, protocol: 'vless', up: 1 * GiB, down: 1 * GiB }]);
    t.ctx.core.users.addTraffic([{ userId: uC.id, protocol: 'vless', up: 1 * GiB, down: 0 }]);
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 60_000, uB.id);
    t.ctx.operators.releaseExpired();
    expect((await life('DELETE', `/api/admin/users/${uC.id}`)).status).toBe(200);

    const credit = async () => (await life('GET', '/api/admin/my/summary')).json;
    let s = await credit();
    expect(s.credit).toMatchObject({ total: 400 * GiB, reserved: 100 * GiB, consumed: 3 * GiB, free: 297 * GiB });
    expect(s.credit.free).toBe(s.credit.total - s.credit.reserved - s.credit.consumed);
    expect(s.used).toBe(15 * GiB + 2 * GiB + 1 * GiB);
    expect(s.archivedUsed).toBe(1 * GiB);

    // renew the expired user: its 50 GiB is reserved again; its spent 2 GiB is now inside the reservation
    expect((await life('POST', `/api/admin/users/${uB.id}/renew`, { days: 30 })).status).toBe(200);
    s = await credit();
    expect(s.credit).toMatchObject({ reserved: 150 * GiB, consumed: 1 * GiB, free: 249 * GiB });

    // move only the difference of a quota change (100 → 50 GiB)
    expect((await life('PUT', `/api/admin/users/${uA.id}`, { quotaGb: 50 })).status).toBe(200);
    s = await credit();
    expect(s.credit).toMatchObject({ reserved: 100 * GiB, consumed: 1 * GiB, free: 299 * GiB });

    // a credit cut below reserved + consumed is refused and changes nothing
    const cut = await owner('PUT', `/api/admin/operators/${lifeId}`, { quotaGb: 100 });
    expect(cut.status).toBe(409);
    s = await credit();
    expect(s.credit).toMatchObject({ total: 400 * GiB, reserved: 100 * GiB, consumed: 1 * GiB, free: 299 * GiB });

    // deleting the active user moves its 15 GiB usage to consumed, keeps its logs and frees its reservation
    expect((await life('DELETE', `/api/admin/users/${uA.id}`)).status).toBe(200);
    s = await credit();
    expect(s.credit).toMatchObject({ reserved: 50 * GiB, consumed: 16 * GiB, free: 334 * GiB });
    expect(s.used).toBe(2 * GiB + 15 * GiB + 1 * GiB); // live expired user (2) + deleted users (15 + 1)

    // dashboard lifetime = live lifetime + archived lifetime, and analytics lists both deleted users
    const dash = t.ctx.core.dashboard();
    const sumLive = (t.ctx.db.prepare('SELECT COALESCE(SUM(lifetime_used), 0) n FROM users').get() as any).n;
    const sumArch = (t.ctx.db.prepare('SELECT COALESCE(SUM(lifetime_used), 0) n FROM usage_archive').get() as any).n;
    expect(dash.lifetimeTraffic).toBe(sumLive + sumArch);
    const lifeLive = (t.ctx.db.prepare('SELECT COALESCE(SUM(lifetime_used), 0) n FROM users WHERE created_by = ?').get(lifeId) as any).n;
    const lifeArch = (t.ctx.db.prepare('SELECT COALESCE(SUM(lifetime_used), 0) n FROM usage_archive WHERE created_by = ?').get(lifeId) as any).n;
    expect(lifeLive + lifeArch).toBe(18 * GiB);
    const an = (await owner('GET', '/api/admin/analytics?days=30')).json;
    const deletedRows = an.users.filter((x: any) => x.deleted).map((x: any) => x.username);
    expect(deletedRows).toContain('p4-gone');
    expect(deletedRows).toContain('p4-active');
    const dbTotal = (t.ctx.db.prepare('SELECT COALESCE(SUM(up + down), 0) n FROM traffic_logs').get() as any).n;
    expect(an.total.up + an.total.down).toBe(dbTotal);
    // no user row was double counted in the credit: reserved + consumed never exceeds the total
    expect(s.credit.reserved + s.credit.consumed).toBeLessThanOrEqual(s.credit.total);
  }, 45_000);

  it('database integrity checks pass after the operations above', () => {
    const ic = t.ctx.db.prepare('PRAGMA integrity_check').all() as any[];
    expect(ic).toEqual([{ integrity_check: 'ok' }]);
    expect(t.ctx.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const dup = t.ctx.db.prepare('SELECT COUNT(*) n FROM (SELECT user_id, deleted_at, COUNT(*) c FROM usage_archive GROUP BY user_id, deleted_at HAVING c > 1)').get() as any;
    expect(Number(dup.n)).toBe(0);
  });
});

describe('phase 4: corrupt restore and Sudoku/bot edges', () => {
  it('a snapshot with a bad checksum never replaces the live database and the next boot works', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-corrupt-restore-'));
    const first = await makeApp(dir);
    const call = api(first.app, await login(first.app));
    const u = await call('POST', '/api/admin/users', { username: 'p4-restore', quotaGb: 1, days: 10, allowedProtocols: ['vless'] });
    expect(u.status, u.body).toBe(200);
    const snap = await call('POST', '/api/admin/backup/snapshots', { note: 'pre-corruption' });
    expect(snap.status).toBe(200);
    await first.close();

    // a marker pointing at the snapshot with a wrong checksum must fail before touching the database
    fs.writeFileSync(path.join(dir, 'restore-pending.json'), JSON.stringify({ file: snap.json.file, at: Date.now(), checksum: '00'.repeat(32) }), { mode: 0o600 });
    await expect(makeApp(dir)).rejects.toThrow(/checksum mismatch/);
    expect(fs.existsSync(path.join(dir, 'restore-pending.json'))).toBe(false);

    const second = await makeApp(dir);
    try {
      const c2 = api(second.app, await login(second.app, ADMIN.username, ADMIN.password));
      const list = await c2('GET', '/api/admin/users?search=p4-restore');
      expect(list.json.items.some((x: any) => x.username === 'p4-restore')).toBe(true); // live data is intact
    } finally {
      await second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('operator bot help uses real newlines and /suspend pushes the block to the Sudoku core', async () => {
    const t = await makeApp();
    try {
      const owner = api(t.app, await login(t.app));
      const a = await owner('POST', '/api/admin/operators', { username: 'op-b4', password: 'Operator-B4-123', quotaGb: 100 });
      const id = a.json.item.id;
      const op = api(t.app, await login(t.app, 'op-b4', 'Operator-B4-123'));
      const cat = (await op('GET', '/api/admin/config-catalog')).json;
      const mkBody = (username: string) => ({
        username, quotaGb: 5, days: 30,
        allowedProtocols: ['sudoku'],
        allowedSchemes: cat.schemes.filter((o: any) => o.available).map((o: any) => o.value),
        allowedSecurities: cat.securities.filter((o: any) => o.available).map((o: any) => o.value),
        allowedTransports: cat.transports.filter((o: any) => o.available).map((o: any) => o.value),
        note: '', resetPeriod: 'none', startOnFirstUse: false
      });
      const u = await op('POST', '/api/admin/users', mkBody('p4-bot-user'));
      expect(u.status, u.body).toBe(200);

      t.ctx.operatorBots.config(id); // creates the row
      t.ctx.db.prepare('UPDATE operator_telegram_bots SET admin_chat_ids = ? WHERE admin_id = ?').run(JSON.stringify([555]), id);
      const sent: string[] = [];
      const bots = t.ctx.operatorBots as any;
      const origCall = bots.call.bind(bots);
      bots.call = async (_id: number, method: string, payload: any) => {
        if (method === 'sendMessage') sent.push(String(payload.text));
        return {};
      };
      try {
        await bots.onMessage(id, { chat: { id: 555 }, text: '/help' });
        expect(sent[0]).toContain('\n/status');
        expect(sent[0]).not.toContain('\\n');

        const sud = t.ctx.core.sudoku as any;
        const calls: any[] = [];
        const origFind = sud.findUserByAlias.bind(sud);
        sud.state = 'running';
        sud.syncUser = async (i: any) => { calls.push(i); return null; };
        try {
          await bots.onMessage(id, { chat: { id: 555 }, text: '/suspend p4-bot-user' });
        } finally {
          sud.findUserByAlias = origFind;
        }
        expect(calls.at(-1)).toMatchObject({ username: 'p4-bot-user', canConnect: false });
        expect((t.ctx.db.prepare('SELECT status FROM users WHERE id = ?').get(u.json.id) as any).status).toBe('suspended');
      } finally {
        bots.call = origCall;
      }

      // deleting a user while the Sudoku core is down must be retried by the next reconcile
      const sud = t.ctx.core.sudoku as any;
      const u2 = await op('POST', '/api/admin/users', mkBody('p4-bot-gone'));
      expect(u2.status, u2.body).toBe(200);
      const deleted: string[] = [];
      let down = true;
      sud.state = 'running';
      sud.findUserByAlias = (alias: string) => (alias === 'p4-bot-gone' ? { id: 'su-bot-1' } : undefined);
      sud.deleteUser = async (id: string) => {
        if (down) throw new Error('core down');
        deleted.push(id);
      };
      expect((await op('DELETE', `/api/admin/users/${u2.json.id}`)).status).toBe(200);
      expect(t.ctx.core.users.getByUsername('p4-bot-gone')).toBeNull();
      down = false;
      await t.ctx.core.reconcileSudoku(true);
      expect(deleted).toContain('su-bot-1');
      const pending = JSON.parse(t.ctx.settings.getState('sudoku.pendingDeletes') ?? '[]');
      expect(pending).not.toContain('p4-bot-gone');
    } finally {
      await t.close();
    }
  }, 60_000);
});
