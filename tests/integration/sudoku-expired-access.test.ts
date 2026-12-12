import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { SUDOKU_BIN, SUDOKU_BIN_MISSING, hasSudokuBin } from '../helpers/sudoku-bin.js';

// The core is an external binary; without SUDOKU_BIN (or ./data/bin/sudoku) this suite is skipped.
const binReady = hasSudokuBin();
if (!binReady) console.warn(`[sudoku] ${SUDOKU_BIN_MISSING}`);

describe.skipIf(!binReady)('Sudoku expired access', () => {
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
    s.setPort(39865);
    s.setControllerPort(39866);
    await s.ensureKeys();
    await s.start();
  }, 90000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('allows access for an active user', async () => {
    const u = ctx.core.users.create({
      username: 'active-sudoku',
      allowedProtocols: ['sudoku'],
      quotaBytes: 1024 ** 3,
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
    const entries = await ctx.core.configsFor(u.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].protocol).toBe('sudoku');
  }, 60000);

  it('denies access for a time-expired user', async () => {
    const u = ctx.core.users.create({
      username: 'time-expired-sudoku',
      allowedProtocols: ['sudoku'],
      quotaBytes: 1024 ** 3,
      durationDays: 0,
      expireAt: Date.now() - 1000,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    const entries = await ctx.core.configsFor(u.id);
    expect(entries).toHaveLength(0);
  }, 60000);

  it('denies access for a volume-exhausted user', async () => {
    const u = ctx.core.users.create({
      username: 'volume-expired-sudoku',
      allowedProtocols: ['sudoku'],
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
    ctx.core.users.update(u.id, { /* keep */ });
    ctx.core.db.prepare('UPDATE users SET used_up = quota_bytes WHERE id = ?').run(u.id);
    const refreshed = ctx.core.users.get(u.id);
    expect(refreshed.effectiveStatus).toBe('limited');
    const entries = await ctx.core.configsFor(refreshed.id);
    expect(entries).toHaveLength(0);
  }, 60000);

  it('allows access for a user without expiry date', async () => {
    const u = ctx.core.users.create({
      username: 'no-expiry-sudoku',
      allowedProtocols: ['sudoku'],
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
    const entries = await ctx.core.configsFor(u.id);
    expect(entries).toHaveLength(1);
  }, 60000);

  it('restores access after renewal', async () => {
    const u = ctx.core.users.create({
      username: 'renewed-sudoku',
      allowedProtocols: ['sudoku'],
      quotaBytes: 1024 ** 3,
      durationDays: 0,
      expireAt: Date.now() - 1000,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    expect((await ctx.core.configsFor(u.id))).toHaveLength(0);
    ctx.core.users.update(u.id, { expireAt: Date.now() + 86_400_000 });
    const renewed = ctx.core.users.get(u.id);
    expect(renewed.effectiveStatus).toBe('active');
    const entries = await ctx.core.configsFor(renewed.id);
    expect(entries).toHaveLength(1);
  }, 60000);

  it('denies direct subscription config for expired user', async () => {
    const u = ctx.core.users.create({
      username: 'direct-expired-sudoku',
      allowedProtocols: ['sudoku'],
      quotaBytes: 1024 ** 3,
      durationDays: 0,
      expireAt: Date.now() - 1000,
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
    const res = await app.inject({ method: 'GET', url: `/sub/${token}?i=0` });
    expect(res.statusCode).toBe(404);
  }, 60000);

  it('denies access after exact expiry boundary', async () => {
    const expiresAt = Date.now() + 50;
    const u = ctx.core.users.create({
      username: 'boundary-sudoku',
      allowedProtocols: ['sudoku'],
      quotaBytes: 1024 ** 3,
      durationDays: 0,
      expireAt: expiresAt,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: []
    });
    await new Promise((r) => setTimeout(r, 120));
    const entries = await ctx.core.configsFor(u.id);
    expect(entries).toHaveLength(0);
  }, 60000);
});
