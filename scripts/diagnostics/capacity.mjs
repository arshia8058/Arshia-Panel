import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DRIVER = process.env.DRIVER || 'node';
const N = Number(process.env.N || 1000);
const CONC = Number(process.env.CONC || 20);
const ITERS = Number(process.env.ITERS || 5);
const PORT = Number(process.env.PORT || (40000 + Math.floor(Math.random() * 1000)));
const ROOT = process.cwd();
const DATA = `/tmp/scratchpad/diag_${DRIVER}_${N}`;
const METRICS = `/tmp/scratchpad/metrics_${DRIVER}_${N}.jsonl`;
const RESULT_DIR = path.join(ROOT, 'scripts', 'diagnostics', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

// seed
console.log(`[capacity] seeding ${N} users (${DRIVER})...`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
const seed = spawn(process.execPath, ['scripts/diagnostics/seed.mjs'], {
  env: { ...process.env, DATA_DIR: DATA, DB_DRIVER: DRIVER, N: String(N) },
  stdio: 'inherit'
});
await new Promise((r, j) => { seed.on('exit', (c) => c === 0 ? r() : j(new Error('seed failed ' + c))); });

// spawn server
fs.rmSync(METRICS, { force: true });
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
  NO_COLOR: '1',
  DIAG_METRICS_FILE: METRICS,
  NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts/diagnostics/preload.mjs')}`
};
const child = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
const base = `http://127.0.0.1:${PORT}`;
async function waitReady() {
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok || r.status === 404) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('not ready\n' + log.slice(-3000));
}
await waitReady();
// login
let cookie = '';
async function call(method, url, payload) {
  const t = performance.now();
  const r = await fetch(base + url, { method, headers: { cookie, 'x-arshia-csrf': '1', ...(payload ? { 'content-type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
  const ms = performance.now() - t;
  const body = await r.text();
  const sc = r.headers.get('set-cookie'); if (sc) { const m = sc.match(/ar_session=[^;]+/); if (m) cookie = m[0]; }
  return { status: r.status, ms, body };
}
const login = await call('POST', '/api/auth/login', { username: 'bench', password: 'bench-pass-1234567890' });
if (login.status !== 200) throw new Error('login failed ' + login.status);

// pick a user id
const usersRes = JSON.parse((await call('GET', '/api/admin/users?pageSize=1')).body);
const uid = usersRes.items[0].id;
const subRes = JSON.parse((await call('GET', `/api/admin/users/${uid}`)).body);
const subPath = subRes.subscription?.urls?.[0]?.url ? new URL(subRes.subscription.urls[0].url).pathname : null;

const endpoints = [
  ['GET', '/api/admin/dashboard'],
  ['GET', '/api/admin/users?pageSize=20'],
  ['GET', `/api/admin/users/${uid}/configs`],
  ['GET', '/api/admin/config-catalog'],
  ['GET', '/api/admin/system/resources'],
];
if (subPath) endpoints.push(['GET', subPath]);

// warmup
for (const [m, u] of endpoints) await call(m, u);

// concurrent load
const allTimes = [];
let ok = 0, fail = 0;
const tStart = Date.now();
for (let it = 0; it < ITERS; it++) {
  const batch = [];
  for (let c = 0; c < CONC; c++) {
    const [m, u] = endpoints[c % endpoints.length];
    batch.push(call(m, u).then((r) => {
      allTimes.push(r.ms);
      if (r.status >= 200 && r.status < 400) ok++; else fail++;
    }).catch(() => { fail++; }));
  }
  await Promise.all(batch);
}
const tEnd = Date.now();

// read metrics
const metricsLines = fs.existsSync(METRICS) ? fs.readFileSync(METRICS, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const maxRss = metricsLines.reduce((a, m) => Math.max(a, m.rss), 0);
const maxHeap = metricsLines.reduce((a, m) => Math.max(a, m.heapUsed), 0);
const maxEld = metricsLines.reduce((a, m) => Math.max(a, m.eldMaxMs), 0);
const meanEld = metricsLines.length ? metricsLines.reduce((a, m) => a + m.eldMeanMs, 0) / metricsLines.length : 0;

allTimes.sort((a, b) => a - b);
const pct = (p) => allTimes[Math.min(allTimes.length - 1, Math.floor(allTimes.length * p))];
const result = {
  driver: DRIVER,
  users: N,
  conc: CONC,
  iters: ITERS,
  requests: allTimes.length,
  ok, fail,
  durationMs: tEnd - tStart,
  rps: (allTimes.length / ((tEnd - tStart) / 1000)).toFixed(1),
  latency: { median: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: pct(1) },
  memory: { maxRssMB: (maxRss / 1024 / 1024).toFixed(1), maxHeapMB: (maxHeap / 1024 / 1024).toFixed(1) },
  eventLoop: { meanLagMs: meanEld.toFixed(2), maxLagMs: maxEld.toFixed(2) },
  metricsSamples: metricsLines.length
};

const outFile = path.join(RESULT_DIR, `capacity_${DRIVER}_${N}.json`);
fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));

child.kill('SIGTERM');
await new Promise((r) => child.on('exit', r));
console.log('[capacity] done');
