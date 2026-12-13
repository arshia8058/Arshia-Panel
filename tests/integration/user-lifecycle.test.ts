import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const GiB = 1024 ** 3;

// Creating a user is the panel's most important write: the row, its credentials and its subscription token
// must all reach the database, and an edit or a delete must be reflected there too. These assertions read
// the database directly instead of trusting the API echo.
describe('user lifecycle (API → database)', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    t = await makeApp();
    call = api(t.app, await login(t.app));
  });
  afterAll(async () => t?.close());

  const row = (username: string) =>
    t.ctx.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as any;

  it('creates a user with defaults and persists the row, its token and its subscription', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'lc-1' });
    expect(r.status).toBe(200);
    const u = row('lc-1');
    expect(u).toBeTruthy();
    expect(u.status).toBe('active');
    expect(u.quota_bytes).toBe(0);
    expect(u.expire_at).toBe(null);
    expect(String(u.allowed_protocols)).toContain('vless');
    expect(u.sub_token_hash).toBeTruthy();
    const sub = t.ctx.db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(r.json.id) as any;
    expect(sub).toBeTruthy();
    expect(sub.revoked_at).toBe(null);
  }, 30_000);

  it('creates several users in sequence, each with its own credentials and token', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/api/admin/users', { username: `lc-seq-${i}`, quotaGb: 1, days: 30 });
      expect(r.status, `create lc-seq-${i}`).toBe(200);
    }
    const n = t.ctx.db.prepare("SELECT COUNT(*) n FROM users WHERE username LIKE 'lc-seq-%'").get() as any;
    expect(Number(n.n)).toBe(5);
    const rows = t.ctx.db.prepare("SELECT cred_enc, sub_token_hash FROM users WHERE username LIKE 'lc-seq-%'").all() as any[];
    expect(new Set(rows.map((x) => x.sub_token_hash)).size).toBe(5);
    expect(new Set(rows.map((x) => x.cred_enc)).size).toBe(5);
  }, 60_000);

  it('stores exactly the quota and the time limit it was given', async () => {
    const before = Date.now();
    const r = await call('POST', '/api/admin/users', { username: 'lc-q', quotaGb: 7, days: 10 });
    expect(r.status).toBe(200);
    const u = row('lc-q');
    expect(u.quota_bytes).toBe(7 * GiB);
    expect(u.duration_days).toBe(10);
    expect(u.expire_at).toBeGreaterThanOrEqual(before + 10 * 86_400_000 - 5_000);
    expect(u.expire_at).toBeLessThanOrEqual(Date.now() + 10 * 86_400_000 + 5_000);
  }, 30_000);

  it('edits the user and the change lands in the database', async () => {
    const before = row('lc-1');
    const r = await call('PUT', `/api/admin/users/${before.id}`, { quotaGb: 3, note: 'changed' });
    expect(r.status).toBe(200);
    const after = row('lc-1');
    expect(after.quota_bytes).toBe(3 * GiB);
    expect(after.note).toBe('changed');
    expect(after.username).toBe('lc-1');
  }, 30_000);

  it('deletes the user together with its subscription row', async () => {
    const u = row('lc-seq-0');
    expect(u).toBeTruthy();
    expect((await call('DELETE', `/api/admin/users/${u.id}`)).status).toBe(200);
    expect(row('lc-seq-0')).toBeUndefined();
    const sub = t.ctx.db.prepare('SELECT COUNT(*) n FROM subscriptions WHERE user_id = ?').get(u.id) as any;
    expect(Number(sub.n)).toBe(0);
  }, 30_000);

  it('never leaves a half-created user behind when the request is rejected', async () => {
    const before = (t.ctx.db.prepare('SELECT COUNT(*) n FROM users').get() as any).n;
    const dup = await call('POST', '/api/admin/users', { username: 'lc-1' });
    expect(dup.status).toBe(409);
    expect((t.ctx.db.prepare('SELECT COUNT(*) n FROM users').get() as any).n).toBe(before);
  }, 30_000);

  it('rolls the row back when the write fails after the insert', async () => {
    // the exact failure a full disk or a read-only volume produces: the flush throws after the row exists
    const db = t.ctx.db as any;
    const realFlush = db.flush.bind(db);
    let thrown = false;
    db.flush = () => {
      if (!thrown) {
        thrown = true;
        throw new Error('simulated: cannot write the database');
      }
      return realFlush();
    };
    try {
      const r = await call('POST', '/api/admin/users', { username: 'lc-half' });
      expect(r.status).toBe(500);
      expect(r.json.ref).toBeTruthy(); // the 500 carries the log reference
    } finally {
      db.flush = realFlush;
    }
    expect(row('lc-half')).toBeUndefined(); // nothing half-created survives the failed request
  }, 30_000);
});