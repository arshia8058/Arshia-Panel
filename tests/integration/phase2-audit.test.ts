import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

describe('phase 2: users backup keeps ownership, reservation and history', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let op: ReturnType<typeof api>;
  let opId = 0;
  let cat: any;

  const body = (username: string, quotaGb: number, extra: Record<string, unknown> = {}) => ({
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
    days: 30,
    ...extra
  });

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const a = await owner('POST', '/api/admin/operators', { username: 'op-p2', password: 'Operator-P2-123', quotaGb: 400 });
    opId = a.json.item.id;
    op = api(t.app, await login(t.app, 'op-p2', 'Operator-P2-123'));
    cat = (await op('GET', '/api/admin/config-catalog')).json;
  });
  afterAll(async () => t?.close());

  it('export and merge-restore keep the creator, usage, traffic logs and credit; repeated import does not double charge', async () => {
    const ua = await op('POST', '/api/admin/users', body('p2-a', 10));
    const ub = await op('POST', '/api/admin/users', body('p2-b', 5));
    expect(ua.status, ua.body).toBe(200);
    expect(ub.status, ub.body).toBe(200);
    t.ctx.core.users.addTraffic([{ userId: ua.json.id, protocol: 'vless', up: 3 * GiB, down: 1 * GiB }]);
    t.ctx.core.users.addTraffic([{ userId: ub.json.id, protocol: 'vless', up: 1 * GiB, down: 0 }]);
    expect((await op('DELETE', `/api/admin/users/${ub.json.id}`)).status).toBe(200);

    // summary shows live + archived usage
    const sum0 = (await op('GET', '/api/admin/my/summary')).json;
    expect(sum0.used).toBe(5 * GiB);
    expect(sum0.archivedUsed).toBe(1 * GiB);
    expect(sum0.credit.consumed).toBe(1 * GiB);

    const backup = (await owner('GET', '/api/admin/backup/users')).json;
    expect(backup.version).toBe(2);
    expect(backup.users.find((u: any) => u.username === 'p2-a').createdBy).toBe('op-p2');
    expect(backup.usageArchive.length).toBe(1);

    // delete the backed-up user, then restore from the JSON backup
    expect((await op('DELETE', `/api/admin/users/${ua.json.id}`)).status).toBe(200);
    const archBefore = (t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n;
    const imp = await owner('POST', '/api/admin/backup/users/import', { mode: 'merge', backup, confirm: true });
    expect(imp.status, imp.body).toBe(200);
    expect(imp.json.added).toBe(1);

    const restored = t.ctx.core.users.getByUsername('p2-a')!;
    expect(restored.createdBy).toBe(opId);
    expect(restored.quotaReleased).toBe(false);
    expect(restored.used).toBe(4 * GiB);
    expect(restored.lifetimeUsed).toBe(4 * GiB);
    const logs = t.ctx.db.prepare('SELECT COALESCE(SUM(up + down), 0) n FROM traffic_logs WHERE user_id = ?').get(restored.id) as any;
    expect(logs.n).toBe(4 * GiB);
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n).toBe(archBefore);

    const c1 = (await op('GET', '/api/admin/my/summary')).json.credit;
    expect(c1.reserved).toBe(10 * GiB);
    expect(c1.consumed).toBe(5 * GiB); // the deleted backup user's 1 GiB + the deleted p2-a's 4 GiB stay charged
    expect(c1.free).toBe(385 * GiB);

    // restoring the same backup twice more must not double logs or archive rows
    for (let i = 0; i < 2; i++) expect((await owner('POST', '/api/admin/backup/users/import', { mode: 'overwrite', backup, confirm: true })).status).toBe(200);
    const logs2 = t.ctx.db.prepare('SELECT COALESCE(SUM(up + down), 0) n FROM traffic_logs WHERE user_id = ?').get(t.ctx.core.users.getByUsername('p2-a')!.id) as any;
    expect(logs2.n).toBe(4 * GiB);
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n).toBe(archBefore);
    const c2 = (await op('GET', '/api/admin/my/summary')).json.credit;
    expect(c2).toEqual(c1);

    // the subscription of the restored user matches the restored usage
    const cur = t.ctx.core.users.getByUsername('p2-a')!;
    const tok = t.ctx.core.users.subToken(cur.id);
    const sub = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${tok}?format=json` })).body);
    expect(sub.used).toBe(4 * GiB);
    expect(sub.remainingBytes).toBe(6 * GiB);
  });

  it('bulk renew activates a start-on-first-use user like the single renew', async () => {
    const u = await owner('POST', '/api/admin/users', body('p2-hold', 0, { startOnFirstUse: true, quotaGb: 0 }));
    expect(u.status, u.body).toBe(200);
    const r = await owner('POST', '/api/admin/users/bulk', { ids: [u.json.id], action: 'renew', days: 5, confirm: true });
    expect(r.status, r.body).toBe(200);
    const row = t.ctx.db.prepare('SELECT activated_at FROM users WHERE id = ?').get(u.json.id) as any;
    expect(row.activated_at).not.toBeNull();
  });
});

describe('phase 2: full snapshot restore keeps credit and history', () => {
  let dataDir: string;
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-phase2-'));
    first = await makeApp(dataDir);
  }, 30000);
  afterAll(async () => {
    try { await second?.close(); } catch { /* ignore */ }
    try { await first?.close(); } catch { /* ignore */ }
  }, 30000);

  it('restores the exact pre-snapshot credit, ownership, archive and traffic logs', async () => {
    const call = api(first.app, await login(first.app, ADMIN.username, ADMIN.password));
    const a = await call('POST', '/api/admin/operators', { username: 'op-snap', password: 'Operator-Snap-123', quotaGb: 400 });
    const opId = a.json.item.id;
    const op = api(first.app, await login(first.app, 'op-snap', 'Operator-Snap-123'));
    const cat = (await op('GET', '/api/admin/config-catalog')).json;
    const mk = (username: string, quotaGb: number) => ({
      username, quotaGb,
      allowedProtocols: cat.protocols.filter((o: any) => o.available).map((o: any) => o.value),
      allowedSchemes: cat.schemes.filter((o: any) => o.available).map((o: any) => o.value),
      allowedSecurities: cat.securities.filter((o: any) => o.available).map((o: any) => o.value),
      allowedTransports: cat.transports.filter((o: any) => o.available).map((o: any) => o.value),
      deviceLimit: 0, connLimitEnabled: false, note: '', resetPeriod: 'none', quotaMsgTitle: '', quotaMsgBody: '', expiryMsgTitle: '', expiryMsgBody: '',
      startOnFirstUse: false, days: 30
    });
    const u1 = await op('POST', '/api/admin/users', mk('snap-a', 10));
    const u2 = await op('POST', '/api/admin/users', mk('snap-b', 5));
    first.ctx.core.users.addTraffic([{ userId: u1.json.id, protocol: 'vless', up: 2 * GiB, down: 2 * GiB }]);
    first.ctx.core.users.addTraffic([{ userId: u2.json.id, protocol: 'vless', up: 1 * GiB, down: 0 }]);
    await op('DELETE', `/api/admin/users/${u2.json.id}`);
    const beforeCredit = first.ctx.operators.credit(opId);
    expect(beforeCredit.consumed).toBe(1 * GiB);
    expect(beforeCredit.reserved).toBe(10 * GiB);

    const snap = await call('POST', '/api/admin/backup/snapshots', { note: 'phase2' });
    expect(snap.status).toBe(200);
    // mutate everything after the snapshot
    await op('DELETE', `/api/admin/users/${u1.json.id}`);
    expect(first.ctx.operators.credit(opId).consumed).toBe(5 * GiB);
    const sched = await call('POST', `/api/admin/backup/snapshots/${snap.json.id}/restore`, { confirm: true });
    expect(sched.status).toBe(200);
    await first.close();
    first = null as any;
    second = await makeApp(dataDir);

    const credit = second.ctx.operators.credit(opId);
    expect(credit).toEqual(beforeCredit);
    const u = second.ctx.core.users.getByUsername('snap-a')!;
    expect(u.createdBy).toBe(opId);
    expect(u.used).toBe(4 * GiB);
    expect(u.lifetimeUsed).toBe(4 * GiB);
    expect((second.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get() as any).n).toBe(1);
    expect((second.ctx.db.prepare('SELECT COUNT(*) n FROM traffic_logs WHERE user_id = ?').get(u.id) as any).n).toBeGreaterThan(0);
    expect(second.ctx.core.dashboard().lifetimeTraffic).toBe(5 * GiB);
  }, 60000);
});
