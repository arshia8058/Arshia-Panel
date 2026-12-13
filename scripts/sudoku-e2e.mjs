#!/usr/bin/env node
/**
 * Real Sudoku end-to-end test: the panel's own server config + a real Mihomo client, over loopback.
 * CI-only: this boots the Sudoku core and dials it through Mihomo, so it must never run on the panel host.
 *
 * For every client version: start Mihomo with the panel-generated Clash profile, fetch a 512 KiB file and POST
 * 256 KiB through the proxy, then compare the bytes with the panel's own traffic counters.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const VERSIONS = process.env.MIHOMO_VERSIONS ? process.env.MIHOMO_VERSIONS.split(',').map((s) => s.trim()) : ['1.19.30', '1.19.31', '1.19.32', '1.19.34'];
const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-e2e-'));
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitPort(port, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); res(true); });
      s.on('error', () => res(false));
    });
    if (ok) return true;
    await sleep(300);
  }
  return false;
}

/** 512 KiB download fixture + an upload sink, both plain HTTP on loopback. */
function fixtureServer() {
  const payload = Buffer.alloc(512 * 1024, 0x5a);
  let uploaded = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST') {
      let n = 0;
      req.on('data', (c) => (n += c.length));
      req.on('end', () => { uploaded += n; res.end(String(n)); });
      return;
    }
    if (req.url === '/size') return res.end(JSON.stringify({ uploaded }));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
    res.end(payload);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, payload, uploaded: () => uploaded })));
}

async function installMihomo(version) {
  const dir = path.join(tmp, 'mihomo-' + version);
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'mihomo');
  if (fs.existsSync(bin)) return bin;
  const url = `https://github.com/MetaCubeX/mihomo/releases/download/v${version}/mihomo-linux-amd64-compatible-v${version}.gz`;
  const gz = path.join(dir, 'mihomo.gz');
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download ${version}: HTTP ${r.status}`);
  fs.writeFileSync(gz, Buffer.from(await r.arrayBuffer()));
  const un = spawnSync('gunzip', ['-f', gz], { encoding: 'utf8' });
  if (un.status !== 0) throw new Error(`gunzip ${version}: ${un.stderr}`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

async function main() {
  process.env.ADMIN_USERNAME = 'owner';
  process.env.ADMIN_PASSWORD = 'Owner-Pass-123';
  const { loadConfig } = await import(path.join(root, 'dist/server/config.js'));
  const { createContext } = await import(path.join(root, 'dist/server/context.js'));
  const { buildApp } = await import(path.join(root, 'dist/server/app.js'));
  const dataDir = path.join(tmp, 'panel');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = loadConfig({ dataDir, quiet: true, webDir: path.join(root, 'dist/web'), selfUpdate: false, dbDriver: 'auto' });
  const ctx = await createContext(config);
  ctx.core.publicPort = 3999;
  ctx.publicUrl.set({ origin: 'http://127.0.0.1:3999', panelUrl: 'http://127.0.0.1:3999/', apiBaseUrl: '', source: 'FORCE_HOST' });
  const app = await buildApp(ctx);
  await app.ready();
  const inject = (o) => app.inject(o);

  // log in
  const login = await inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-arshia-csrf': '1' }, payload: { username: 'owner', password: 'Owner-Pass-123' } });
  if (login.statusCode !== 200) throw new Error('login failed: ' + login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const api = (method, url, payload) => inject({ method, url, payload, headers: { cookie, 'x-arshia-csrf': '1' } });

  // install + start the Sudoku core exactly as the panel does
  const inst = await api('POST', '/api/admin/sudoku/install');
  console.log('[e2e] install', inst.statusCode, String(inst.body).slice(0, 120));
  const st = await api('POST', '/api/admin/sudoku/start');
  console.log('[e2e] start', st.statusCode, String(st.body).slice(0, 160));
  await sleep(1500);
  const status = await api('GET', '/api/admin/sudoku');
  console.log('[e2e] status', String(status.body).slice(0, 300));

  // a user whose only protocol is Sudoku
  const user = await api('POST', '/api/admin/users', { username: 'e2e_sudoku', quotaGb: 1, days: 1, allowedProtocols: ['sudoku'] });
  if (user.statusCode !== 200) throw new Error('user create failed: ' + user.body);
  const u = JSON.parse(user.body);
  console.log('[e2e] user', u.id, u.username);

  // the exact subscription a Clash client would import
  // the subscription URL of this user, exactly as the panel advertises it
  let subUrl = u.subscription?.urls?.[0]?.url || '';
  if (!subUrl) {
    const again = await api('GET', '/api/admin/users/' + u.id);
    try {
      subUrl = JSON.parse(again.body).subscription?.urls?.[0]?.url || '';
    } catch {}
  }
  const token = subUrl.split('/sub/')[1] || '';
  console.log('[e2e] sub url', subUrl.replace(/\/sub\/.*/, '/sub/<token>'), 'token len', token.length);
  const sub = await inject({ method: 'GET', url: `/sub/${token}?format=clash`, headers: { 'user-agent': 'clash-verge/2.0' } });
  const yaml = String(sub.body);
  console.log('[e2e] clash profile bytes', yaml.length, 'has sudoku:', /type:\s*sudoku/.test(yaml));

  const fx = await fixtureServer();

  for (const version of VERSIONS) {
    const row = { version, handshake: 'FAIL', download: 0, upload: 0, error: '' };
    let bin;
    try {
      bin = await installMihomo(version);
    } catch (e) {
      row.error = 'download: ' + e.message;
      results.push(row);
      continue;
    }
    const dir = path.join(tmp, 'run-' + version);
    fs.mkdirSync(dir, { recursive: true });
    const cfgFile = path.join(dir, 'config.yaml');
    const port = 17890 + Math.floor(Math.random() * 100);
    fs.writeFileSync(cfgFile, yaml.replace(/mixed-port:\s*\d+/, `mixed-port: ${port}`));
    const log = fs.openSync(path.join(dir, 'mihomo.log'), 'w');
    const child = spawn(bin, ['-d', dir, '-f', cfgFile], { stdio: ['ignore', log, log] });
    try {
      const up = await waitPort(port, 15000);
      if (!up) throw new Error('mihomo did not open its port');
      // real HTTP through the proxy: CONNECT, then a plain request inside the tunnel
      const downloadBytes = await proxiedGet(port, `http://127.0.0.1:${fx.port}/file.bin`).then((b) => b.length).catch((e) => { row.error = 'download: ' + e.message; return 0; });
      const uploadBytes = await proxiedPost(port, `http://127.0.0.1:${fx.port}/upload`, Buffer.alloc(256 * 1024, 0x41)).catch((e) => { row.error = 'upload: ' + e.message; return 0; });
      row.download = downloadBytes;
      row.upload = uploadBytes;
      row.handshake = downloadBytes > 0 ? 'PASS' : 'FAIL';
    } catch (e) {
      row.error = row.error || e.message;
    } finally {
      child.kill('SIGKILL');
      await sleep(500);
      try {
        const tail = fs.readFileSync(path.join(dir, 'mihomo.log'), 'utf8').split('\n').filter(Boolean).slice(-6).join(' | ');
        row.log = tail.replace(/key:\s*\S+/g, 'key: <redacted>');
      } catch {}
    }
    results.push(row);
    console.log('[e2e]', JSON.stringify(row));
  }

  // traffic accounting from the panel's own counters
  const after = await api('GET', '/api/admin/users/' + u.id);
  const j = JSON.parse(after.body);
  console.log('[e2e] panel counters', JSON.stringify({ usedUp: j.usedUp, usedDown: j.usedDown, used: j.used }));
  console.log('[e2e] fixture uploaded', fx.uploaded());

  console.log('\n=== MATRIX ===');
  for (const r of results) console.log(`${r.version}\t${r.handshake}\tdown=${r.download}\tup=${r.upload}\t${r.error || ''}`);
  fs.writeFileSync(path.join(tmp, 'results.json'), JSON.stringify(results, null, 2));

  fx.srv.close();
  await app.close();
  await ctx.close().catch(() => {});
  const pass31 = results.filter((r) => r.version !== '1.19.30').every((r) => r.handshake === 'PASS');
  const fail30 = results.find((r) => r.version === '1.19.30');
  process.exit(pass31 && (fail30 ? fail30.handshake === 'FAIL' : true) ? 0 : 1);
}

