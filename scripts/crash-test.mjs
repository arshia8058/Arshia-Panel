#!/usr/bin/env node
// Hard-kill crash test on a throwaway data directory (never the real data folder).
// A child process performs a credit/user operation (or several) and is killed with SIGKILL
// before any graceful shutdown. A second process opens the same database and checks invariants.
//
// Usage: node scripts/crash-test.mjs [--driver sqljs|node|both]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');
const GiB = 1024 ** 3;

function runChild(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [self, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code, signal) => resolve({ code, signal, out, err }));
  });
}

async function open(dir, driver) {
  const { loadConfig } = await import(path.join(root, 'dist/server/config.js'));
  const { createContext } = await import(path.join(root, 'dist/server/context.js'));
  const config = loadConfig({ dataDir: dir, quiet: true, webDir: path.join(dir, 'no-web'), selfUpdate: false, dbDriver: driver });
  return createContext(config);
}

if (process.argv.includes('--child')) {
  const mode = process.env.CRASH_MODE;
  const driver = process.env.CRASH_DRIVER;
  const dir = process.env.CRASH_DIR;
  const ctx = await open(dir, driver);
  const op = await ctx.auth.createAdmin('crash-op', 'Crash-Pass-123', 'operator', -1);
  ctx.db.prepare('UPDATE admins SET quota_bytes = ? WHERE id = ?').run(500 * GiB, op.id);
  ctx.db.flush();
  const mk = (i) =>
    ctx.core.users.create({
      username: `crash-u${i}`,
      quotaBytes: 10 * GiB,
      expireAt: null,
      durationDays: 30,
      startOnFirstUse: false,
      allowedProtocols: ['vless'],
      deviceLimit: 0,
      note: '',
      resetPeriod: 'none',
      createdBy: op.id,
      configCount: 1
    });
  if (mode === 'setup') {
    // kill after admin + quota are persisted, before any user exists
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, mode, expectedUsers: 0, expectedReserved: 0 }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'release') {
    const u = ctx.operators.withReservation(op.id, 10 * GiB, () => mk(1));
    ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, u.id);
    const released = ctx.operators.releaseExpired();
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, userId: u.id, released, mode, expectedUsers: 1, expectedReserved: 0 }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'burst') {
    const ids = [];
    for (let i = 0; i < 40; i++) ids.push(ctx.operators.withReservation(op.id, 10 * GiB, () => mk(i)).id);
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, ids, mode, expectedUsers: 40, expectedReserved: 40 * 10 * GiB }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'partial-burst') {
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(ctx.operators.withReservation(op.id, 10 * GiB, () => mk(i)).id);
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, ids, mode, expectedUsers: 20, expectedReserved: 20 * 10 * GiB }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'renewal') {
    const u = ctx.operators.withReservation(op.id, 10 * GiB, () => mk(1));
    ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() - 1000, u.id);
    ctx.operators.releaseExpired();
    // renew: reserve again, and move expiry to the future so it is not released again
    ctx.operators.reserveRenewal(u.id);
    ctx.db.prepare('UPDATE users SET expire_at = ? WHERE id = ?').run(Date.now() + 30 * 86400000, u.id);
    ctx.db.flush();
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, userId: u.id, mode, expectedUsers: 1, expectedReserved: 10 * GiB }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'multi-write') {
    // several distinct users created one after another; kill after 5 of 10
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(ctx.operators.withReservation(op.id, 10 * GiB, () => mk(i)).id);
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, ids, mode, expectedUsers: 5, expectedReserved: 5 * 10 * GiB }));
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'kill-mid-tx') {
    // crash INSIDE the transaction, before it commits: the write must roll back entirely
    try {
      ctx.operators.withReservation(op.id, 10 * GiB, () => {
        const u = mk(1);
        fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, userId: u.id, mode, expectedUsers: 0, expectedReserved: 0 }));
        process.kill(process.pid, 'SIGKILL');
        return u;
      });
    } catch {
      /* unreachable: SIGKILL terminates first */
    }
  } else if (mode === 'during-flush') {
    // create a user, then call flush explicitly and kill immediately (tests crash at flush time)
    const u = ctx.operators.withReservation(op.id, 10 * GiB, () => mk(1));
    ctx.db.flush();
    fs.writeFileSync(path.join(dir, 'crash.json'), JSON.stringify({ opId: op.id, userId: u.id, mode, expectedUsers: 1, expectedReserved: 10 * GiB }));
    process.kill(process.pid, 'SIGKILL');
  }
} else if (process.argv.includes('--verify')) {
  const driver = process.env.CRASH_DRIVER;
  const dir = process.env.CRASH_DIR;
  const ctx = await open(dir, driver);
  const op = ctx.db.prepare("SELECT id FROM admins WHERE username = 'crash-op'").get();
  const credit = ctx.operators.credit(op.id);
  const releasedAgain = ctx.operators.releaseExpired();
  const sum = Number(ctx.db.prepare('SELECT COALESCE(SUM(quota_bytes), 0) n FROM users WHERE created_by = ? AND quota_released = 0').get(op.id).n);
  const users = Number(ctx.db.prepare('SELECT COUNT(*) c FROM users WHERE created_by = ?').get(op.id).c);
  const ledger = Number(ctx.db.prepare("SELECT COUNT(*) c FROM operator_ledger WHERE admin_id = ? AND action = 'quota.release'").get(op.id).c);
  const integrity = ctx.db.pragma('integrity_check', { simple: true });
  const after = ctx.operators.credit(op.id);
  console.log(JSON.stringify({ driver, credit, after, releasedAgain, sum, users, ledger, integrity }));
  await ctx.close();
} else {
  const arg = process.argv[process.argv.indexOf('--driver') + 1];
  const drivers = arg === 'sqljs' || arg === 'node' ? [arg] : ['sqljs', 'node'];
  const modes = ['setup', 'release', 'burst', 'partial-burst', 'renewal', 'multi-write', 'during-flush', 'kill-mid-tx'];
  let failed = 0;
  let total = 0;
  for (const driver of drivers) {
    for (const mode of modes) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `arshia-crash-${driver}-${mode}-`));
      const env = { CRASH_MODE: mode, CRASH_DRIVER: driver, CRASH_DIR: dir, ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'Owner-Pass-123' };
      const w = await runChild(['--child'], env);
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(dir, 'crash.json'), 'utf8'));
      } catch {
        console.log(`FAIL ${driver}/${mode}: no crash.json\\n${w.out}\\n${w.err}`);
        failed++;
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const v = await runChild(['--verify'], env);
      let result;
      try {
        result = JSON.parse(v.out.trim().split('\\n').pop());
      } catch {
        console.log(`FAIL ${driver}/${mode}: verifier did not return JSON\\n${v.out}\\n${v.err}`);
        failed++;
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      total++;
      const problems = [];
      if (w.signal !== 'SIGKILL') problems.push(`writer did not die by SIGKILL (signal ${w.signal}, code ${w.code})`);
      if (result.integrity !== 'ok') problems.push(`integrity_check = ${result.integrity}`);
      if (result.releasedAgain !== 0) problems.push(`releaseExpired after restart returned ${result.releasedAgain}`);
      if (result.credit.total !== 500 * GiB) problems.push(`total credit ${result.credit.total}`);
      if (result.credit.reserved !== result.sum) problems.push(`reserved ${result.credit.reserved} != sum ${result.sum}`);
      if (result.credit.free !== 500 * GiB - result.sum) problems.push(`free ${result.credit.free} != expected ${500 * GiB - result.sum}`);
      if (result.users !== meta.expectedUsers) problems.push(`users ${result.users} != expected ${meta.expectedUsers}`);
      if (result.credit.reserved !== meta.expectedReserved) problems.push(`reserved ${result.credit.reserved} != expected ${meta.expectedReserved}`);
      // no double release: ledger count for release mode should be 1
      if (mode === 'release' && result.ledger !== 1) problems.push(`quota.release ledger rows ${result.ledger}`);
      // renewal should have reserved back
      if (mode === 'renewal' && result.credit.reserved !== 10 * GiB) problems.push(`renewal reserved ${result.credit.reserved}`);
      console.log(`${problems.length ? 'FAIL' : 'PASS'} ${driver}/${mode} users=${result.users} reserved=${result.credit.reserved} integrity=${result.integrity}`);
      if (problems.length) {
        failed++;
        for (const p of problems) console.log(`  - ${p}`);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log(`\n${total - failed}/${total} scenarios passed`);
  process.exit(failed ? 1 : 0);
}
