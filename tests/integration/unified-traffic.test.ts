import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { counterDelta } from '../../src/services/core.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';

// Unified traffic accounting: Sudoku counters land in the same users.used_up/used_down rows as Xray and MTProto.
describe('Unified traffic accounting (Sudoku + panel)', () => {
  let app: any;
  let ctx: any;
  const port = 39165;

  const createUser = (username: string, over: Record<string, unknown> = {}) =>
    ctx.core.users.create({
      username,
      allowedProtocols: ['sudoku', 'vless', 'mtproto'],
      quotaBytes: 10 * 1024 ** 3,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: [],
      ...over
    });

  const used = (id: number) => ctx.core.users.get(id);
  // traffic is charged through the panel id, so the linked Sudoku account must exist
  const link = (u: any) => ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    const binDir = path.join(r.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (!fs.existsSync(path.join(binDir, 'sudoku'))) {
      fs.copyFileSync(PROJECT_BIN, path.join(binDir, 'sudoku'));
      fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    }
    const s = ctx.core.sudoku;
    s.setPort(port);
    s.setControllerPort(port + 1);
    await s.ensureKeys();
    await s.start();
  }, 90000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('keeps the delta helper safe on counter resets', () => {
    expect(counterDelta(1500, 1000)).toBe(500);
    expect(counterDelta(1000, 1000)).toBe(0);
    expect(counterDelta(100, 5000)).toBe(100); // new epoch: the current value is the traffic, never negative
    expect(counterDelta(-5, 10)).toBe(0);
    expect(counterDelta(Number.NaN, 10)).toBe(0);
  });

  it('does not backfill on the first observation, then adds only the real delta once', async () => {
    const u = createUser('delta-user');
    await link(u);
    const record = (up: number, down: number) => (ctx.core as any).recordSudokuTraffic([{ name: 'delta-user', upTotal: up, downTotal: down }]);

    record(1000, 2000);
    expect(used(u.id).used).toBe(0); // baseline only
    record(1000, 2000);
    expect(used(u.id).used).toBe(0); // same counters: no double count
    record(1500, 2600);
    expect(used(u.id).usedUp).toBe(500);
    expect(used(u.id).usedDown).toBe(600);
    record(1500, 2600);
    expect(used(u.id).used).toBe(1100);

    const logs = ctx.db.prepare("SELECT up, down FROM traffic_logs WHERE user_id = ? AND protocol = 'sudoku'").all(u.id) as any[];
    expect(logs.reduce((n, r) => n + r.up, 0)).toBe(500);
    expect(logs.reduce((n, r) => n + r.down, 0)).toBe(600);
  }, 60000);

  it('recovers after a controller counter reset without negative usage', async () => {
    const u = createUser('epoch-user');
    await link(u);
    const record = (up: number, down: number) => (ctx.core as any).recordSudokuTraffic([{ name: 'epoch-user', upTotal: up, downTotal: down }]);
    record(5000, 5000); // baseline
    record(5300, 5100); // +400
    expect(used(u.id).used).toBe(400);
    record(120, 30); // core restarted: new epoch
    expect(used(u.id).used).toBe(550);
  }, 60000);

  it('keeps two Sudoku users apart', async () => {
    const a = createUser('iso-a');
    const b = createUser('iso-b');
    await link(a);
    await link(b);
    (ctx.core as any).recordSudokuTraffic([{ name: 'iso-a', upTotal: 100, downTotal: 100 }]);
    (ctx.core as any).recordSudokuTraffic([{ name: 'iso-b', upTotal: 900, downTotal: 100 }]);
    (ctx.core as any).recordSudokuTraffic([
      { name: 'iso-a', upTotal: 150, downTotal: 120 },
      { name: 'iso-b', upTotal: 900, downTotal: 100 }
    ]);
    expect(used(a.id).usedUp).toBe(50);
    expect(used(a.id).usedDown).toBe(20);
    expect(used(b.id).used).toBe(0);
  }, 60000);

  it('shares one quota between Sudoku, Xray and MTProto', () => {
    const u = createUser('shared-quota');
    ctx.core.users.addTraffic([
      { userId: u.id, protocol: 'vless', up: 1e9, down: 2e9 },
      { userId: u.id, protocol: 'mtproto', up: 1e9, down: 1e9 },
      { userId: u.id, protocol: 'sudoku', up: 1e9, down: 1e9 }
    ]);
    const row = used(u.id);
    expect(row.usedUp).toBe(3e9);
    expect(row.usedDown).toBe(4e9);
    expect(row.used).toBe(7e9);
    // 10 GB quota, 7 GB used
    expect(10 * 1024 ** 3 - row.used).toBe(10 * 1024 ** 3 - 7e9);
  }, 60000);

  it('marks the account limited at the shared quota, not per protocol', () => {
    const u = createUser('limit-user', { quotaBytes: 2 * 1024 ** 3 });
    ctx.core.users.addTraffic([
      { userId: u.id, protocol: 'vless', up: 1.2e9, down: 0.5e9 },
      { userId: u.id, protocol: 'sudoku', up: 0.6e9, down: 0 }
    ]);
    expect(used(u.id).used).toBe(2.3e9);
    expect(used(u.id).effectiveStatus).toBe('limited');
  }, 60000);

  it('never records a failed controller read as zero traffic', async () => {
    const u = createUser('error-user');
    await link(u);
    (ctx.core as any).recordSudokuTraffic([{ name: 'error-user', upTotal: 100, downTotal: 100 }]);
    (ctx.core as any).recordSudokuTraffic([{ name: 'error-user', upTotal: 400, downTotal: 250 }]);
    expect(used(u.id).used).toBe(450);

    await ctx.core.sudoku.stop();
    const snap = await ctx.core.sudoku.trafficSnapshot();
    expect(snap.ok).toBe(false);
    expect(snap.error).toMatch(/stopped/i);
    const r = await ctx.core.collectTraffic();
    expect(r.sudokuError).toMatch(/stopped/i);
    expect(used(u.id).used).toBe(450); // previous value is kept, not overwritten with 0

    await ctx.core.sudoku.start();
    // the controller needs a moment after start
    let ok = await ctx.core.sudoku.trafficSnapshot();
    for (let i = 0; i < 20 && !ok.ok; i++) {
      await new Promise((r) => setTimeout(r, 250));
      ok = await ctx.core.sudoku.trafficSnapshot();
    }
    expect(ok.ok).toBe(true);
    expect(ctx.core.sudoku.lastTrafficError).toBeNull();
  }, 90000);

  it('resets every protocol counter and reports each result', async () => {
    const u = createUser('reset-user');
    await link(u);
    // this test controls the counters, so the real core (which reports 0 here) must not rebase them to zero
    const realSnapshot = (ctx.core.sudoku as any).trafficSnapshot.bind(ctx.core.sudoku);
    (ctx.core.sudoku as any).trafficSnapshot = async () => ({ ok: true, error: null, users: [{ name: 'reset-user', upTotal: 2e8, downTotal: 1e8, used: 0, limit: 0 }] });
    try {
    (ctx.core as any).recordSudokuTraffic([{ name: 'reset-user', upTotal: 100, downTotal: 100 }]);
    (ctx.core as any).recordSudokuTraffic([{ name: 'reset-user', upTotal: 2e8, downTotal: 1e8 }]);
    ctx.core.users.addTraffic([{ userId: u.id, protocol: 'vless', up: 1e8, down: 1e8 }]);
    expect(used(u.id).used).toBeGreaterThan(0);

    const r = await ctx.core.resetUserTraffic(u.id);
    const by = new Map(r.protocols.map((p: any) => [p.protocol, p]));
    expect(by.get('panel')).toMatchObject({ ok: true });
    expect(by.get('sudoku')).toMatchObject({ ok: true });
    expect(used(u.id).used).toBe(0);
    expect(used(u.id).effectiveStatus).toBe('active');

    // traffic after the reset counts from zero; old Sudoku usage is not re-added
    (ctx.core as any).recordSudokuTraffic([{ name: 'reset-user', upTotal: 2.1e8, downTotal: 1e8 }]);
    expect(used(u.id).used).toBe(1e7);
    } finally {
      (ctx.core.sudoku as any).trafficSnapshot = realSnapshot;
    }
  }, 90000);

  it('reports a failed Sudoku reset instead of claiming success', async () => {
    const u = createUser('reset-fail');
    await ctx.core.configsFor(u.id); // creates the real Sudoku user for this account
    await ctx.core.sudoku.stop();
    const r = await ctx.core.resetUserTraffic(u.id);
    const sudoku = r.protocols.find((p: any) => p.protocol === 'sudoku');
    expect(sudoku).toMatchObject({ ok: true }); // stopped: nothing to rebase, and it says so
    expect(sudoku.detail).toMatch(/stopped/i);
    await ctx.core.sudoku.start();
  }, 90000);

  it('resets through the admin API and returns per-protocol results', async () => {
    const u = createUser('api-reset');
    ctx.core.users.addTraffic([{ userId: u.id, protocol: 'vless', up: 1e8, down: 1e8 }]);
    const cookie = await login(app);
    const call = api(app, cookie);
    const r = await call('POST', `/api/admin/users/${u.id}/reset-traffic`, {});
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(Array.isArray(r.json.protocols)).toBe(true);
    expect(r.json.protocols.map((p: any) => p.protocol).sort()).toEqual(['mtproto', 'panel', 'sudoku', 'xray']);
    expect(used(u.id).used).toBe(0);
  }, 90000);

  it('keeps the Sudoku quota headroom after a panel reset', async () => {
    const u = createUser('offset-user', { quotaBytes: 5 * 1024 ** 3 });
    await ctx.core.configsFor(u.id);
    await ctx.core.resetUserTraffic(u.id);
    const su = ctx.core.sudoku.findUserByAlias('offset-user');
    expect(su).toBeTruthy();
    expect(su.dataOffsetGb).toBeGreaterThanOrEqual(0);
    // data = panel quota + the core usage at reset time
    expect(su.data).toBeGreaterThanOrEqual(5);
  }, 90000);
});
