#!/usr/bin/env node
/**
 * Per-config tunnel benchmark of the built panel (real Xray clients, real traffic, no mocks). Every config of a test
 * user's subscription (v2rayNG user agent: every Xray config the panel serves) is dialled through a real Xray client
 * and measured with the panel's own benchmark code (dist/server/services/benchmark.js): warm ping + jitter, cold
 * start (TTFB), loss, download and upload, against a local target reached by name (localtest.me), optionally through
 * a user-space delay proxy that adds --rtt ms of round trip (no tc/netem needed; packet loss cannot be emulated this
 * way and is not claimed). The panel runs with ARSHIA_EGRESS_ALLOW_PRIVATE=1 (benchmark-only switch).
 *
 * Usage: node scripts/proto-bench.mjs [--entry dist/server/index.js] [--rtt 0,40,80] [--down 32] [--up 16]
 *        [--samples 15] [--only regex] [--report file.json]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : a), []));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-bench-'));
const procs = [];
process.on('exit', () => procs.forEach((p) => p.kill('SIGKILL')));
const entry = path.resolve(args.entry || 'dist/server/index.js');
const dist = path.dirname(entry);
const cfgMod = await import(pathToFileURL(path.join(dist, 'adapters/xray/config.js')).href);
const bench = await import(pathToFileURL(path.join(dist, 'services/benchmark.js')).href);
const xrayBin = args.xray || process.env.XRAY_BIN || path.resolve('../bin/xray');
const RTTS = String(args.rtt ?? '0').split(',').map(Number);
const only = args.only ? new RegExp(args.only) : null;

// ------------------------------------------------------------ target (speed.cloudflare.com-compatible paths)
const CHUNK = crypto.randomBytes(1 << 16);
const target = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/__down') {
    let left = Number(u.searchParams.get('bytes') || 0);
    res.writeHead(200, { 'content-length': left, 'content-type': 'application/octet-stream' });
    const pump = () => { while (left > 0) { const c = left >= CHUNK.length ? CHUNK : CHUNK.subarray(0, left); left -= c.length; if (!res.write(c)) return res.once('drain', pump); } res.end(); };
    return pump();
  }
  if (u.pathname === '/__up') { let n = 0; req.on('data', (d) => (n += d.length)); req.on('end', () => res.writeHead(200, { 'content-length': String(n).length }).end(String(n))); return; }
  res.writeHead(404, { 'content-length': 0 }).end();
});
target.keepAliveTimeout = 120000;
await new Promise((r) => target.listen(0, '127.0.0.1', r));
const T = `http://localtest.me:${target.address().port}`;

async function waitPort(port, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) return; await sleep(100); }
  throw new Error('port ' + port + ' not ready');
}
async function delayProxy(port, rtt) {
  if (!rtt) return port;
  const half = rtt / 2;
  const relay = (a, b) => { a.on('data', (d) => setTimeout(() => b.destroyed || b.write(d), half)); a.on('end', () => setTimeout(() => b.end(), half)); };
  const srv = net.createServer((c) => {
    const u = net.connect(port, '127.0.0.1');
    c.setNoDelay(true); u.setNoDelay(true);
    relay(c, u); relay(u, c);
    const kill = () => { c.destroy(); u.destroy(); };
    c.on('error', kill); u.on('error', kill); c.on('close', () => setTimeout(kill, half)); u.on('close', () => setTimeout(kill, half));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv.address().port;
}

// ------------------------------------------------------------ panel
const port = await freePort();
const env = { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Bench-Pass-123', FORCE_HOST: '127.0.0.1', ARSHIA_SUPERVISOR: '0', ARSHIA_NO_TELEGRAM: '1', ARSHIA_NO_GEOIP: '1', ARSHIA_EGRESS_ALLOW_PRIVATE: '1', XRAY_BIN: xrayBin };
const p = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d));
procs.push(p);
const base = `http://127.0.0.1:${port}`;
let version = '?';
for (let t0 = Date.now(); ; ) { try { const j = await (await fetch(`${base}/healthz`)).json(); version = j.version; if (j.xray === 'running') break; } catch {} if (Date.now() - t0 > 120000) { console.log(log.slice(-3000)); process.exit(2); } await sleep(200); }
let cookie = '';
const api = async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1', cookie }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; const t = await r.text(); if (!r.ok) throw new Error(`${u} ${r.status} ${t.slice(0, 200)}`); try { return JSON.parse(t); } catch { return t; } };
await api('POST', '/api/auth/login', { username: 'admin', password: 'Bench-Pass-123' });
const u = await api('POST', '/api/admin/users', { username: 'bench', quotaGb: 1000, days: 30 });
await sleep(2500);
const subUrl = (await api('GET', `/api/admin/users/${u.id}`)).subscription.urls[0].url;
const sub = await (await fetch(new URL(new URL(subUrl).pathname, base), { headers: { 'user-agent': 'v2rayNG/1.9.0' } })).text();
let links = Buffer.from(sub, 'base64').toString('utf8').split('\n').filter((l) => l && !l.startsWith('tg:'));
const name = (l) => { const r = cfgMod.parseShareLink(l).remark || ''; const m = /(VLESS|VMESS|VMess|TROJAN|Trojan|SS|Shadowsocks)\S*.*$/i.exec(r); return m ? m[0] : r; };
if (only) links = links.filter((l) => only.test(name(l)));
console.log(`panel ${version}, ${links.length} configs, target ${T}, rtt ${RTTS.join('/')} ms`);

const rows = [];
for (const rtt of RTTS) {
  const front = await delayProxy(port, rtt);
  for (const link of links) {
    const prm = cfgMod.parseShareLink(link);
    prm.address = '127.0.0.1'; prm.port = front;
    const socks = await freePort();
    const f = path.join(tmp, `c-${socks}.json`);
    fs.writeFileSync(f, JSON.stringify({ log: { loglevel: 'none' }, inbounds: [{ listen: '127.0.0.1', port: socks, protocol: 'socks', settings: { udp: false } }], outbounds: [cfgMod.outboundFromParams(prm)] }));
    const c = spawn(xrayBin, ['run', '-c', f], { stdio: 'ignore' });
    procs.push(c);
    await waitPort(socks);
    const r = await bench.benchThroughSocks(socks, { target: T, samples: Number(args.samples || 15), cold: 3, downBytes: Number(args.down || 32) << 20, upBytes: Number(args.up || 16) << 20 });
    c.kill('SIGKILL');
    const row = { rtt, config: name(link), ...r, score: bench.qualityScore(r) };
    rows.push(row);
    console.log(`rtt${String(rtt).padEnd(3)} ${row.config.padEnd(28)} ping ${String(r.pingMs).padStart(6)} jit ${String(r.jitterMs).padStart(5)} ttfb ${String(r.ttfbMs).padStart(6)} down ${String(r.downMbps).padStart(7)} up ${String(r.upMbps).padStart(7)} Mbit/s loss ${r.lossPct}% score ${row.score}${r.error ? ' ERR ' + r.error : ''}`);
  }
}
const rss = (() => { try { return Number(fs.readFileSync(`/proc/${p.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) * 1024; } catch { return null; } })();
const out = { version, node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, at: new Date().toISOString(), target: 'local HTTP server via localtest.me (same host)', panelRssBytes: rss, rows };
if (args.report) fs.writeFileSync(args.report, JSON.stringify(out, null, 2));
p.kill('SIGTERM');
process.exit(rows.every((r) => r.ok) ? 0 : 1);
