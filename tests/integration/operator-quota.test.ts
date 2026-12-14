import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

// Real operator session: the exact body the Create-user form sends, and the stored value checked in the DB and
// in the subscription JSON.
describe('operator create-user quota', () => {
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

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const a = await owner('POST', '/api/admin/operators', { username: 'op-q', password: 'Operator-Q-123', quotaGb: 40 });
    opId = a.json.item.id;
    op = api(t.app, await login(t.app, 'op-q', 'Operator-Q-123'));
    cat = (await op('GET', '/api/admin/config-catalog')).json;
  });
  afterAll(async () => t?.close());

  it('stores exactly 1, 5 and 10 GiB for an operator', async () => {
    for (const gb of [1, 5, 10]) {
      const r = await op('POST', '/api/admin/users', body(`q-${gb}`, gb));
      expect(r.status, r.body).toBe(200);
      expect(r.json.quotaBytes).toBe(gb * GiB);
      const row = t.ctx.db.prepare('SELECT quota_bytes, created_by FROM users WHERE username = ?').get(`q-${gb}`) as any;
      expect(row.quota_bytes).toBe(gb * GiB);
      expect(row.created_by).toBe(opId);
      const sub = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(r.json.id)}?format=json` })).body);
      expect(sub.quotaBytes).toBe(gb * GiB);
      expect(sub.remainingBytes).toBe(gb * GiB);
    }
    const c = (await op('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(16 * GiB);
    expect(c.free).toBe(24 * GiB);
  });

  it('edits the quota and moves only the difference', async () => {
    const list = (await op('GET', '/api/admin/users?search=q-1')).json.items;
    const u = list.find((x: any) => x.username === 'q-1');
    const r = await op('PUT', `/api/admin/users/${u.id}`, { ...body('q-1', 3), expireAt: null });
    expect(r.status, r.body).toBe(200);
    expect(r.json.quotaBytes).toBe(3 * GiB);
    expect((t.ctx.db.prepare('SELECT quota_bytes FROM users WHERE id = ?').get(u.id) as any).quota_bytes).toBe(3 * GiB);
    const c = (await op('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(18 * GiB);
    expect(c.free).toBe(22 * GiB);
  });

  it('an operator made in Settings can set user quota because its credit is created with it', async () => {
    const made = await owner('POST', '/api/admin/admins', { username: 'op-set', password: 'Operator-Set-123', role: 'operator', configLimit: 100, quotaGb: 20 });
    expect(made.status, made.body).toBe(200);
    expect(made.json.credit.total).toBe(20 * GiB);
    expect((t.ctx.db.prepare("SELECT quota_bytes FROM admins WHERE username = 'op-set'").get() as any).quota_bytes).toBe(20 * GiB);
    const setOp = api(t.app, await login(t.app, 'op-set', 'Operator-Set-123'));
    for (const gb of [1, 5, 10]) {
      const r = await setOp('POST', '/api/admin/users', body(`set-${gb}`, gb));
      expect(r.status, r.body).toBe(200);
      expect(r.json.quotaBytes).toBe(gb * GiB);
      expect((t.ctx.db.prepare('SELECT quota_bytes FROM users WHERE username = ?').get(`set-${gb}`) as any).quota_bytes).toBe(gb * GiB);
      const sub = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(r.json.id)}?format=json` })).body);
      expect(sub.quotaBytes).toBe(gb * GiB);
      expect(sub.remainingBytes).toBe(gb * GiB);
    }
    const c = (await setOp('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(16 * GiB);
    expect(c.free).toBe(4 * GiB);
    const edit = (await setOp('GET', '/api/admin/users?search=set-5')).json.items.find((x: any) => x.username === 'set-5');
    const r = await setOp('PUT', `/api/admin/users/${edit.id}`, { quotaGb: 8 });
    expect(r.status, r.body).toBe(200);
    expect(r.json.quotaBytes).toBe(8 * GiB);
    expect((await setOp('GET', '/api/admin/my/summary')).json.credit.reserved).toBe(19 * GiB);
  });

  it('a new operator without credit is told the truth, and credit is operator-only', async () => {
    const a = await owner('POST', '/api/admin/admins', { username: 'op-zero', password: 'Operator-Zero-123', role: 'operator', configLimit: 100 });
    expect(a.status).toBe(200);
    expect(a.json.credit.total).toBe(0);
    const zero = api(t.app, await login(t.app, 'op-zero', 'Operator-Zero-123'));
    const r = await zero('POST', '/api/admin/users', body('zero-u1', 1));
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('credit');
    // only an operator has a byte credit
    expect((await owner('POST', '/api/admin/admins', { username: 'own-x', password: 'Owner-X-123', role: 'admin', quotaGb: 5 })).status).toBe(400);
  });

  it('keeps admin creation exact', async () => {
    const r = await owner('POST', '/api/admin/users', { username: 'owner-q', quotaGb: 10, days: 30 });
    expect(r.status).toBe(200);
    expect(r.json.quotaBytes).toBe(10 * GiB);
    expect((t.ctx.db.prepare('SELECT quota_bytes FROM users WHERE username = ?').get('owner-q') as any).quota_bytes).toBe(10 * GiB);
  });
});
