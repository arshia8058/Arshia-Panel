import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { SudokuService } from '../../src/services/sudoku.js';
import { SUDOKU_BIN, SUDOKU_BIN_MISSING, hasSudokuBin } from '../helpers/sudoku-bin.js';

// The core is an external binary; without SUDOKU_BIN (or ./data/bin/sudoku) this suite is skipped.
const binReady = hasSudokuBin();
if (!binReady) console.warn(`[sudoku] ${SUDOKU_BIN_MISSING}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let app: any;
let ctx: any;
let dataDir: string;
let sudoku: any;
let basePort = 28765;

function lockFile() {
  return path.join(dataDir, 'sudoku', 'sudoku.lock');
}
function configFile() {
  return path.join(dataDir, 'sudoku', 'config.json');
}
function ensureBinary() {
  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (!fs.existsSync(path.join(binDir, 'sudoku'))) {
    fs.copyFileSync(SUDOKU_BIN, path.join(binDir, 'sudoku'));
    fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
  }
}

async function ensureRunning() {
  if (sudoku.state !== 'running') {
    await sudoku.start();
  }
}
async function ensureStopped() {
  if (sudoku.state !== 'stopped') {
    await sudoku.stop();
  }
}

describe.skipIf(!binReady)('SudokuService reliability', () => {
  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    dataDir = r.dataDir;
    ensureBinary();
    sudoku = ctx.core.sudoku;
    sudoku.setPort(basePort);
    sudoku.setControllerPort(basePort + 1);
    await sudoku.ensureKeys();
    basePort += 100;
  }, 60000);

  afterAll(async () => {
    try { await sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('writeConfig reports change and does not rewrite unchanged content', async () => {
    await ensureStopped();
    const first = sudoku.writeConfig();
    expect(first).toBe(true);
    const st1 = fs.statSync(configFile());
    await sleep(20);
    const second = sudoku.writeConfig();
    const st2 = fs.statSync(configFile());
    expect(second).toBe(false);
    expect(st2.mtimeMs).toBe(st1.mtimeMs);
    const parsed = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(parsed.mode).toBe('server');
  }, 20000);

  it('writeConfig reports and writes on real change', async () => {
    await ensureStopped();
    const before = fs.statSync(configFile()).mtimeMs;
    await sleep(20);
    sudoku.setPort(sudoku.port() + 1);
    const changed = sudoku.writeConfig();
    expect(changed).toBe(true);
    const after = fs.statSync(configFile()).mtimeMs;
    expect(after).toBeGreaterThan(before);
    const parsed = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(parsed.local_port).toBe(sudoku.port());
  }, 20000);

  it('does not restart while running when config is unchanged', async () => {
    await ensureStopped();
    sudoku.setPort(sudoku.port() + 1);
    sudoku.writeConfig();
    await ensureRunning();
    const pidBefore = sudoku.pid;
    const changed = sudoku.writeConfig();
    expect(changed).toBe(false);
    await sleep(300);
    expect(sudoku.pid).toBe(pidBefore);
    expect(sudoku.state).toBe('running');
    await ensureStopped();
  }, 30000);

  it('restarts while running when config changes through a user operation', async () => {
    await ensureStopped();
    await ensureRunning();
    const pidBefore = sudoku.pid;
    const user = await sudoku.createUser({ alias: 'restart-user', data: 1 });
    expect(user.alias).toBe('restart-user');
    // createUser triggers restart on changed config
    await sleep(500);
    expect(sudoku.state).toBe('running');
    expect(sudoku.pid).not.toBe(pidBefore);
    await ensureStopped();
  }, 30000);

  it('crash recovery restarts after backoff delay', async () => {
    await ensureStopped();
    (sudoku as any).restartAttempts = 0;
    await ensureRunning();
    const pidBefore = sudoku.pid;
    process.kill(sudoku.pid, 'SIGKILL');
    await sleep(6500);
    expect(sudoku.state).toBe('running');
    expect(sudoku.pid).not.toBe(pidBefore);
    expect(sudoku.pid).not.toBeNull();
  }, 20000);

  it('stops restarting after 5 crash attempts', async () => {
    await ensureStopped();
    (sudoku as any).restartAttempts = 5;
    await ensureRunning();
    const pidBefore = sudoku.pid;
    process.kill(sudoku.pid, 'SIGKILL');
    await sleep(6500);
    expect(sudoku.state).toBe('error');
    expect(sudoku.pid).toBeNull();
    (sudoku as any).restartAttempts = 0;
    await ensureStopped();
  }, 20000);

  it('resets restart attempts after 30 seconds of stability', async () => {
    await ensureStopped();
    (sudoku as any).restartAttempts = 3;
    await ensureRunning();
    await sleep(31000);
    expect((sudoku as any).restartAttempts).toBe(0);
    await ensureStopped();
  }, 45000);

  it('lock blocks a second live process using the same data dir', async () => {
    await ensureStopped();
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    fs.writeFileSync(lockFile(), String(sleeper.pid));
    const second = new SudokuService(dataDir, ctx.settings, ctx.box, ctx.logs);
    second.setPort(basePort + 200);
    second.setControllerPort(basePort + 201);
    await expect(second.start()).rejects.toThrow(/already managed/);
    try { sleeper.kill(); } catch { /* ignore */ }
    await sleep(100);
    // stale lock cleanup after the holder is gone
    fs.writeFileSync(lockFile(), String(sleeper.pid));
    await second.start();
    expect(second.state).toBe('running');
    await second.stop();
  }, 30000);

  it('clears stale lock left after a crashed process', async () => {
    await ensureStopped();
    fs.writeFileSync(lockFile(), '999999');
    await ensureRunning();
    expect(sudoku.state).toBe('running');
    expect(fs.readFileSync(lockFile(), 'utf8').trim()).toBe(String(process.pid));
    await ensureStopped();
    expect(fs.existsSync(lockFile())).toBe(false);
  }, 30000);

  it('lock is released after normal stop', async () => {
    await ensureStopped();
    await ensureRunning();
    await ensureStopped();
    expect(fs.existsSync(lockFile())).toBe(false);
  }, 30000);

  it('concurrent user operations keep config valid and avoid unnecessary restarts when stopped', async () => {
    await ensureStopped();
    const aliases = ['concurrent-a', 'concurrent-b', 'concurrent-c'];
    await Promise.all(aliases.map((a) => sudoku.createUser({ alias: a, data: 1 })));
    const users = sudoku.listUsers().map((u: any) => u.alias);
    for (const a of aliases) expect(users).toContain(a);
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(Array.isArray(cfg.users)).toBe(true);
    expect(cfg.users.length).toBeGreaterThanOrEqual(aliases.length);
    // state remained stopped, so no restarts were triggered by these calls
    expect(sudoku.state).toBe('stopped');
  }, 60000);

  it('concurrent writeConfig calls do not corrupt config', async () => {
    await ensureStopped();
    await Promise.all(Array.from({ length: 10 }, () => Promise.resolve(sudoku.writeConfig())));
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(cfg.mode).toBe('server');
  }, 20000);
});
