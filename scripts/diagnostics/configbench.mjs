import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DRIVER = process.env.DRIVER || 'node';
const N = Number(process.env.N || 1000);
const CONC = Number(process.env.CONC || 20);
const PORT = Number(process.env.PORT || (41000 + Math.floor(Math.random() * 1000)));
const ROOT = process.cwd();
const DATA = `/tmp/scratchpad/cfg_${DRIVER}_${N}`;
const RESULT_DIR = path.join(ROOT, 'scripts', 'diagnostics', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

// seed
console.log(`[configbench] seeding ${N}...`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
const seed = spawn(process.execPath, ['scripts/diagnostics/seed.mjs'], { env: { ...process.env, DATA_DIR: DATA, DB_DRIVER: DRIVER, N: String(N) }, stdio: 'inherit' });
await new Promise((r, j) => { seed.on('exit', (c) => c === 0 ? r() : j(new Error('seed ' + c))); });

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
const base = `http://127.0.0.1:${PORT}`;
async function waitReady() { for (let i = 0; i < 300; i++) { try { const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok || r.status === 404) return; } catch {} await new Promise((r) => setTimeout(r, 100)); } throw new Error('not ready\n' + log.slice(-2000)); }
await waitReady();
let cookie = '';
async function call(method, url) {
  const t = performance.now();
  const r = await fetch(base + url, { method, headers: { cookie, 'x-arshia-csrf': '1' } });
  const ms = performance.now() - t;
  const body = await r.text();
  const sc = r.headers.get('set-cookie'); if (sc) { const m = sc.match(/ar_session=[^;]+/); if (m) cookie = m[0]; }
  return { status: r.status, ms, body };
}
const login = await call('POST', '/api/auth/login?u=bench&p=bench-pass-1234567890'.replace('?u=bench&p=bench-pass-1234567890', ''));
// use proper login
await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify({ username: 'bench', password: 'bench-pass-1234567890' }) });
// re-login to set cookie
const lr = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1' }, body: JSON.stringify({ username: 'bench', password: 'bench-pass-1234567890' }) });
const sc0 = lr.headers.get('set-cookie'); if (sc0) { const m0 = sc0.match(/ar_session=[^;]+/); if (m0) cookie = m0[0]; }

// fetch user ids
const ids = [];
let page = 1;
while (ids.length < Math.min(N, 200)) {
  const r = JSON.parse((await call('GET', `/api/admin/users?pageSize=200&page=${page}`)).body);
  if (!r.items?.length) break;
  for (const u of r.items) ids.push(u.id);
  page++;
  if (ids.length >= 200) break;
}
const targetIds = ids.slice(0, 200);

// measure configs
const cfgTimes = [];
let ok = 0, fail = 0;
const t0 = Date.now();
for (let i = 0; i < targetIds.length; i += CONC) {
  const chunk = targetIds.slice(i, i + CONC);
  const res = await Promise.all(chunk.map((id) => call('GET', `/api/admin/users/${id}/configs`).then((r) => { cfgTimes.push(r.ms); if (r.status < 400) ok++; else fail++; }).catch(() => { fail++; })));
}
const cfgDur = Date.now() - t0;

// measure subscription delivery (first user)
const u0 = JSON.parse((await call('GET', `/api/admin/users/${targetIds[0]}`)).body);
const subUrl = u0.subscription?.urls?.[0]?.url;
const subPath = subUrl ? new URL(subUrl).pathname : null;
const subTimes = [];
if (subPath) {
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await fetch(base + subPath);
    subTimes.push(performance.now() - t);
  }
}
subTimes.sort((a, b) => a - b);

cfgTimes.sort((a, b) => a - b);
const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

const result = {
  driver: DRIVER,
  users: N,
  sampledUsers: targetIds.length,
  conc: CONC,
  config: {
    totalMs: cfgDur,
    rps: (targetIds.length / (cfgDur / 1000)).toFixed(1),
    latencyMs: { median: pct(cfgTimes, 0.5).toFixed(1), p90: pct(cfgTimes, 0.9).toFixed(1), max: pct(cfgTimes, 1).toFixed(1) },
    ok, fail
  },
  subscription: subPath ? {
    medianMs: pct(subTimes, 0.5).toFixed(1),
    p90Ms: pct(subTimes, 0.9).toFixed(1),
    maxMs: pct(subTimes, 1).toFixed(1)
  } : null
};
fs.writeFileSync(path.join(RESULT_DIR, `configbench_${DRIVER}_${N}.json`), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));

child.kill('SIGTERM');
await new Promise((r) => child.on('exit', r));
console.log('[configbench] done');
