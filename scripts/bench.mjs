#!/usr/bin/env node
/**
 * Performance benchmark (real measurements, no mocks): starts the built panel, measures
 *  - time until the public port answers /healthz and until Xray is running
 *  - first-load transfer size of the panel (index.html + every JS/CSS it references, as a browser with
 *    Accept-Encoding: br, gzip would download them) and whether assets are cached/compressed
 *  - API latency (median of 20) for the dashboard / users / system / subscription endpoints with N users
 *  - RSS of the panel process after the run
 * Usage: node scripts/bench.mjs [--entry dist/server/index.js] [--users 200] [--report bench.json]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
const getJson = (u) => new Promise((res, rej) => { const r = http.get(u, { timeout: 1000, agent: false }, (m) => { let b = ''; m.on('data', (d) => (b += d)); m.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }); r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', rej); });
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : a), []));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-bench-'));
const port = await freePort();
const env = { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Bench-Pass-123', FORCE_HOST: '127.0.0.1', ARSHIA_SUPERVISOR: '0', ARSHIA_NO_TELEGRAM: '1' };
const t0 = performance.now();
const p = spawn(process.execPath, [args.entry || 'dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d));
process.on('exit', () => p.kill('SIGKILL'));
const base = `http://127.0.0.1:${port}`;
let portMs = null, xrayMs = null;
for (;;) {
  try { const j = await getJson(`${base}/healthz`); portMs ??= performance.now() - t0; if (j.xray === 'running') { xrayMs = performance.now() - t0; break; } } catch {}
  if (performance.now() - t0 > 180000) { console.log(log.slice(-2000)); process.exit(2); }
  await sleep(25);
}
// first load
const enc = { 'accept-encoding': 'br, gzip' };
const idx = await fetch(`${base}/`, { headers: enc });
const html = await idx.text();
let wire = Number(idx.headers.get('content-length') || Buffer.byteLength(html));
let raw = Buffer.byteLength(html);
const assets = [...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
const detail = [];
for (const a of assets) {
  const r = await fetch(`${base}/${a}`, { headers: enc });
  const buf = Buffer.from(await r.arrayBuffer()); // fetch decodes; measure wire size by a second raw request
  const w = await new Promise((res) => { const s = net.connect(port, '127.0.0.1', () => s.write(`GET /${a} HTTP/1.1\r\nHost: x\r\nAccept-Encoding: br, gzip\r\nConnection: close\r\n\r\n`)); let n = 0, hdr = ''; s.on('data', (d) => { n += d.length; if (!hdr) hdr = d.toString('latin1').split('\r\n\r\n')[0]; }); s.on('end', () => res({ n: n - hdr.length - 4, hdr })); });
  wire += w.n; raw += buf.length;
  detail.push({ asset: a, bytes: buf.length, wire: w.n, encoding: r.headers.get('content-encoding') || 'identity', cache: r.headers.get('cache-control') });
}
// login + users
let cookie = '';
const api = async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1', cookie }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; const t = await r.text(); if (!r.ok) throw new Error(`${u} ${r.status} ${t.slice(0, 200)}`); try { return JSON.parse(t); } catch { return t; } };
await api('POST', '/api/auth/login', { username: 'admin', password: 'Bench-Pass-123' });
const N = Number(args.users || 200);
let lastId = 0;
for (let i = 0; i < N; i++) lastId = (await api('POST', '/api/admin/users', { username: `b${i}`, quotaGb: 10, days: 30 })).id;
await sleep(2000);
const sub = new URL((await api('GET', `/api/admin/users/${lastId}`)).subscription.urls[0].url).pathname;
const lat = {};
for (const [name, url, ua] of [['dashboard', '/api/admin/dashboard'], ['users (page 1)', '/api/admin/users?page=1&pageSize=25'], ['system', '/api/admin/system'], ['protocols', '/api/admin/protocols'], ['subscription base64', sub, 'v2rayNG/1.9'], ['subscription page (html)', sub, 'Mozilla/5.0 Chrome']]) {
  const xs = [];
  for (let i = 0; i < 20; i++) { const s = performance.now(); const r = await fetch(base + url, { headers: { cookie, 'user-agent': ua || 'bench', accept: ua?.startsWith('Mozilla') ? 'text/html' : '*/*' } }); await r.arrayBuffer(); xs.push(performance.now() - s); }
  xs.sort((a, b) => a - b); lat[name] = +xs[10].toFixed(1);
}
const rss = Number(fs.readFileSync(`/proc/${p.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) * 1024;
const out = { version: (await (await fetch(`${base}/healthz`)).json()).version, node: process.version, startup: { portOpenMs: Math.round(portMs), xrayRunningMs: Math.round(xrayMs) }, firstLoad: { requests: 1 + assets.length, rawBytes: raw, wireBytes: wire, assets: detail }, apiMedianMs: lat, users: N, rssMB: +(rss / 1048576).toFixed(1) };
console.log(JSON.stringify(out, null, 2));
if (args.report) fs.writeFileSync(args.report, JSON.stringify(out, null, 2));
p.kill('SIGTERM');
process.exit(0);
