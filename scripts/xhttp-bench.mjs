#!/usr/bin/env node
/**
 * XHTTP throughput / latency / stability benchmark (real Xray clients, real traffic, no mocks).
 *
 * Compares, on one machine and one public TCP port per server (Altare-like: single port, no UDP, non-root):
 *   panel:*        the built Arshia-Panel (its gateway + its Xray), links taken from a real user's subscription
 *   panel-edge:*   the same links dialled through a plain HTTP/1.1 reverse proxy that adds X-Forwarded-* and pools
 *                  keep-alive connections to the origin (what an HTTPS edge such as Altare's / Cloudflare does)
 *   amyrax:*       Amyrax-style: Node http server proxying the XHTTP path per request (agent:false, pipe) to an Xray
 *                  XHTTP inbound, same Xray binary, same VLESS user
 *   xray:*         the client talking straight to an Xray XHTTP inbound (upper bound)
 *
 * Target: a local HTTP server reached as http://localtest.me:<port> (socks5h; the panel must be started with
 * ARSHIA_EGRESS_ALLOW_PRIVATE=1, a benchmark-only switch, so its private-address block lets it through).
 *
 * Usage: node scripts/xhttp-bench.mjs [--entry dist/server/index.js] [--mb 100] [--long 130] [--report file.json]
 *        [--only panel,panel-edge,amyrax,xray]
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import http2 from 'node:http2';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : a), []));
const MB = Number(args.mb || 100);
const LONG = Number(args.long || 130);
const only = new Set((args.only || 'panel,panel-edge,tls,amyrax,xray').split(','));
const RTT = Number(args.rtt ?? 80);
const UPMB = Number(args.up || 32), LATN = Number(args.lat || 20), CONC = Number(args.conc || 8), CONCMB = Number(args.concmb || 16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xh-bench-'));
const procs = [];
process.on('exit', () => procs.forEach((p) => p.kill('SIGKILL')));
const entry = path.resolve(args.entry || 'dist/server/index.js');
const cfgMod = await import(pathToFileURL(path.join(path.dirname(entry), 'adapters/xray/config.js')).href);
const xrayBin = args.xray || process.env.XRAY_BIN || path.resolve('../bin/xray');

// ------------------------------------------------------------ target
const CHUNK = crypto.randomBytes(1 << 16);
const target = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/bytes') {
    let left = Number(u.searchParams.get('n'));
    res.writeHead(200, { 'content-length': left });
    const pump = () => { while (left > 0) { const c = left >= CHUNK.length ? CHUNK : CHUNK.subarray(0, left); left -= c.length; if (!res.write(c)) return res.once('drain', pump); } res.end(); };
    return pump();
  }
  if (u.pathname === '/sink') { let n = 0; req.on('data', (d) => (n += d.length)); req.on('end', () => res.end(String(n))); return; }
  if (u.pathname === '/trickle') {
    const secs = Number(u.searchParams.get('secs'));
    res.writeHead(200, { 'content-length': secs * 1024 });
    let i = 0;
    const t = setInterval(() => { res.write(CHUNK.subarray(0, 1024)); if (++i >= secs) { clearInterval(t); res.end(); } }, 1000);
    req.on('close', () => clearInterval(t));
    return;
  }
  res.end('ok');
});
await new Promise((r) => target.listen(0, '127.0.0.1', r));
const T = `http://localtest.me:${target.address().port}`;

// ------------------------------------------------------------ helpers
async function waitPort(port, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) return; await sleep(100); }
  throw new Error('port ' + port + ' not ready');
}
function runXray(cfg, name) {
  const f = path.join(tmp, `${name}.json`);
  fs.writeFileSync(f, JSON.stringify(cfg));
  const p = spawn(xrayBin, ['run', '-c', f], { stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', () => {});
  procs.push(p);
  return p;
}
async function client(link, overrideAddr, tls) {
  const prm = cfgMod.parseShareLink(link);
  if (overrideAddr) { prm.address = '127.0.0.1'; prm.port = overrideAddr; }
  if (tls && tls !== 'keep') Object.assign(prm, { tls: true, sni: EDGE_NAME, host: EDGE_NAME, alpn: tls });
  if (tls === 'keep' && args['edge-alpn'] && prm.transport === 'xhttp') prm.alpn = args['edge-alpn'];
  const ob = cfgMod.outboundFromParams(prm);
  if (tls && ob.streamSettings.tlsSettings) ob.streamSettings.tlsSettings.certificates = [{ usage: 'verify', certificateFile: path.join(tmp, 'ca.pem') }];
  const socks = await freePort();
  runXray({ log: { loglevel: 'none' }, inbounds: [{ listen: '127.0.0.1', port: socks, protocol: 'socks', settings: { udp: false } }], outbounds: [ob] }, `c-${socks}`);
  await waitPort(socks);
  return socks;
}
const curl = (a, timeout = 600) => new Promise((res) => execFile('curl', ['-s', '--max-time', String(timeout), ...a], { encoding: 'utf8', maxBuffer: 1 << 20 }, (e, out) => res({ ok: !e, out: String(out || ''), err: e?.message })));
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

async function measure(name, socks) {
  console.log("measuring", name);
  const px = ['--socks5-hostname', `127.0.0.1:${socks}`];
  const r = { name };
  // warm-up + latency: 20 fresh connections, time to first byte of a 100-byte response
  const lat = [];
  let fails = 0;
  for (let i = 0; i < LATN + 1; i++) { const c = await curl([...px, '-o', '/dev/null', '-w', '%{http_code} %{time_starttransfer}', `${T}/bytes?n=100`], 20); const [code, t] = c.out.split(' '); if (code === '200') { if (i) lat.push(Number(t) * 1000); } else fails++; }
  r.ttfbMedianMs = median(lat) && +median(lat).toFixed(1);
  r.ttfbP90Ms = lat.length ? +[...lat].sort((a, b) => a - b)[Math.floor(lat.length * 0.9)].toFixed(1) : null;
  r.smallRequestFails = fails;
  // sustained download
  const d = await curl([...px, '-o', '/dev/null', '-w', '%{http_code} %{size_download} %{speed_download}', `${T}/bytes?n=${MB * 1048576}`]);
  const [dc, ds, dsp] = d.out.split(' ');
  r.downloadMBps = dc === '200' && Number(ds) === MB * 1048576 ? +(Number(dsp) / 1048576).toFixed(1) : `FAIL ${d.out || d.err}`;
  // upload
  const upFile = path.join(tmp, 'up.bin');
  if (!fs.existsSync(upFile)) fs.writeFileSync(upFile, crypto.randomBytes(UPMB * 1048576));
  const u = await curl([...px, '-o', '-', '-w', ' %{speed_upload}', '--data-binary', `@${upFile}`, `${T}/sink`]);
  const [un, usp] = u.out.split(' ');
  r.uploadMBps = Number(un) === UPMB * 1048576 ? +(Number(usp) / 1048576).toFixed(1) : `FAIL ${u.out || u.err}`;
  // 8 concurrent streams × 16 MB
  const t0 = performance.now();
  const cc = await Promise.all(Array.from({ length: CONC }, () => curl([...px, '-o', '/dev/null', '-w', '%{http_code} %{size_download}', `${T}/bytes?n=${CONCMB * 1048576}`])));
  const okN = cc.filter((c) => c.out === `200 ${CONCMB * 1048576}`).length;
  r.concurrentMBps = okN === CONC ? +((CONC * CONCMB) / ((performance.now() - t0) / 1000)).toFixed(1) : `FAIL ${okN}/${CONC} complete`;
  return r;
}
async function longLived(name, socks) {
  const t0 = Date.now();
  const c = await curl(['--socks5-hostname', `127.0.0.1:${socks}`, '-o', '/dev/null', '-w', '%{http_code} %{size_download}', `${T}/trickle?secs=${LONG}`], LONG + 60);
  return { name, longLived: c.out === `200 ${LONG * 1024}` ? `OK ${Math.round((Date.now() - t0) / 1000)}s` : `FAIL after ${Math.round((Date.now() - t0) / 1000)}s: ${c.out || c.err}` };
}

// ------------------------------------------------------------ simulated HTTPS edge (HTTP/1.1, X-Forwarded-*, pooled keep-alive)
async function edge(originPort) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const srv = http.createServer((req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'edge.example' };
    delete headers.connection;
    const up = http.request({ host: '127.0.0.1', port: originPort, method: req.method, path: req.url, headers, agent }, (pr) => { res.writeHead(pr.statusCode, pr.headers); res.flushHeaders(); pr.pipe(res); });
    up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(up);
    res.on('close', () => !res.writableFinished && up.destroy());
  });
  srv.requestTimeout = 0;
  srv.keepAliveTimeout = 65000;
  srv.on('upgrade', (req, sock, head) => {
    const o = net.connect(originPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push('X-Forwarded-For: 203.0.113.7');
      o.write(lines.join('\r\n') + '\r\n\r\n'); if (head?.length) o.write(head);
      o.pipe(sock); sock.pipe(o);
    });
    const kill = () => { o.destroy(); sock.destroy(); };
    o.on('error', kill); sock.on('error', kill); o.on('close', kill); sock.on('close', kill);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv.address().port;
}


// ------------------------------------------------------------ simulated Cloudflare-like TLS edge: h2 + http/1.1 to clients,
// HTTP/1.1 keep-alive pool to the origin, X-Forwarded-For / CF-Connecting-IP, WebSocket upgrades; behind a delay proxy
// that adds RTT/2 each way (a client far from the server).
const EDGE_NAME = 'edge.bench.test';
function certs() {
  if (fs.existsSync(path.join(tmp, 'edge.pem'))) return;
  const o = { cwd: tmp, stdio: 'ignore' };
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=bench CA', '-keyout', 'ca.key', '-out', 'ca.pem'], o);
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${EDGE_NAME}`, '-keyout', 'edge.key', '-out', 'edge.csr'], o);
  fs.writeFileSync(path.join(tmp, 'ext.cnf'), `subjectAltName=DNS:${EDGE_NAME}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  execFileSync('openssl', ['x509', '-req', '-in', 'edge.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'ext.cnf', '-out', 'edge.pem'], o);
}
async function tlsEdge(originPort, h1only = false) {
  certs();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const tlsOpts = { cert: fs.readFileSync(path.join(tmp, 'edge.pem')), key: fs.readFileSync(path.join(tmp, 'edge.key')) };
  // one TLS listener, dispatched by the negotiated ALPN to a real HTTP/1.1 server or an HTTP/2 server (like a CDN edge)
  const h1 = h1only ? https.createServer(tlsOpts) : http.createServer();
  const h2 = http2.createServer({ settings: { initialWindowSize: 8 << 20 } });
  const front = tls.createServer({ ...tlsOpts, ALPNProtocols: h1only ? ['http/1.1'] : ['h2', 'http/1.1'] }, (sock) => (sock.alpnProtocol === 'h2' ? h2 : h1).emit('connection', sock));
  const srv = { on: (ev, fn) => { if (ev === 'session') h2.on(ev, fn); else if (ev === 'upgrade') h1.on(ev, fn); else { h1.on(ev, fn); h2.on(ev, fn); } } };
  h1.requestTimeout = 0; h1.keepAliveTimeout = 65000;
  if (!h1only) srv.on('session', (ss) => ss.once('connect', () => { try { ss.setLocalWindowSize(32 << 20); } catch {} }));
  srv.on('request', (req, res) => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(':') && !['connection', 'keep-alive', 'upgrade', 'te', 'transfer-encoding', 'http2-settings'].includes(k)) headers[k] = v;
    headers.host = EDGE_NAME;
    Object.assign(headers, { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': EDGE_NAME });
    const up = http.request({ host: '127.0.0.1', port: originPort, method: req.method, path: req.url, headers, agent }, (pr) => {
      const h = {};
      for (const [k, v] of Object.entries(pr.headers)) if (!['connection', 'keep-alive', 'transfer-encoding'].includes(k)) h[k] = v;
      res.writeHead(pr.statusCode, h);
      if (res.flushHeaders) res.flushHeaders();
      pr.pipe(res);
    });
    up.on('error', () => { try { res.headersSent ? res.destroy() : res.writeHead(502).end(); } catch {} });
    req.pipe(up);
    res.on('close', () => !res.writableFinished && up.destroy());
  });
  srv.on('upgrade', (req, sock, head) => {
    const o = net.connect(originPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push('X-Forwarded-For: 203.0.113.7', 'X-Forwarded-Proto: https');
      o.write(lines.join('\r\n') + '\r\n\r\n'); if (head?.length) o.write(head);
      o.pipe(sock); sock.pipe(o);
    });
    const kill = () => { o.destroy(); sock.destroy(); };
    o.on('error', kill); sock.on('error', kill); o.on('close', kill); sock.on('close', kill);
  });
  const lsn = h1only ? h1 : front;
  await new Promise((r) => lsn.listen(0, '127.0.0.1', r));
  return delayProxy(lsn.address().port);
}
async function delayProxy(port) {
  if (!RTT) return port;
  const half = RTT / 2;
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

// ------------------------------------------------------------ Amyrax-style server
async function amyraxServer(uuid, xhPath) {
  const xport = await freePort();
  runXray({ log: { loglevel: 'none' }, inbounds: [{ listen: '127.0.0.1', port: xport, protocol: 'vless', settings: { clients: [{ id: uuid }], decryption: 'none' }, streamSettings: { network: 'xhttp', xhttpSettings: { path: xhPath, mode: 'auto' } } }], outbounds: [{ protocol: 'freedom', settings: { finalRules: [{ action: 'allow', ip: ['127.0.0.0/8', '::1/128'] }] } }] }, 'amyrax-xray');
  await waitPort(xport);
  const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer', 'proxy-authorization']);
  const srv = http.createServer((req, res) => {
    try { req.socket.setTimeout(0); req.socket.setNoDelay(true); req.socket.setKeepAlive(true, 10000); } catch {}
    const headers = {};
    for (let i = 0; i < req.rawHeaders.length; i += 2) { const k = req.rawHeaders[i]; if (HOP.has(k.toLowerCase())) continue; headers[k] = headers[k] === undefined ? req.rawHeaders[i + 1] : [].concat(headers[k], req.rawHeaders[i + 1]); }
    const up = http.request({ host: '127.0.0.1', port: xport, method: req.method, path: req.url, headers, agent: false });
    up.on('socket', (sk) => { try { sk.setTimeout(0); sk.setNoDelay(true); } catch {} });
    up.on('response', (pr) => { const out = {}; for (let i = 0; i < pr.rawHeaders.length; i += 2) { const k = pr.rawHeaders[i]; if (HOP.has(k.toLowerCase())) continue; out[k] = out[k] === undefined ? pr.rawHeaders[i + 1] : [].concat(out[k], pr.rawHeaders[i + 1]); } res.writeHead(pr.statusCode, pr.statusMessage, out); res.flushHeaders(); pr.pipe(res); });
    up.on('error', () => (res.headersSent ? res.destroy() : ((res.statusCode = 502), res.end())));
    req.pipe(up);
    res.on('close', () => !res.writableFinished && up.destroy());
  });
  srv.requestTimeout = 0;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { node: srv.address().port, xray: xport };
}

// ------------------------------------------------------------ panel
const runs = []; // [name, socks]
console.log('target', T);
let version = '?';
if (only.has('panel') || only.has('panel-edge') || only.has('tls') || only.has('all')) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Bench-Pass-123', FORCE_HOST: '127.0.0.1', ARSHIA_SUPERVISOR: '0', ARSHIA_NO_TELEGRAM: '1', ARSHIA_EGRESS_ALLOW_PRIVATE: '1', XRAY_BIN: xrayBin, ...(only.has('all') ? { PUBLIC_DOMAIN: EDGE_NAME } : {}) };
  const p = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d));
  procs.push(p);
  const base = `http://127.0.0.1:${port}`;
  for (let t0 = Date.now(); ; ) { try { const j = await (await fetch(`${base}/healthz`)).json(); version = j.version; if (j.xray === 'running') break; } catch {} if (Date.now() - t0 > 120000) { console.log(log.slice(-3000)); process.exit(2); } await sleep(200); }
  let cookie = '';
  const api = async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1', cookie }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; const t = await r.text(); if (!r.ok) throw new Error(`${u} ${r.status} ${t.slice(0, 200)}`); try { return JSON.parse(t); } catch { return t; } };
  await api('POST', '/api/auth/login', { username: 'admin', password: 'Bench-Pass-123' });
  const u = await api('POST', '/api/admin/users', { username: 'bench', quotaGb: 1000, days: 30 });
  await sleep(2500);
  const subUrl = (await api('GET', `/api/admin/users/${u.id}`)).subscription.urls[0].url;
  const sub = await (await fetch(new URL(new URL(subUrl).pathname, base), { headers: { 'user-agent': 'v2rayNG/1.9.0' } })).text();
  const links = Buffer.from(sub, 'base64').toString('utf8').split('\n').filter(Boolean);
  const pick = (re) => links.find((l) => re.test(decodeURIComponent(l.split('#')[1] || '')));
  const ws = pick(/VLESS-WS\b(?!-0RTT)/), xp = pick(/^(?!.*REALITY).*VLESS-XHTTP-packet/), xs = pick(/^(?!.*REALITY).*VLESS-XHTTP-stream/);
  if (only.has('all')) {
    await api('PUT', '/api/admin/settings/network', { xhttpOnEdge: true }).catch((e) => console.log('xhttpOnEdge:', e.message));
    await sleep(1500);
    const sub2 = await (await fetch(new URL(new URL(subUrl).pathname, base) + (args.filter ? '' : ''), { headers: { 'user-agent': 'curl/8 bench' } })).text();
    const all = Buffer.from(sub2, 'base64').toString('utf8').split('\n').filter((l) => l && !l.startsWith('tg:') && !l.includes('t.me/proxy'));
    const e = await tlsEdge(port);
    const e1 = await tlsEdge(port, true); // HTTP/1.1-only TLS edge for links that ask for http/1.1 XHTTP
    for (const l of all) {
      const name = decodeURIComponent(l.split('#')[1] || '') || JSON.parse(Buffer.from(l.slice(8), 'base64').toString()).ps;
      if (args.filter && !new RegExp(args.filter).test(name)) continue;
      const tlsLink = /security=tls/.test(l) || (l.startsWith('vmess://') && JSON.parse(Buffer.from(l.slice(8), 'base64').toString()).tls === 'tls') || (l.startsWith('ss://') && /%3Btls/.test(l));
      const h1x = /type=xhttp/.test(l) && (args['edge-alpn'] === 'http/1.1' || /alpn=http%2F1\.1/.test(l));
      try { runs.push([name, tlsLink ? await client(l, h1x ? e1 : e, 'keep') : await client(l)]); } catch (err) { console.log('client failed', name, err.message); }
    }
  }
  if (!ws || !xp || !xs) { console.log(links.map((l) => decodeURIComponent(l.split('#')[1]))); throw new Error('links not found'); }
  globalThis.__uuid = new URL(xp).username;
  globalThis.__path = new URL(xp).searchParams.get('path');
  if (only.has('panel')) {
    runs.push(['panel: VLESS-WS (baseline)', await client(ws)], ['panel: XHTTP packet-up', await client(xp)], ['panel: XHTTP stream-up', await client(xs)]);
  }
  if (only.has('tls')) {
    const e = await tlsEdge(port);
    runs.push([`tls-edge rtt${RTT}: VLESS-WS (h1)`, await client(ws, e, 'http/1.1')], [`tls-edge rtt${RTT}: XHTTP packet-up alpn=http/1.1 (v1.1.2 link)`, await client(xp, await tlsEdge(port, true), 'http/1.1')], [`tls-edge rtt${RTT}: XHTTP packet-up alpn=h2 (v1.2.0 link)`, await client(xp, e, 'h2')]);
  }
  if (only.has('panel-edge')) {
    const e = await edge(port);
    runs.push(['panel-edge: VLESS-WS', await client(ws, e)], ['panel-edge: XHTTP packet-up', await client(xp, e)], ['panel-edge: XHTTP stream-up', await client(xs, e)]);
  }
}
if (only.has('amyrax') || only.has('xray') || only.has('amyrax-tls')) {
  const uuid = globalThis.__uuid || crypto.randomUUID();
  const xhPath = '/bench-xh';
  const a = await amyraxServer(uuid, xhPath);
  const mk = (port, mode) => `vless://${uuid}@127.0.0.1:${port}?encryption=none&security=none&type=xhttp&path=${encodeURIComponent(xhPath)}&mode=${mode}#x`;
  if (only.has('amyrax') || only.has('amyrax-tls')) {
    const te = await tlsEdge(a.node);
    runs.push([`tls-edge rtt${RTT}: amyrax XHTTP packet-up alpn=h2`, await client(mk(te, 'packet-up'), null, 'h2')], [`tls-edge rtt${RTT}: amyrax XHTTP packet-up alpn=http/1.1`, await client(mk(await tlsEdge(a.node, true), 'packet-up'), null, 'http/1.1')]);
  }
  if (only.has('amyrax')) {
    const e = await edge(a.node);
    runs.push(['amyrax: XHTTP packet-up', await client(mk(a.node, 'packet-up'))], ['amyrax: XHTTP stream-up', await client(mk(a.node, 'stream-up'))], ['amyrax-edge: XHTTP packet-up', await client(mk(e, 'packet-up'))]);
  }
  if (only.has('xray')) runs.push(['xray direct: XHTTP packet-up', await client(mk(a.xray, 'packet-up'))], ['xray direct: XHTTP stream-up', await client(mk(a.xray, 'stream-up'))]);
}

// long-lived streams run for every config at the same time, then throughput tests one config at a time
const longP = args.long === '0' ? Promise.resolve([]) : Promise.all(runs.map(([n, s]) => longLived(n, s)));
const results = [];
for (const [n, s] of runs) { const r = await measure(n, s); console.log(JSON.stringify(r)); results.push(r); }
const longs = await longP;
for (const l of longs) { Object.assign(results.find((r) => r.name === l.name), l); console.log(l.name, l.longLived); }
const report = { panelVersion: version, xray: xrayBin, mb: MB, longSecs: LONG, cpus: os.cpus().length, node: process.version, results };
if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2));
console.table(results);
process.exit(0);
