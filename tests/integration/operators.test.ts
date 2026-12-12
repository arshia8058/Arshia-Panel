import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

describe('operator / reseller credit', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let owner: ReturnType<typeof api>;
  let opA: ReturnType<typeof api>;
  let opB: ReturnType<typeof api>;
  let opAId = 0;
  let opBId = 0;
  const cookie = { A: '', B: '' };

  beforeAll(async () => {
    t = await makeApp();
    owner = api(t.app, await login(t.app));
    const a = await owner('POST', '/api/admin/operators', { username: 'op-a', password: 'Operator-A-123', quotaGb: 50 });
    expect(a.status).toBe(200);
    opAId = a.json.item.id;
    const b = await owner('POST', '/api/admin/operators', { username: 'op-b', password: 'Operator-B-123', quotaGb: 20 });
    expect(b.status).toBe(200);
    opBId = b.json.item.id;
    cookie.A = await login(t.app, 'op-a', 'Operator-A-123');
    cookie.B = await login(t.app, 'op-b', 'Operator-B-123');
    opA = api(t.app, cookie.A);
    opB = api(t.app, cookie.B);
  });
  afterAll(async () => t?.close());

  it('scenario 1: 10 + 20 + 20 GiB fit into 50 GiB; the next user is rejected', async () => {
    expect((await opA('POST', '/api/admin/users', { username: 'a-u1', quotaGb: 10, days: 30 })).status).toBe(200);
    expect((await opA('POST', '/api/admin/users', { username: 'a-u2', quotaGb: 20, days: 30 })).status).toBe(200);
    expect((await opA('POST', '/api/admin/users', { username: 'a-u3', quotaGb: 20, days: 30 })).status).toBe(200);
    const extra = await opA('POST', '/api/admin/users', { username: 'a-u4', quotaGb: 1, days: 30 });
    expect(extra.status).toBe(409);
    // nothing was written for the rejected request
    expect((await opA('GET', '/api/admin/users?search=a-u4')).json.total).toBe(0);
    const sum = await owner('GET', `/api/admin/operators/${opAId}/users?pageSize=100`);
    expect(sum.json.total).toBe(3);
    expect(sum.json.credit.reserved).toBe(50 * GiB);
    expect(sum.json.credit.free).toBe(0);
  });

  it('scenario 2: a 20 GiB operator cannot create a 30 GiB user, and cannot create an unlimited one', async () => {
    expect((await opB('POST', '/api/admin/users', { username: 'b-u1', quotaGb: 30, days: 30 })).status).toBe(409);
    expect((await opB('POST', '/api/admin/users', { username: 'b-u2', quotaGb: 0, days: 30 })).status).toBe(400);
  });

  it('a quota increase needs free credit; a decrease returns it; the change is the difference only', async () => {
    // opA has no free credit: raising a user is refused
    const users = (await opA('GET', '/api/admin/users?search=a-u1')).json.items;
    const u = users[0];
    expect((await opA('PUT', `/api/admin/users/${u.id}`, { quotaGb: 15 })).status).toBe(409);
    // quota 0 means unlimited: an operator cannot get an unlimited user for free this way
    expect((await opA('PUT', `/api/admin/users/${u.id}`, { quotaGb: 0 })).status).toBe(400);
    // lowering it is fine and frees 5 GiB
    expect((await opA('PUT', `/api/admin/users/${u.id}`, { quotaGb: 5 })).status).toBe(200);
    let c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(45 * GiB);
    expect(c.free).toBe(5 * GiB);
    // now the same user can grow by the freed amount
    expect((await opA('PUT', `/api/admin/users/${u.id}`, { quotaGb: 10 })).status).toBe(200);
    c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(50 * GiB);
  });

  it('only the owner changes credit, and never below the reserved amount', async () => {
    expect((await opA('PUT', `/api/admin/operators/${opAId}`, { quotaGb: 500 })).status).toBe(403);
    expect((await opA('POST', '/api/admin/operators', { username: 'evil', password: 'Evil-Pass-123', quotaGb: 100 })).status).toBe(403);
    const below = await owner('PUT', `/api/admin/operators/${opAId}`, { quotaGb: 10 });
    expect(below.status).toBe(409);
    const add = await owner('PUT', `/api/admin/operators/${opAId}`, { addGb: 10 });
    expect(add.status).toBe(200);
    expect(add.json.item.credit.total).toBe(60 * GiB);
    expect(add.json.item.credit.free).toBe(10 * GiB);
  });

  it('an operator cannot see, edit or delete another operator’s user, or an owner user', async () => {
    const bUsers = (await opB('GET', '/api/admin/users')).json.items;
    const mine = (await opA('GET', '/api/admin/users')).json.items;
    const ownerUser = (await owner('POST', '/api/admin/users', { username: 'owner-u1', quotaGb: 1, days: 30 })).json;
    // b-u1 belongs to opB (it was rejected, so create one that fits)
    expect((await opB('POST', '/api/admin/users', { username: 'b-u1', quotaGb: 10, days: 30 })).status).toBe(200);
    const theirs = (await opB('GET', '/api/admin/users?search=b-u1')).json.items[0];
    expect(bUsers.every((u: any) => u.username !== 'a-u1')).toBe(true);
    expect(mine.every((u: any) => u.username.startsWith('a-'))).toBe(true);
    for (const id of [theirs.id, ownerUser.id]) {
      expect((await opA('GET', `/api/admin/users/${id}`)).status).toBe(404);
      expect((await opA('PUT', `/api/admin/users/${id}`, { quotaGb: 1 })).status).toBe(404);
      expect((await opA('POST', `/api/admin/users/${id}/renew`, { days: 30 })).status).toBe(404);
      expect((await opA('DELETE', `/api/admin/users/${id}`)).status).toBe(404);
    }
    // and the owner sees every user with its creator
    const all = (await owner('GET', '/api/admin/users?pageSize=100')).json.items;
    expect(all.find((u: any) => u.username === 'a-u1').creatorName).toBe('op-a');
    expect(all.find((u: any) => u.username === 'owner-u1').createdBy).toBe(null);
  });

  it('an operator cannot reach any other admin API', async () => {
    for (const url of ['/api/admin/dashboard', '/api/admin/settings', '/api/admin/backup/snapshots', '/api/admin/admins', '/api/admin/activity', '/api/admin/connections']) {
      expect((await opA('GET', url)).status, url).toBe(403);
    }
    expect((await opA('POST', '/api/admin/users/bulk', { ids: [1], action: 'delete', confirm: true })).status).toBe(403);
  });

  it('a disabled operator loses access at once, but its users keep working', async () => {
    const bu = (await owner('GET', '/api/admin/users?search=b-u1')).json.items[0];
    expect((await owner('PUT', `/api/admin/operators/${opBId}`, { disabled: true })).status).toBe(200);
    expect((await opB('GET', '/api/admin/my/summary')).status).toBe(401);
    // disabling the operator never disables its users: status, quota and configs stay as they were
    const after = (await owner('GET', `/api/admin/users/${bu.id}`)).json;
    expect(after.effectiveStatus).toBe(bu.effectiveStatus);
    expect(after.quotaBytes).toBe(bu.quotaBytes);
    const sub = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(bu.id)}?format=json` })).body);
    expect(sub.configs.length).toBeGreaterThan(0);
    expect(sub.message).toBe(null);
    // the operator cannot create or edit while disabled (the session is gone)
    expect((await opB('POST', '/api/admin/users', { username: 'b-blocked', quotaGb: 1, days: 30 })).status).toBe(401);
    expect((await owner('PUT', `/api/admin/operators/${opBId}`, { disabled: false })).status).toBe(200);
    opB = api(t.app, await login(t.app, 'op-b', 'Operator-B-123'));
    expect((await opB('GET', '/api/admin/my/summary')).status).toBe(200);
    expect((await opB('PUT', `/api/admin/users/${bu.id}`, { note: 'back' })).status).toBe(200);
  });

  it('expiry releases the quota exactly once, and a renewal reserves it again', async () => {
    const u = (await opA('GET', '/api/admin/users?search=a-u2')).json.items[0];
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, u.id);
    expect(t.ctx.operators.releaseExpired()).toBe(1);
    expect(t.ctx.operators.releaseExpired()).toBe(0); // a second pass must not free it again
    let c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(30 * GiB);
    expect(c.free).toBe(30 * GiB);
    // renewing the expired user takes the credit back
    expect((await opA('POST', `/api/admin/users/${u.id}/renew`, { days: 30 })).status).toBe(200);
    c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(50 * GiB);
    expect(c.free).toBe(10 * GiB);
  });

  it('deleting a user frees its quota', async () => {
    const u = (await opA('GET', '/api/admin/users?search=a-u3')).json.items[0];
    expect((await opA('DELETE', `/api/admin/users/${u.id}`)).status).toBe(200);
    const c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(30 * GiB);
    expect(c.free).toBe(30 * GiB);
  });

  it('simultaneous requests cannot spend the same credit twice', async () => {
    // 30 GiB free: two 20 GiB requests at the same time; exactly one may pass
    const [r1, r2] = await Promise.all([
      opA('POST', '/api/admin/users', { username: 'race-1', quotaGb: 20, days: 30 }),
      opA('POST', '/api/admin/users', { username: 'race-2', quotaGb: 20, days: 30 })
    ]);
    const ok = [r1, r2].filter((r) => r.status === 200).length;
    expect(ok).toBe(1);
    const c = (await opA('GET', '/api/admin/my/summary')).json.credit;
    expect(c.reserved).toBe(50 * GiB);
    expect(c.free).toBe(10 * GiB);
  });

  it('the user page shows the exact end reason, the right message, the note and the announcements', async () => {
    const u = (await opA('GET', '/api/admin/users?search=race-')).json.items[0];
    const token = t.ctx.core.users.subToken(u.id);
    const ann = await owner('POST', '/api/admin/announcements', { title: 'VLESS issue', body: 'Use another config', protocols: ['vless'] });
    expect(ann.status).toBe(200);
    await opA('PUT', `/api/admin/users/${u.id}`, { note: 'private note', quotaMsgTitle: 'Quota over', quotaMsgBody: 'contact us' });
    t.ctx.db.prepare('UPDATE users SET used_up = quota_bytes WHERE id = ?').run(u.id);
    const j = await t.app.inject({ method: 'GET', url: `/sub/${token}?format=json` });
    const card = JSON.parse(j.body);
    expect(card.reason).toBe('quota');
    expect(card.message).toEqual({ title: 'Quota over', body: 'contact us' });
    expect(card.note).toBe('private note');
    expect(card.announcements.some((a: any) => a.title === 'VLESS issue')).toBe(true);
    expect(card.configs).toEqual([]); // a limited user gets no config
    // an expiry uses the other message and never the quota text
    const u2 = (await opA('GET', '/api/admin/users?search=a-u1')).json.items[0];
    t.ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, u2.id);
    const j2 = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(u2.id)}?format=json` })).body);
    expect(j2.reason).toBe('expiry');
    // one shared text for both reasons: the exact message the owner set as default
    expect(j2.message.title).toBe('');
    expect(j2.message.body).toBe('اشتراک شما به اتمام رسیده است. برای تمدید به @Arshia_Kennedy پیام دهید.');
    expect(j2.configs).toEqual([]); // an expired user gets no config either
  });

  it('the owner can change the one default message, and it is used for quota and expiry alike', async () => {
    const saved = await owner('PUT', '/api/admin/operator/defaults', { title: 'Ended', body: 'Contact the owner to renew.' });
    expect(saved.status).toBe(200);
    expect(saved.json.messages).toEqual({ title: 'Ended', body: 'Contact the owner to renew.' });
    const u = (await opA('GET', '/api/admin/users?search=race-')).json.items[0];
    const card = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(u.id)}?format=json` })).body);
    // this user has its own text, so the owner default does not replace it
    expect(card.message).toEqual({ title: 'Quota over', body: 'contact us' });
    // a user without its own text uses the owner default
    const plain = (await opA('POST', '/api/admin/users', { username: 'plain-msg', quotaGb: 1, days: 1 })).json;
    t.ctx.db.prepare('UPDATE users SET used_up = quota_bytes WHERE id = ?').run(plain.id);
    const c2 = JSON.parse((await t.app.inject({ method: 'GET', url: `/sub/${t.ctx.core.users.subToken(plain.id)}?format=json` })).body);
    expect(c2.message).toEqual({ title: 'Ended', body: 'Contact the owner to renew.' });
    // put the built-in default back so later runs start clean
    await owner('PUT', '/api/admin/operator/defaults', { title: '', body: 'اشتراک شما به اتمام رسیده است. برای تمدید به @Arshia_Kennedy پیام دهید.' });
  });

  it('keeps an append-only history of credit and user changes', async () => {
    const led = await owner('GET', `/api/admin/operators/${opAId}/ledger?pageSize=100`);
    expect(led.status).toBe(200);
    const actions = led.json.items.map((e: any) => e.action);
    for (const a of ['user.create', 'user.delete', 'quota.release', 'quota.reserve', 'credit.add', 'user.quota_cut']) expect(actions).toContain(a);
    // the operator sees its own history and cannot write to it
    expect((await opA('GET', '/api/admin/my/ledger')).status).toBe(200);
    expect((await opA('DELETE', `/api/admin/operators/${opAId}/ledger`)).status).toBe(404);
  });
});
