#!/usr/bin/env node
/**
 * Smoke test for the release ZIP: extract into an empty folder (no node_modules), run `node index.js`
 * exactly as a host would, then check health, the database driver, login, user creation and the
 * subscription endpoint. Usage: node scripts/smoke-release.mjs --zip release/Arshia-Panel-v1.0.0.zip [--expect-driver node|sqljs]
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const zip = path.resolve(arg('zip'));
const expect = arg('expect-driver');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-smoke-'));
execFileSync('unzip', ['-q', zip, '-d', dir]);
if (fs.existsSync(path.join(dir, 'node_modules'))) throw new Error('release must not contain node_modules');
for (const f of ['index.js', 'package.json', 'public/index.html', 'sql-wasm.wasm']) if (!fs.existsSync(path.join(dir, f))) throw new Error(`missing ${f}`);
const port = 31000 + Math.floor(Math.random() * 2000);
const p = spawn(process.execPath, ['index.js'], { cwd: dir, env: { ...process.env, SERVER_PORT: String(port), ADMIN_USERNAME: 'smoke', ADMIN_PASSWORD: 'Smoke-Pass-123', FORCE_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
p.stdout.on('data', (d) => (log += d));
p.stderr.on('data', (d) => (log += d));
const fail = (m) => { console.error(log.slice(-4000)); console.error(`SMOKE FAIL: ${m}`); p.kill('SIGKILL'); process.exit(1); };
const base = `http://127.0.0.1:${port}`;
// READY/healthz only prove the panel port is open: a fresh install still has to download and start
// Xray, and configs are issued only while the core runs (or inside the short issuance grace). Wait
// for the core itself, bounded, or the subscription check races the download and reads empty.
const t0 = Date.now();
let xrayState = 'unknown';
for (;;) {
  try {
    const j = await (await fetch(`${base}/healthz`)).json();
    xrayState = j.xray;
    if (j.xray === 'running') break;
  } catch {}
  if (Date.now() - t0 > 180000) fail(`xray not running within 180 s (state: ${xrayState})`);
  await new Promise((r) => setTimeout(r, 500));
}
if (!/READY/.test(log)) fail('no READY block printed');
const h = { 'content-type': 'application/json', 'x-arshia-csrf': '1' };
const lr = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: h, body: JSON.stringify({ username: 'smoke', password: 'Smoke-Pass-123' }) });
if (!lr.ok) fail(`login ${lr.status}`);
h.cookie = lr.headers.get('set-cookie').split(';')[0];
const sys = await (await fetch(`${base}/api/admin/system`, { headers: h })).json();
if (expect && sys.dbDriver !== expect) fail(`driver ${sys.dbDriver} != ${expect}`);
const u = await (await fetch(`${base}/api/admin/users`, { method: 'POST', headers: h, body: JSON.stringify({ username: 'smoke1', quotaGb: 1, days: 1 }) })).json();
const d = await (await fetch(`${base}/api/admin/users/${u.id}`, { headers: h })).json();
const sub = await fetch(`${base}${new URL(d.subscription.urls[0].url).pathname}`, { headers: { 'user-agent': 'v2rayNG/1.9' } });
const links = Buffer.from(await sub.text(), 'base64').toString().split('\n').filter(Boolean);
if (!sub.headers.get('subscription-userinfo') || !links.length) fail('subscription empty');
const page = await fetch(`${base}/`);
if (!(await page.text()).includes('arshia-base')) fail('panel index not served');
console.log(`SMOKE OK: v${sys.version}, ${sys.dbDriver}, Node ${process.version}, ${links.length} links, xray=${(await (await fetch(`${base}/healthz`)).json()).xray}`);
p.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 1500));
process.exit(0);
