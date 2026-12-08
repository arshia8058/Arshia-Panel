import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { openDatabase, type DB } from '../../src/db/database.js';
import { LogService } from '../../src/services/logging.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-log-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const count = (db: DB, where = '1=1', ...p: unknown[]) => (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where}`).get(...p) as { n: number }).n;

describe('LogService flood protection', () => {
  it('folds identical repeated events into a bounded number of rows plus one summary', async () => {
    const db = await openDatabase(path.join(tmp(), 'a.db'));
    const logs = new LogService(db, true, 1000);
    for (let i = 0; i < 20_000; i++) logs.event('error', 'process', 'Uncaught exception: write EPIPE');
    logs.stop();
    const rows = db.prepare("SELECT message FROM events WHERE category='process'").all() as { message: string }[];
    expect(rows.length).toBeLessThanOrEqual(6);
    expect(rows.some((r) => /repeated 19995 more times/.test(r.message))).toBe(true);
    expect(logs.suppressedTotal).toBe(19_995);
    db.close();
  });

  it('keeps distinct events and prunes to the row cap and by age', async () => {
    const db = await openDatabase(path.join(tmp(), 'b.db'));
    const logs = new LogService(db, true, 1000, { maxRows: 300, retentionDays: () => 7 });
    db.prepare('INSERT INTO events(ts, level, category, message, meta) VALUES (?, ?, ?, ?, ?)').run(Date.now() - 30 * 86_400_000, 'info', 'old', 'ancient', null);
    for (let i = 0; i < 1000; i++) logs.event('info', 'test', `distinct ${i}`);
    logs.flush();
    expect(count(db)).toBe(1001);
    const r = logs.autoPrune();
    expect(r.age).toBe(1);
    expect(count(db)).toBe(300);
    // the newest are kept
    expect(count(db, 'message = ?', 'distinct 999')).toBe(1);
    expect(count(db, 'message = ?', 'distinct 0')).toBe(0);
    logs.stop();
    db.close();
  });

  it('drops events logged re-entrantly instead of recursing', async () => {
    const db = await openDatabase(path.join(tmp(), 'c.db'));
    const logs = new LogService(db, true, 1000);
    let depth = 0;
    const orig = (logs as any).push.bind(logs);
    (logs as any).push = (e: any) => {
      depth++;
      logs.event('error', 'process', `nested ${depth}`); // what an error handler triggered by a console write would do
      orig(e);
    };
    logs.event('info', 'x', 'outer');
    logs.stop();
    expect(depth).toBe(1);
    expect(count(db)).toBe(1);
    db.close();
  });
});

describe('closed stdout (EPIPE)', () => {
  it('a server process whose stdout/stderr pipe is closed keeps running, does not loop and keeps the events table bounded', async () => {
    const dir = tmp();
    const root = path.resolve(__dirname, '../..');
    const cacheDir = path.join(root, 'node_modules', '.cache', 'arshia-test');
    fs.mkdirSync(cacheDir, { recursive: true });
    const entry = path.join(cacheDir, `epipe-${process.pid}.ts`);
    const bundle = path.join(cacheDir, `epipe-${process.pid}.mjs`);
    const src = (p: string) => JSON.stringify(path.join(root, 'src', p));
    fs.writeFileSync(
      entry,
      `
import fs from 'node:fs';
import { openDatabase } from ${src('db/database.ts')};
import { LogService } from ${src('services/logging.ts')};
import { guardStdio } from ${src('utils/stdio.ts')};
import { installProcessHandlers } from ${src('main.ts')};
const [dbFile, out] = process.argv.slice(2);
guardStdio();
const db = await openDatabase(dbFile);
const logs = new LogService(db, false, 50, { maxRows: 400 });
installProcessHandlers({ logs, db });
logs.start();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(300); // parent closes the pipe meanwhile
let i = 0;
const t0 = Date.now();
while (Date.now() - t0 < 1500) {
  logs.event('error', 'process', 'synthetic repeated error');
  logs.event('info', 'test', 'distinct ' + i++);
  console.log('plain console line ' + i);
  if (i % 50 === 0) await sleep(1);
}
// an uncaught EPIPE must be ignored, not logged (logging it writes to the dead pipe again)
setTimeout(() => { const e = new Error('write EPIPE'); e.code = 'EPIPE'; e.syscall = 'write'; throw e; }, 0);
await sleep(300);
logs.stop();
logs.autoPrune();
const q = (w) => db.prepare('SELECT COUNT(*) AS n FROM events WHERE ' + w).get().n;
fs.writeFileSync(out, JSON.stringify({ total: q('1=1'), flood: q("message = 'synthetic repeated error'"), pipeErrors: q("message LIKE '%EPIPE%' OR message LIKE '%ERR_STREAM%'"), loops: i }));
db.close();
process.exit(0);
`
    );
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: bundle, packages: 'external', logLevel: 'silent' });
    const out = path.join(dir, 'out.json');
    const child = spawn(process.execPath, [bundle, path.join(dir, 'e.db'), out], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    // close the reading end right away: every later write by the child fails with EPIPE
    child.stdout!.destroy();
    child.stderr!.destroy();
    const code = await new Promise<number | null>((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(-1);
      }, 15_000);
      child.on('exit', (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    if (!process.env.KEEP_EPIPE) { fs.rmSync(entry, { force: true }); fs.rmSync(bundle, { force: true }); }
    expect(code).toBe(0);
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(r.loops).toBeGreaterThan(100);
    expect(r.flood).toBeLessThanOrEqual(5);
    expect(r.total).toBeLessThanOrEqual(400);
    // errors caused by the dead pipe itself are never logged (logging them is what used to feed the loop)
    expect(r.pipeErrors).toBe(0);
  });
});

describe('settings migration (1.2.0 xhttpOnEdge)', () => {
  it('turns the old stored "off" on exactly once and keeps a later admin "off"', async () => {
    const { SettingsService } = await import('../../src/services/settings.js');
    const db = await openDatabase(path.join(tmp(), 'm.db'));
    // what 1.1.1/1.1.2 stored when Network was saved
    db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run('network', JSON.stringify({ xhttpOnEdge: false }));
    const s1 = new SettingsService(db);
    expect(s1.network.xhttpOnEdge).toBe(true);
    s1.update('network', { xhttpOnEdge: false }); // admin turns it off again
    const s2 = new SettingsService(db);
    expect(s2.network.xhttpOnEdge).toBe(false);
    db.close();
  });
});
