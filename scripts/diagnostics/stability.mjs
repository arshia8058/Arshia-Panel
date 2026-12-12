import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DRIVER = process.env.DRIVER || 'node';
const N = Number(process.env.N || 1000);
const PORT = Number(process.env.PORT || (42000 + Math.floor(Math.random() * 1000)));
const DURATION = Number(process.env.DURATION || 30000);
const ROOT = process.cwd();
const DATA = `/tmp/scratchpad/stab_${DRIVER}_${N}`;
const RESULT_DIR = path.join(ROOT, 'scripts', 'diagnostics', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
const seed = spawn(process.execPath, ['scripts/diagnostics/seed.mjs'], { env: { ...process.env, DATA_DIR: DATA, DB_DRIVER: DRIVER, N: String(N) }, stdio: 'ignore' });
await new Promise((r, j) => { seed.on('exit', (c) => c === 0 ? r() : j(new Error('seed ' + c))); });

function startServer() {
  const env = {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: DATA,
    WEB_DIR: path.join(ROOT, 'dist', 'web'),
    ADMIN_USERNAME: 'bench',
    ADMIN_PASSWORD: 'bench-pass-1234567890',
    LOG_LEVEL: 'warn',
    QUIET: '1',
    SELF_UPDATE: '0',
    DB_DRIVER: DRIVER,
    FORCE_HOST: '203.0.113.10:39999',
    NO_COLOR: '1'
  };
  const child = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  return { child, log: () => log };
}

let { child, log } = startServer();
const base = `http://127.0.0.1:${PORT}`;
async function waitReady() { for (let i = 0; i < 300; i++) { try { const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok || r.status === 404) return; } catch {} await new Promise((r) => setTimeout(r, 100)); } throw new Error('not ready\n' + log().slice(-2000)); }
await waitReady();
let cookie = '';
const lr = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify({ username: 'bench', password: 'bench-pass-1234567890' }) });
    const sc = lr.headers.get('set-cookie'); if (sc) { const m = sc.match(/ar_session=[^;]+/); if (m) cookie = m[0]; }

const urls = ['/api/admin/dashboard', '/api/admin/users?pageSize=25', '/api/admin/config-catalog', '/api/admin/system/resources'];
let ok = 0, fail = 0, restarts = 0;
const tStart = Date.now();
let memStart = process.memoryUsage().rss;
const errors = [];

// soak
while (Date.now() - tStart < DURATION) {
  const batch = [];
  for (let c = 0; c < 10; c++) {
    const u = urls[c % urls.length];
    batch.push(fetch(base + u, { headers: { cookie } }).then((r) => { if (r.ok) ok++; else { fail++; if (!globalThis._sc) globalThis._sc={}; globalThis._sc[r.status]=(globalThis._sc[r.status]||0)+1; } }).catch((e) => { fail++; errors.push(String(e)); }));
  }
  await Promise.all(batch);
  // restart halfway
  if (Date.now() - tStart > DURATION / 2 && restarts === 0) {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    ({ child, log } = startServer());
    await waitReady();
    const lr2 = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify({ username: 'bench', password: 'bench-pass-1234567890' }) });
    const sc2 = lr2.headers.get('set-cookie'); if (sc2) { const m2 = sc2.match(/ar_session=[^;]+/); if (m2) cookie = m2[0]; }
    restarts++;
  }
}

child.kill('SIGTERM');
await new Promise((r) => child.on('exit', r));

const result = {
  driver: DRIVER,
  users: N,
  durationMs: Date.now() - tStart,
  requests: ok + fail,
  ok, fail,
  restarts,
  errorsSample: errors.slice(0, 5)
};
fs.writeFileSync(path.join(RESULT_DIR, `stability_${DRIVER}_${N}.json`), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log('[stability] done');
