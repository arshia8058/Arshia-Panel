#!/usr/bin/env node
/**
 * Upgrade + rollback test with real release ZIPs (CI).
 *   node scripts/upgrade-test.mjs --new release/Arshia-Panel-vX.zip --from v1.3.1 --from v1.4.0
 * For every --from version: download its published ZIP, start it on a fresh data folder, create a user and read its
 * subscription (full list + a tailored client), stop; start the NEW ZIP on the same data folder → the user and every
 * old config must still be there (same canonical identity or a strict superset; remarks/order/additive
 * params may change between releases); stop; start the OLD ZIP again (rollback) → same configs as the original.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const argv = process.argv.slice(2);
const froms = [];
let newZip = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--from') froms.push(argv[++i]);
  else if (argv[i] === '--new') newZip = path.resolve(argv[++i]);
}
if (!newZip || !froms.length) throw new Error('usage: --new <zip> --from vX.Y.Z [--from …]');
const REPO = process.env.GITHUB_REPOSITORY || 'arshia8058/Arshia-Panel';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };

function unzip(zip, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('unzip', ['-q', zip, '-d', dir]);
}

async function start(appDir, dataDir, port) {
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'Upgrade-Test-Pass-1', FORCE_HOST: '127.0.0.1', ARSHIA_SUPERVISOR: '0', ARSHIA_SELF_UPDATE: '0' };
  const p = spawn(process.execPath, ['index.js'], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (const t0 = Date.now(); ; await sleep(1000)) {
    try {
      const j = await (await fetch(`${base}/healthz`)).json();
      if (j.xray === 'running') break;
    } catch {}
    if (p.exitCode !== null || Date.now() - t0 > 180000) { console.log(log.slice(-3000)); throw new Error(`panel in ${appDir} did not start`); }
  }
  let cookie = '';
  const api = async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1', cookie }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${t.slice(0, 200)}`);
    return JSON.parse(t);
  };
  await api('POST', '/api/auth/login', { username: 'admin', password: 'Upgrade-Test-Pass-1' });
  const stop = async () => { p.kill('SIGTERM'); for (let i = 0; i < 30 && p.exitCode === null; i++) await sleep(500); if (p.exitCode === null) p.kill('SIGKILL'); await sleep(500); };
  return { base, api, stop };
}

async function sub(base, subPath, ua) {
  const r = await fetch(`${base}${subPath}`, { headers: { 'user-agent': ua } });
  const t = await r.text();
  return ua.startsWith('arshia') ? Buffer.from(t, 'base64').toString('utf8').split('\n').filter(Boolean) : t;
}
const FULL = 'arshia-upgrade-test/1';
const TAILORED = 'v2rayNG/1.9.30';

/**
 * Canonical config identity across panel versions: protocol, credential, host, port, transport and
 * path must survive an upgrade/rollback exactly, while remarks (e.g. the v1.22 "⚠ no-TLS" label),
 * ordering (cleartext sorted last), and known additive params (SS mux=0, XHTTP alpn list, VMess mode
 * moving to the standard `type` field) may legitimately change between releases. Comparing raw link
 * strings would fail every intentional link-format fix; comparing identity still catches a lost or
 * re-pointed config.
 */
function canon(link) {
  if (link.startsWith('vmess://')) {
    const o = JSON.parse(Buffer.from(link.slice(8), 'base64').toString('utf8'));
    const mode = o.type && o.type !== 'none' ? o.type : o.mode;
    delete o.ps;
    delete o.alpn;
    delete o.type;
    if (mode) o.mode = mode; else delete o.mode;
    return 'vmess://' + JSON.stringify(o, Object.keys(o).sort());
  }
  if (link.startsWith('tg://') || link.startsWith('sudoku://')) return link.split('#')[0];
  const u = new URL(link);
  u.hash = '';
  u.searchParams.delete('alpn');
  if (u.searchParams.get('mux') === '0') u.searchParams.delete('mux');
  const plugin = u.searchParams.get('plugin');
  if (plugin) u.searchParams.set('plugin', plugin.split(';').filter((s) => s && s !== 'mux=0').join(';'));
  u.searchParams.sort();
  return u.toString();
}
const canonSet = (links) => new Set(links.map(canon));
const decodeSub = (text) => Buffer.from(text, 'base64').toString('utf8').split('\n').filter(Boolean);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-upgrade-'));
for (const v of froms) {
  const oldZip = path.join(work, `${v}.zip`);
  const r = await fetch(`https://github.com/${REPO}/releases/download/${v}/Arshia-Panel-${v}.zip`);
  if (!r.ok) throw new Error(`download ${v}: HTTP ${r.status}`);
  fs.writeFileSync(oldZip, Buffer.from(await r.arrayBuffer()));
  const oldDir = path.join(work, `app-${v}`), newDir = path.join(work, `app-new-${v}`), dataDir = path.join(work, `data-${v}`);
  unzip(oldZip, oldDir);
  unzip(newZip, newDir);
  const port = await freePort();

  let s = await start(oldDir, dataDir, port);
  const u = await s.api('POST', '/api/admin/users', { username: `up${v.replace(/\W/g, '')}`, quotaGb: 1, days: 30 });
  const detail = await s.api('GET', `/api/admin/users/${u.id}`);
  const subPath = new URL(detail.subscription.urls[0].url).pathname;
  const before = await sub(s.base, subPath, FULL);
  const beforeTailored = await sub(s.base, subPath, TAILORED);
  await s.stop();
  record(`${v}: old build serves a subscription`, before.length > 0, `${before.length} links`);

  s = await start(newDir, dataDir, port);
  const after = await sub(s.base, subPath, FULL);
  const afterTailored = await sub(s.base, subPath, TAILORED);
  const user = await s.api('GET', `/api/admin/users/${u.id}`).catch(() => null);
  await s.stop();
  const afterSet = canonSet(after);
  const missing = before.filter((l) => !afterSet.has(canon(l)));
  record(`${v} → new: user kept`, !!user && user.username === u.username);
  record(`${v} → new: every old config kept (identity; superset/remark/order changes allowed)`, !missing.length, missing.length ? `missing ${missing.length}: ${missing.map((l) => l.split('#')[1] || l.slice(0, 40)).join(', ')}` : `${before.length} → ${after.length} links`);
  const beforeT = decodeSub(beforeTailored), afterT = decodeSub(afterTailored);
  const afterTSet = canonSet(afterT);
  const missingT = beforeT.filter((l) => !afterTSet.has(canon(l)));
  record(`${v} → new: tailored (${TAILORED}) configs kept`, beforeT.length > 0 && !missingT.length, `${beforeT.length} → ${afterT.length} links${missingT.length ? `, missing ${missingT.length}` : ''}`);

  s = await start(oldDir, dataDir, port);
  const back = await sub(s.base, subPath, FULL);
  await s.stop();
  const backSet = canonSet(back), beforeSet = canonSet(before);
  const rollbackSame = backSet.size === beforeSet.size && [...beforeSet].every((k) => backSet.has(k));
  record(`new → ${v} rollback: same configs as the original (identity)`, rollbackSame, `${back.length} links`);
}
fs.writeFileSync('upgrade-test.json', JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
