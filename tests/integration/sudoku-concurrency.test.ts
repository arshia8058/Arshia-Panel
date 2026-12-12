import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { SUDOKU_BIN, SUDOKU_BIN_MISSING, hasSudokuBin } from '../helpers/sudoku-bin.js';

// The core is an external binary; without SUDOKU_BIN (or ./data/bin/sudoku) this suite is skipped.
const binReady = hasSudokuBin();
if (!binReady) console.warn(`[sudoku] ${SUDOKU_BIN_MISSING}`);

describe.skipIf(!binReady)('Sudoku concurrency (temp data dir)', () => {
  let app: any;
  let ctx: any;
  let dataDir: string;

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    dataDir = r.dataDir;
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (!fs.existsSync(path.join(binDir, 'sudoku'))) {
      fs.copyFileSync(SUDOKU_BIN, path.join(binDir, 'sudoku'));
      fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    }
    const s = ctx.core.sudoku;
    s.setPort(39965);
    s.setControllerPort(39966);
    await s.ensureKeys();
    // Keep the service stopped so user mutations do not trigger process restarts during concurrency tests.
    await s.stop();
  }, 90000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  async function runPressure(n: number) {
    const s = ctx.core.sudoku;
    const aliases = Array.from({ length: n }, (_, i) => `pressure-${n}-${i}`);
    const results = await Promise.allSettled(aliases.map((alias) => s.createUser({ alias, data: 1 })));
    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    const users = s.listUsers();
    const createdAliases = new Set(users.map((u: any) => u.alias));
    expect(fulfilled).toBe(n);
    for (const alias of aliases) expect(createdAliases.has(alias)).toBe(true);
    expect(new Set(aliases).size).toBe(n);
  }

  it('creates users concurrently without duplicates', async () => {
    const s = ctx.core.sudoku;
    const n = 50;
    const aliases = Array.from({ length: n }, (_, i) => `concurrent-create-${i}`);
    const results = await Promise.allSettled(aliases.map((alias) => s.createUser({ alias, data: 1 })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(n);
    const stored = s.listUsers().map((u: any) => u.alias);
    for (const alias of aliases) expect(stored.filter((a: string) => a === alias)).toHaveLength(1);
  }, 120000);

  it('rejects duplicate aliases under concurrency', async () => {
    const s = ctx.core.sudoku;
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => s.createUser({ alias: 'duplicate-alias', data: 1 })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(s.listUsers().filter((u: any) => u.alias === 'duplicate-alias')).toHaveLength(1);
  }, 60000);

  it('handles concurrent updates to one user without corruption', async () => {
    const s = ctx.core.sudoku;
    const user = await s.createUser({ alias: 'concurrent-update', data: 0 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => s.updateUser(user.id, { data: i + 1 })));
    const updated = s.listUsers().find((u: any) => u.id === user.id);
    expect(updated).toBeTruthy();
    expect(typeof updated.data).toBe('number');
    expect(updated.data).toBeGreaterThanOrEqual(1);
    expect(updated.data).toBeLessThanOrEqual(20);
  }, 60000);

  it('handles concurrent syncUser calls for one username', async () => {
    const s = ctx.core.sudoku;
    await Promise.all(Array.from({ length: 20 }, () => s.syncUser({
      username: 'concurrent-sync',
      quotaBytes: 1024,
      expireAt: null,
      allowed: true,
      canConnect: true
    })));
    expect(s.listUsers().filter((u: any) => u.alias === 'concurrent-sync')).toHaveLength(1);
  }, 60000);

  it('allows reads during writes', async () => {
    const s = ctx.core.sudoku;
    const writes = Array.from({ length: 25 }, (_, i) => s.createUser({ alias: `read-write-${i}`, data: 1 }));
    const reads = Array.from({ length: 25 }, () => s.listUsers());
    const results = await Promise.all([...writes, ...reads]);
    expect(results.length).toBe(50);
  }, 60000);

  it('releases the lock after a failed operation', async () => {
    const s = ctx.core.sudoku;
    await expect(s.updateUser('missing-user', { data: 1 })).rejects.toThrow();
    const created = await s.createUser({ alias: 'after-failed-op', data: 1 });
    expect(created.alias).toBe('after-failed-op');
  }, 60000);

  it('runs pressure scenarios', async () => {
    for (const n of [5, 10, 25, 50, 100]) {
      await runPressure(n);
    }
  }, 300000);
});
