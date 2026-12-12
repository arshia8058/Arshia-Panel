import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { SUDOKU_BIN, SUDOKU_BIN_MISSING, hasSudokuBin } from '../helpers/sudoku-bin.js';

// The core is an external binary; without SUDOKU_BIN (or ./data/bin/sudoku) this suite is skipped.
const binReady = hasSudokuBin();
if (!binReady) console.warn(`[sudoku] ${SUDOKU_BIN_MISSING}`);

describe.skipIf(!binReady)('Sudoku subscription config', () => {
  let app: any;
  let ctx: any;
  let dataDir: string;
  let port = 38765;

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
    s.setPort(port);
    s.setControllerPort(port + 1);
    await s.ensureKeys();
    await s.start();
  }, 90000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('creates a sudoku user config with remaining volume and time in remark', async () => {
    const u = ctx.core.users.create({
      username: 'sudoku-user',
      allowedProtocols: ['sudoku'],
      quotaBytes: 2 * 1024 ** 3,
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
    expect(entries[0].link).toMatch(/^sudoku:\/\//);
    expect(entries[0].remark).toContain('Sudoku · sudoku-user');
    expect(entries[0].remark).toMatch(/GB left/);
    expect(entries[0].remark).toMatch(/d left/);
  }, 60000);

  it('does not expose config for expired user', async () => {
    const u = ctx.core.users.create({
      username: 'expired-sudoku-user',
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
});
