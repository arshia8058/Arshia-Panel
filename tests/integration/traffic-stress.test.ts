import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

// Stress test: the real CoreService collect/reset path and the real SQLite database, with a controlled Sudoku
// controller counter (the only test double). It looks for double counting, negative usage, a lost baseline and
// cross-user damage while collects and resets overlap.
describe('Traffic concurrency stress', () => {
  let app: any;
  let ctx: any;
  const USERS = 8;
  const ROUNDS = 120;
  const counters = new Map<string, { up: number; down: number }>();
  let failRead = false;
  const ids: number[] = [];
  const names: string[] = [];
  const totalIn = new Map<string, number>();

  // deterministic PRNG so a failure can be reproduced
  let seed = 0x2f6e2b1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];

  const snapshot = async () => {
    if (failRead) return { ok: false, users: [], error: 'controller timeout (test)' };
    return {
      ok: true,
      error: null,
      users: [...counters.entries()].map(([name, c]) => ({ name, upTotal: c.up, downTotal: c.down, used: 0, limit: 0 }))
    };
  };

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    const binDir = path.join(r.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync('/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku', path.join(binDir, 'sudoku'));
    fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    await ctx.core.sudoku.ensureKeys();
    for (let i = 0; i < USERS; i++) {
      const u = ctx.core.users.create({
        username: `stress-${i}`, allowedProtocols: ['sudoku'], quotaBytes: 100 * 1024 ** 3, durationDays: 30,
        startOnFirstUse: false, resetPeriod: 'none', deviceLimit: 0, connLimitEnabled: false, note: '',
        allowedSchemes: [], allowedSecurities: [], allowedTransports: []
      });
      await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
      ids.push(u.id);
      names.push(u.username);
      counters.set(u.username, { up: 0, down: 0 });
    }
    // first observation stores the baseline at zero
    (ctx.core.sudoku as any).trafficSnapshot = snapshot;
    await ctx.core.collectTraffic();
  }, 90000);

  afterAll(async () => {
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('never double counts, never goes negative and keeps users apart under concurrent collect/reset', async () => {
    const baseline = new Map<number, { up: number; down: number }>();
    for (const id of ids) baseline.set(id, { up: 0, down: 0 });
    let resets = 0;
    let collects = 0;

    for (let round = 0; round < ROUNDS; round++) {
      // traffic arrives while the next operations are already running
      for (let k = 0; k < 3; k++) {
        const name = pick(names);
        const c = counters.get(name)!;
        const du = Math.floor(rnd() * 5000);
        const dd = Math.floor(rnd() * 5000);
        c.up += du;
        c.down += dd;
        totalIn.set(name, (totalIn.get(name) ?? 0) + du + dd);
      }
      const ops: Array<Promise<unknown>> = [ctx.core.collectTraffic(), ctx.core.collectTraffic()];
      collects += 2;
      if (round % 7 === 0) {
        const id = pick(ids);
        ops.push(ctx.core.resetUsersTraffic([id]).then(() => {
          // after the reset resolves the controller counters are unchanged; this is the new baseline
          const name = names[ids.indexOf(id)];
          const c = counters.get(name)!;
          baseline.set(id, { up: c.up, down: c.down });
          resets++;
        }));
      }
      if (round % 11 === 0) {
        const a = pick(ids);
        const b = pick(ids);
        ops.push(ctx.core.resetUsersTraffic([a, b]).then(() => {
          for (const id of [a, b]) {
            const c = counters.get(names[ids.indexOf(id)])!;
            baseline.set(id, { up: c.up, down: c.down });
            resets++;
          }
        }));
      }
      await Promise.all(ops);
    }

    // quiescent final read: every counter increment must be charged exactly once
    await ctx.core.collectTraffic();
    const rows = ctx.core.users.all().filter((u: any) => ids.includes(u.id));
    for (const u of rows) {
      const c = counters.get(u.username)!;
      const b = baseline.get(u.id)!;
      const expected = (c.up - b.up) + (c.down - b.down);
      expect(u.used).toBeGreaterThanOrEqual(0);
      expect(u.used).toBe(expected);
      // the log keeps the full history (a reset does not delete it), so it must equal every increment exactly once
      const logs = ctx.db.prepare("SELECT COALESCE(SUM(up + down), 0) AS n FROM traffic_logs WHERE user_id = ? AND protocol = 'sudoku'").get(u.id) as any;
      expect(Number(logs.n)).toBe(totalIn.get(u.username) ?? 0);
    }
    const integrity = ctx.db.prepare('PRAGMA integrity_check').get() as any;
    expect(Object.values(integrity)[0]).toBe('ok');
    expect(collects).toBe(ROUNDS * 2);
    expect(resets).toBeGreaterThan(10);
  }, 180000);

  it('does not advance the baseline or record zero when the controller read fails', async () => {
    const id = ids[0];
    const name = names[0];
    const before = ctx.core.users.get(id).used;
    const c = counters.get(name)!;
    c.up += 10_000;
    failRead = true;
    const r = await ctx.core.collectTraffic();
    expect(r.sudokuError).toMatch(/timeout/i);
    expect(ctx.core.users.get(id).used).toBe(before);
    failRead = false;
    await ctx.core.collectTraffic();
    // the traffic that arrived during the failed read is counted once, not lost and not doubled
    expect(ctx.core.users.get(id).used).toBe(before + 10_000);
    await ctx.core.collectTraffic();
    expect(ctx.core.users.get(id).used).toBe(before + 10_000);
  }, 90000);

  it('survives a user deletion during a collection', async () => {
    const victim = ids[ids.length - 1];
    const pending = ctx.core.collectTraffic();
    ctx.core.users.delete(victim);
    await expect(pending).resolves.toBeDefined();
    expect(ctx.core.users.get(victim)).toBeNull();
    const integrity = ctx.db.prepare('PRAGMA integrity_check').get() as any;
    expect(Object.values(integrity)[0]).toBe('ok');
  }, 60000);
});
