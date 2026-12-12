import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

describe('usage remaining (temp data dir)', () => {
  let app: any;
  let ctx: any;

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
  }, 30000);

  afterAll(async () => {
    try { await app.close(); } catch { /* ignore */ }
  }, 30000);

  it('calculates remaining volume and days for a normal user', async () => {
    const u = ctx.core.users.create({
      username: 'usage-normal',
      allowedProtocols: [],
      quotaBytes: 10 * 1024 ** 3,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    ctx.core.db.prepare('UPDATE users SET used_up = ?, used_down = ? WHERE id = ?').run(2 * 1024 ** 3, 1 * 1024 ** 3, u.id);
    const refreshed = ctx.core.users.get(u.id);
    const token = ctx.core.users.subToken(u.id);
    const res = await app.inject({ method: 'GET', url: `/sub/${token}?format=json` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.remainingBytes).toBe(refreshed.quotaBytes - refreshed.used);
    expect(body.remainingBytes).toBe(7 * 1024 ** 3);
    expect(body.remainingDays).toBeGreaterThan(0);
    expect(body.unlimitedVolume).toBe(false);
    expect(body.unlimitedTime).toBe(false);
  }, 30000);

  it('reports unlimited volume and time correctly', async () => {
    const u = ctx.core.users.create({
      username: 'usage-unlimited',
      allowedProtocols: [],
      quotaBytes: 0,
      durationDays: 0,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    const token = ctx.core.users.subToken(u.id);
    const res = await app.inject({ method: 'GET', url: `/sub/${token}?format=json` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.remainingBytes).toBeNull();
    expect(body.remainingDays).toBeNull();
    expect(body.unlimitedVolume).toBe(true);
    expect(body.unlimitedTime).toBe(true);
  }, 30000);

  it('reports zero remaining volume when quota is exhausted', async () => {
    const u = ctx.core.users.create({
      username: 'usage-exhausted',
      allowedProtocols: [],
      quotaBytes: 1000,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    ctx.core.db.prepare('UPDATE users SET used_up = quota_bytes WHERE id = ?').run(u.id);
    const token = ctx.core.users.subToken(u.id);
    const res = await app.inject({ method: 'GET', url: `/sub/${token}?format=json` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.remainingBytes).toBe(0);
    expect(body.expired).toBe(true);
  }, 30000);

  it('does not expose another user through a token', async () => {
    const a = ctx.core.users.create({
      username: 'usage-a',
      allowedProtocols: [],
      quotaBytes: 1000,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    const b = ctx.core.users.create({
      username: 'usage-b',
      allowedProtocols: [],
      quotaBytes: 2000,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    const tokenA = ctx.core.users.subToken(a.id);
    const res = await app.inject({ method: 'GET', url: `/sub/${tokenA}?format=json` });
    expect(res.statusCode).toBe(200);
    expect(res.json().username).toBe('usage-a');
    expect(res.json().username).not.toBe('usage-b');
    expect(res.json().quotaBytes).toBe(1000);
  }, 30000);
});
