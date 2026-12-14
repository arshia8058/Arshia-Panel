import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

// Sudoku controller counters are cumulative since the core started. The panel stores a durable baseline per
// panel user and only ever adds a non-negative delta, so a restart or a repeated read cannot duplicate traffic.
describe('Sudoku traffic integrity', () => {
  let app: any;
  let ctx: any;
  let dataDir: string;

  const createUser = (name: string) => ctx.core.users.create({
    username: name, allowedProtocols: ['sudoku'], quotaBytes: 10 * 1024 ** 3, durationDays: 30, startOnFirstUse: false,
    resetPeriod: 'none', deviceLimit: 0, connLimitEnabled: false, note: '', allowedSchemes: [], allowedSecurities: [], allowedTransports: []
  });
  const used = (id: number) => ctx.core.users.get(id).used;
  const charge = (name: string, up: number, down: number) => (ctx.core as any).recordSudokuTraffic([{ name, upTotal: up, downTotal: down }]);

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    dataDir = r.dataDir;
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync('/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku', path.join(binDir, 'sudoku'));
    fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    await ctx.core.sudoku.ensureKeys();
  }, 60000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('stores the first observation as a baseline without backfilling old traffic', async () => {
    const u = createUser('baseline-user');
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    expect(charge('baseline-user', 5_000, 7_000)).toBe(false);
    expect(used(u.id)).toBe(0);
  }, 60000);

  it('adds only the delta and never counts the same read twice', async () => {
    const u = createUser('delta-user');
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    charge('delta-user', 1_000, 500);
    charge('delta-user', 1_600, 900);
    expect(used(u.id)).toBe(1_000);
    charge('delta-user', 1_600, 900);
    expect(used(u.id)).toBe(1_000);
    charge('delta-user', 2_000, 1_000);
    expect(used(u.id)).toBe(1_500);
  }, 60000);

  it('treats a lower counter as a core restart and counts only the new epoch', async () => {
    const u = createUser('restart-user');
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    charge('restart-user', 10_000, 10_000);
    charge('restart-user', 12_000, 13_000);
    expect(used(u.id)).toBe(5_000);
    // the core restarted: counters begin at zero again
    charge('restart-user', 400, 100);
    expect(used(u.id)).toBe(5_500);
    expect(used(u.id)).toBeGreaterThanOrEqual(5_000);
  }, 60000);

  it('charges the panel id even when the controller name is not the username', async () => {
    // a standalone account already owns the name, so the panel account gets a suffixed alias
    await ctx.core.sudoku.createUser({ alias: 'collide', data: 1 });
    const u = createUser('collide');
    const linked = await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    expect(linked!.alias).toBe(`collide-u${u.id}`);
    charge(linked!.alias, 0, 0); // baseline
    charge(linked!.alias, 100, 200);
    expect(used(u.id)).toBe(300);
    const solo = ctx.core.sudoku.findUserByAlias('collide')!;
    expect(solo.panelUserId).toBeNull();
  }, 60000);

  it('ignores a controller name that belongs to a standalone account', async () => {
    await ctx.core.sudoku.createUser({ alias: 'solo-only', data: 1 });
    const before = ctx.core.users.all().reduce((n: number, u: any) => n + u.used, 0);
    charge('solo-only', 1_000, 1_000);
    expect(ctx.core.users.all().reduce((n: number, u: any) => n + u.used, 0)).toBe(before);
  }, 60000);

  it('resets the panel usage and the Sudoku quota in one safe operation', async () => {
    const s = ctx.core.sudoku;
    s.setPort(39665);
    s.setControllerPort(39666);
    await s.start();
    const u = createUser('reset-user');
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    // the config write restarts the core: wait for two ready reads in a row before the reset
    let ready = 0;
    for (let i = 0; i < 40 && ready < 2; i++) {
      ready = (await s.trafficSnapshot()).ok ? ready + 1 : 0;
      if (ready < 2) await new Promise((r) => setTimeout(r, 250));
    }
    charge('reset-user', 0, 0); // first read stores the baseline
    charge('reset-user', 1_000, 2_000);
    expect(used(u.id)).toBe(3_000);
    const [r] = await ctx.core.resetUsersTraffic([u.id]);
    expect(used(u.id)).toBe(0);
    expect(r.protocols.find((p: any) => p.protocol === 'panel')!.ok).toBe(true);
    expect(r.protocols.find((p: any) => p.protocol === 'sudoku')!.ok).toBe(true);
    const su = ctx.core.sudoku.findUserByPanelId(u.id)!;
    expect(su.dataOffsetGb ?? 0).toBeGreaterThanOrEqual(0);
    // a repeated reset stays consistent
    const [again] = await ctx.core.resetUsersTraffic([u.id]);
    expect(used(u.id)).toBe(0);
    expect(again.protocols.every((p: any) => p.ok)).toBe(true);
  }, 90000);

  it('reports a failed controller read instead of zero traffic', async () => {
    await ctx.core.sudoku.stop();
    const snap = await ctx.core.sudoku.trafficSnapshot();
    expect(snap.ok).toBe(false);
    expect(snap.error).toMatch(/stopped|state/i);
    expect(snap.users).toHaveLength(0);
  }, 60000);
});