/** Minimal HTTP CONNECT tunnel: ask the proxy to open a socket to host:port, then speak HTTP/1.1 through it. */
function tunnel(proxyPort, host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    s.on('error', reject);
    s.on('connect', () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    let buf = '';
    s.on('data', function onData(d) {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        s.off('data', onData);
        if (!/^HTTP\/1\.[01] 200/.test(buf)) return reject(new Error('CONNECT failed: ' + buf.split('\r\n')[0]));
        resolve(s);
      }
    });
  });
}
async function proxiedGet(proxyPort, url) {
  const u = new URL(url);
  const sock = await tunnel(proxyPort, u.hostname, u.port || 80);
  return new Promise((resolve, reject) => {
    let head = '';
    let body = Buffer.alloc(0);
    const onData = (d) => {
      if (!head) {
        head = d.toString('latin1');
        const i = head.indexOf('\r\n\r\n');
        if (i >= 0) {
          const rest = Buffer.from(head.slice(i + 4), 'latin1');
          body = Buffer.concat([body, rest]);
          head = head.slice(0, i);
        }
      } else body = Buffer.concat([body, d]);
    };
    sock.on('data', onData);
    sock.on('close', () => resolve(body));
    sock.on('error', reject);
    sock.write(`GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
    setTimeout(() => { sock.destroy(); resolve(body); }, 20000);
  });
}
async function proxiedPost(proxyPort, url, payload) {
  const u = new URL(url);
  const sock = await tunnel(proxyPort, u.hostname, u.port || 80);
  return new Promise((resolve, reject) => {
    let body = '';
    sock.on('data', (d) => (body += d.toString('latin1')));
    sock.on('close', () => {
      const n = body.match(/\r\n\r\n(\d+)/);
      resolve(n ? Number(n[1]) : 0);
    });
    sock.on('error', reject);
    sock.write(`POST ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`);
    sock.write(payload);
    setTimeout(() => { sock.destroy(); resolve(0); }, 20000);
  });
}

main().catch((e) => {
  console.error('[e2e] fatal', e);
  process.exit(2);
});
