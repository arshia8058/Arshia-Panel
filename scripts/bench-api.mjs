#!/usr/bin/env node
// Times the real production build over HTTP: boots dist/server/index.js on a throwaway data dir,
// logs in, and reports per-endpoint latency (median of N runs) plus a "cold start to first byte" number.
// Usage: node scripts/bench-api.mjs [--runs 12] [--json]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const runs = Number(args[args.indexOf('--runs') + 1]) || 12;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-bench-'));
const port = 39000 + Math.floor(Math.random() * 900);
const env = {
  ...process.env,
  PORT: String(port),
  DATA_DIR: dir,
  WEB_DIR: path.resolve('dist/web'),
  ADMIN_USERNAME: 'bench',
  ADMIN_PASSWORD: 'bench-pass-1234567890',
  LOG_LEVEL: 'warn',
  QUIET: '1',
  SELF_UPDATE: '0',
  DB_DRIVER: 'sqljs',
  // the direct endpoint must be known for any config to exist (a real install learns it from the admin's visit)
  FORCE_HOST: '203.0.113.10:39999',
  NO_COLOR: '1'
};

const child = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));

const base = `http://127.0.0.1:${port}`;
const t0 = Date.now();
async function waitReady() {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok || r.status === 404) return Date.now() - t0;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server never became ready\n${log.slice(-2000)}`);
}

let cookie = '';
let csrf = '';
async function call(method, url, payload) {
  const t = performance.now();
  const r = await fetch(base + url, {
    method,
    headers: { cookie, 'x-arshia-csrf': '1', ...(payload ? { 'content-type': 'application/json' } : {}) },
    body: payload ? JSON.stringify(payload) : undefined
  });
  const ms = performance.now() - t;
  const body = await r.text();
  for (const c of r.headers.getSetCookie?.() ?? []) {
    if (c.startsWith('ar_session=')) cookie = c.split(';')[0];
  }
  if (r.headers.get('x-arshia-csrf')) csrf = r.headers.get('x-arshia-csrf');
  return { ms, status: r.status, body };
}

const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const p90 = (a) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * 0.9))];
const f = (n) => `${n.toFixed(1)}ms`;

const readyMs = await waitReady();
const login = await call('POST', '/api/auth/login', { username: 'bench', password: 'bench-pass-1234567890' });
if (login.status !== 200) throw new Error(`login failed ${login.status} ${login.body.slice(0, 300)}`);

// a few users with a broad selection, so the config-heavy endpoints have real work to do
const cat = JSON.parse((await call('GET', '/api/admin/config-catalog')).body);
let lastCreated = null;
for (let i = 0; i < 8; i++) {
  // defaults (every selectable protocol/transport/security) — no Xray binary is needed to exercise this path
  const cr = await call('POST', '/api/admin/users', { username: `bench${i}`, allowedSchemes: ['http', 'https'] });
  if (cr.status !== 200) console.error(`create bench${i} -> ${cr.status} ${cr.body.slice(0, 200)}`);
  else lastCreated = JSON.parse(cr.body);
}
const users = JSON.parse((await call('GET', '/api/admin/users')).body);
if (!users.items?.length) console.error('no users:', JSON.stringify(users).slice(0, 300));
const firstUser = JSON.parse((await call('GET', `/api/admin/users/${users.items[0].id}`)).body);

const targets = [
  ['GET', '/api/admin/dashboard', 'dashboard'],
  ['GET', '/api/admin/users', 'users list'],
  ['GET', `/api/admin/users/${firstUser.id}/configs`, "one user's configs"],
  ['GET', '/api/admin/config-catalog', 'config catalog'],
  ['GET', '/api/admin/system/resources', 'resources'],
  ['GET', '/api/admin/ports', 'ports'],
  ['GET', '/api/admin/activity?limit=50', 'activity'],
  ['GET', '/api/admin/protocols', 'protocols'],
  ['GET', (() => { const u = firstUser.subscription?.urls?.[0]?.url; return u ? new URL(u).pathname : '/sub/none'; })(), 'subscription']
];

const rows = [];
let lastStatus = 0;
for (const [method, url, label] of targets) {
  const times = [];
  let bytes = 0;
  for (let i = 0; i < runs; i++) {
    const r = await call(method, url);
    times.push(r.ms);
    bytes = r.body.length;
    lastStatus = r.status;
  }
  rows.push({ label, ms: med(times), p90: p90(times), bytes, status: lastStatus });
}

console.log(`server ready in ${f(readyMs)}   (first HTTP answer, includes node boot)`);
console.log(`${'endpoint'.padEnd(22)}${'median'.padStart(10)}${'p90'.padStart(10)}${'size'.padStart(11)}`);
for (const r of rows) console.log(`${r.label.padEnd(22)}${f(r.ms).padStart(10)}${f(r.p90).padStart(10)}${(r.bytes / 1024).toFixed(1).padStart(9)}K`);
if (args.includes('--json')) console.log(JSON.stringify({ readyMs, rows }, null, 2));

child.kill('SIGTERM');
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* ignore */
}
