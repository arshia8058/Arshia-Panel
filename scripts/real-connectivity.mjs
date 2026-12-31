#!/usr/bin/env node
/**
 * REAL end-to-end connectivity test (no mocks):
 *  1. starts Arshia-Panel (or uses --url of a running one, e.g. inside an Altare-like container),
 *  2. logs in, creates a real user, downloads the user's real subscription,
 *  3. for every share link: starts a real Xray client with that link and fetches a URL through it (curl over SOCKS5),
 *  4. checks the traffic shows up on the user, checks the MTProto link against Telegram (resPQ),
 *  5. runs the sing-box profile with a real sing-box client (when --singbox is given),
 *  6. suspends / expires the user and verifies the same links STOP working.
 *
 * Usage:
 *   node scripts/real-connectivity.mjs --entry dist/server/index.js      (starts its own panel)
 *   node scripts/real-connectivity.mjs --url http://127.0.0.1:3000 --admin admin --password '...'
 * Options: --xray <path to xray binary for the client> (default: the panel's data/bin/xray or XRAY_BIN)
 *          --connect-host/--connect-port  override the address the clients dial (when the public address is not reachable from here)
 *          --singbox <path to sing-box binary>  --report <file.json>
 *          --force-host <ip>  FORCE_HOST for the panel this script starts (default: this machine's first non-loopback IPv4,
 *                             so links carry a real interface IP:port, never 127.0.0.1)
 *          --long <secs>  long-lived check: every Xray link and every sing-box profile keeps one tunnel streaming from a local
 *                         slow server for <secs> s at the same time, and one MTProto connection answers resPQ every 15 s
 *                         (the panel this script starts gets ARSHIA_EGRESS_ALLOW_PRIVATE=1 so its Xray may reach the local server)
 *          --edge-no-proto  the emulated edge does not send X-Forwarded-Proto
 *          --expect-host <host> --expect-port <port>  assert every link / the subscription URL / the MTProto link use exactly this direct address
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : a), []));
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

let panel = null;
let panelLog = '';
let base = args.url;
const admin = args.admin || 'admin';
const password = args.password || 'Real-Test-Pass-1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-real-'));

if (!base) {
  const port = Number(args.port || (await freePort()));
  const ifaceIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  const forceHost = args['force-host'] || ifaceIp || '127.0.0.1';
  if (!args['expect-host']) { args['expect-host'] = forceHost; args['expect-port'] = String(port); }
  const env = { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), ADMIN_USERNAME: admin, ADMIN_PASSWORD: password, ARSHIA_TRAFFIC_INTERVAL_MS: '3000', FORCE_HOST: forceHost, ARSHIA_SUPERVISOR: '0', ...(args.long ? { ARSHIA_EGRESS_ALLOW_PRIVATE: '1' } : {}), ...(args['edge-name'] ? { PUBLIC_DOMAIN: args['edge-name'] } : {}) };
  panel = spawn(process.execPath, [args.entry || 'dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  panel.stdout.on('data', (d) => { log += d; panelLog += d; });
  panel.stderr.on('data', (d) => { log += d; panelLog += d; });
  process.on('exit', () => panel?.kill('SIGKILL'));
  panel.on('exit', (c) => { if (c !== null && c !== 0) { console.log(log.slice(-3000)); process.exit(2); } });
  base = `http://127.0.0.1:${port}`;
}
// Configs are issued only while Xray runs (or inside the short issuance grace), so every mode —
// including --url against a container the caller started — waits for the core itself, bounded,
// before creating users or reading subscriptions. healthz answering is not enough.
async function waitForXray(what) {
  const t0 = Date.now();
  let state = 'unknown';
  for (;;) {
    try {
      const j = await (await fetch(`${base}/healthz`)).json();
      state = j.xray;
      if (j.xray === 'running') return;
    } catch {}
    if (Date.now() - t0 > 180000) throw new Error(`xray not running within 180 s (${what}, state: ${state})`);
    await sleep(1000);
  }
}
await waitForXray('startup');

// Emulated HTTPS edge (Altare HTTPS name): --edge-name panel.test [--edge-port 18443 --ca ca.pem]. In local mode the
// script starts nginx itself (scripts/edge/start-edge.sh); with --url the edge is started by the caller (CI).
const edgeName = args['edge-name'];
let edgePort = args['edge-port'] ? Number(args['edge-port']) : null;
let caFile = args.ca ? path.resolve(args.ca) : null;
if (edgeName && !args.url && !edgePort) {
  edgePort = await freePort();
  const dir = path.join(tmp, 'edge');
  execFileSync('sh', [path.resolve('scripts/edge/start-edge.sh'), edgeName, String(edgePort), new URL(base).host, dir], { stdio: 'inherit', env: { ...process.env, ...(args['edge-no-proto'] ? { EDGE_NO_PROTO: '1' } : {}) } });
  caFile = path.join(dir, 'ca.pem');
  process.on('exit', () => { try { execFileSync('nginx', ['-c', path.join(dir, 'nginx.conf'), '-s', 'stop'], { stdio: 'ignore' }); } catch {} });
}
const childEnv = { ...process.env, ...(caFile ? { SSL_CERT_FILE: caFile } : {}) };
/** Where a client really connects for a link's host:port (edge emulation / --connect-host); SNI and Host stay. */
function connectFor(host, port) {
  if (edgeName && host === edgeName && Number(port) === 443) return { host: '127.0.0.1', port: edgePort };
  return { host: args['connect-host'] || host, port: args['connect-port'] ? Number(args['connect-port']) : Number(port) };
}

let cookie = '';
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-arshia-csrf': '1', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${t.slice(0, 200)}`);
  return j;
}

await api('POST', '/api/auth/login', { username: admin, password });
const health = await (await fetch(`${base}/healthz`)).json();
record('panel healthy, xray running', health.xray === 'running', `version ${health.version}`);
// No domain configured (the default): startup behaves like v1.0.1 — READY shows the login URL on the public IP:port,
// and nothing in the console asks for a domain.
if (!args.url && !edgeName) {
  const ready = panelLog.slice(panelLog.indexOf('READY'));
  const want = `http://${args['expect-host']}:${args['expect-port']}/`;
  record('no domain: READY block shows the panel URL on the public IP:port', panelLog.includes('READY') && ready.includes(`Panel URL:             ${want}`), want);
  const nag = panelLog.match(/.*(domain|PUBLIC_DOMAIN|DIRECT_DOMAIN|HTTPS name|⚠).*/i);
  record('no domain: no domain warning or nag in the console', !nag, nag ? nag[0].trim().slice(0, 120) : 'clean');
}

// Admin visit through the HTTPS edge (as on Altare): it must never become the Direct server's address (1.3.0 learned
// `<edge name>:80` from such a visit and every "Direct" config pointed at the edge on port 80 without TLS).
if (edgeName) {
  const https = await import('node:https');
  const viaEdge = (p) => new Promise((resolve, reject) => {
    const rq = https.request({ host: '127.0.0.1', port: edgePort, servername: edgeName, path: p, method: 'GET', ca: fs.readFileSync(caFile), headers: { host: edgeName, cookie } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    rq.on('error', reject);
    rq.end();
  });
  const r1 = await viaEdge('/api/admin/dashboard');
  const r2 = await viaEdge('/api/admin/servers');
  record('admin login session works through the HTTPS edge (Host rewritten)', r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`);
  const sys = await api('GET', '/api/admin/system');
  const learned = sys.services.publicAddress.learned;
  record('admin visit through the HTTPS edge does not become the direct address', !learned || !new URL(learned).hostname.endsWith(edgeName), String(learned));
  const auto = (await api('GET', '/api/admin/servers')).items.find((x) => x.kind === 'auto');
  record('Direct server stays on the direct IP:port after an edge visit', auto?.endpoint && auto.endpoint.address === args['expect-host'] && auto.endpoint.port === Number(args['expect-port']) && !auto.endpoint.tls, auto?.endpoint ? `${auto.endpoint.address}:${auto.endpoint.port}` : 'none');
}

// --edge-xhttp-off: turn Settings → Network → "XHTTP on HTTPS domain" off (default on since 1.2.0) before reading the subscription
const edgeXhttp = !args['edge-xhttp-off'];
{
  const n = (await api('GET', '/api/admin/settings')).network;
  if (!args.url) record('setting "XHTTP on HTTPS domain" defaults to on', n.xhttpOnEdge === true, String(n.xhttpOnEdge));
  await api('PUT', '/api/admin/settings/network', { xhttpOnEdge: edgeXhttp });
}
const uname = `rt${Date.now() % 100000}`;
const user = await api('POST', '/api/admin/users', { username: uname, quotaGb: 1, days: 30 });
await waitForXray('after user creation');
const detail = await api('GET', `/api/admin/users/${user.id}`);
const subUrl = new URL((detail.subscription.urls.find((x) => x.name === 'Direct') || detail.subscription.urls[0]).url);
if (!args.url && !edgeName) record('no domain: every subscription URL is on the public IP:port', detail.subscription.urls.every((x) => x.url.startsWith(`http://${args['expect-host']}:${args['expect-port']}/`)), detail.subscription.urls.map((x) => x.url.replace(/\/sub\/.*/, '/sub/<token>')).join(', '));
if (edgeName) {
  const first = detail.subscription.urls[0].url;
  record('HTTPS name: subscription URL is https://<name>/… and listed first', first.startsWith(`https://${edgeName}/`), first.replace(/\/sub\/.*/, '/sub/<token>'));
  const h = await (await fetch(`${base}/healthz`)).json();
  const dash = await api('GET', '/api/admin/dashboard');
  record('HTTPS name: panel URL uses it', dash.services.publicAddress.url === `https://${edgeName}/`, dash.services.publicAddress.url);
}
const localSub = `${base}${subUrl.pathname}`;
// unknown client → the full list (every config is tested below); recognised apps get a tailored subset
const subRes = await fetch(localSub, { headers: { 'user-agent': 'arshia-real-test/1' } });
const userinfo = subRes.headers.get('subscription-userinfo');
const links = Buffer.from(await subRes.text(), 'base64').toString('utf8').split('\n').filter(Boolean);
record('subscription (base64, unknown client) returns the full list', links.length > 0, `${links.length} links; subscription-userinfo: ${userinfo}`);
{
  const ng = Buffer.from(await (await fetch(localSub, { headers: { 'user-agent': 'v2rayNG/1.9' } })).text(), 'base64').toString('utf8').split('\n').filter(Boolean);
  record('v2rayNG UA: tailored subset (no tg://, no SS-plugin)', ng.length > 0 && ng.every((l) => links.includes(l) && !l.startsWith('tg://') && !l.startsWith('ss://')), `${ng.length}/${links.length} links`);
}
{
  // direct public IP:port only — no tunnel hostnames, no 0.0.0.0 / 127.0.0.1 leaking from the bind address
  const addrOf = (l) => {
    if (l.startsWith('vmess://')) { const o = JSON.parse(Buffer.from(l.slice(8), 'base64').toString()); return { host: o.add, port: +o.port }; }
    const u = new URL(l.startsWith('tg://') ? l.replace('tg://proxy?', 'http://x/?') : l);
    if (l.startsWith('tg://')) return { host: u.searchParams.get('server'), port: +u.searchParams.get('port') };
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: +u.port };
  };
  // sudoku:// is a separate TCP listener with its own scheme and its own port: new URL() would read
  // the base64 payload as a hostname, so those links are checked on their own terms instead.
  const sudokuLinks = links.filter((l) => l.startsWith('sudoku://'));
  const proxyLinks = links.filter((l) => !l.startsWith('sudoku://'));
  const all = proxyLinks.map((l) => ({ l, ...addrOf(l) }));
  const eh = args['expect-host'], ep = args['expect-port'] ? Number(args['expect-port']) : null;
  const isEdge = (a) => edgeName && a.host === edgeName && a.port === 443 && !a.l.startsWith('tg://');
  const bad = all.filter((a) => !isEdge(a) && (/trycloudflare/i.test(a.l) || a.host === '0.0.0.0' || a.host === '::' || (eh && eh !== '127.0.0.1' && a.host.startsWith('127.')) || (eh && a.host !== eh) || (ep && a.port !== ep)));
  if (edgeName) {
    const ed = all.filter(isEdge);
    const xh = ed.filter((a) => /type=xhttp/.test(a.l));
    record('HTTPS name: WS/WS-0RTT/HTTPUpgrade configs on <name>:443 with TLS; gRPC/REALITY/MTProto only direct', ed.length > 0 && ed.every((a) => !/type=(grpc|tcp)|security=reality/.test(a.l)), `${ed.length} edge configs`);
    if (edgeXhttp) record('HTTPS name, "XHTTP on HTTPS domain" ON (default): XHTTP on <name>:443 is packet-up with alpn=h2,http/1.1', xh.length > 0 && xh.every((a) => /mode=packet-up/.test(a.l) && /alpn=h2(,|%2C)http(%2F|\/)1\.1(&|#|$)/i.test(a.l)), `${xh.length} XHTTP edge configs`);
    else record('HTTPS name, "XHTTP on HTTPS domain" OFF: no XHTTP on <name>:443, XHTTP only direct', xh.length === 0 && all.some((a) => !isEdge(a) && /type=xhttp/.test(a.l)), `${xh.length} XHTTP edge configs`);
  }
  record('every link uses the direct public IP:port (no tunnel, no 0.0.0.0/127.0.0.1)', bad.length === 0 && all.length > 0, eh ? `expected ${eh}:${ep ?? '*'}; ${all.length - bad.length}/${all.length} ok${bad.length ? '; bad: ' + bad.map((b) => `${b.host}:${b.port}`).join(', ') : ''}` : `${[...new Set(all.map((a) => `${a.host}:${a.port}`))].join(', ')}`);
  if (sudokuLinks.length) {
    const addrs = sudokuLinks.map((l) => {
      try {
        const o = JSON.parse(Buffer.from(l.slice('sudoku://'.length), 'base64url').toString('utf8'));
        return { host: String(o.h || ''), port: Number(o.p || 0) };
      } catch {
        return { host: '', port: 0 };
      }
    });
    const badSudoku = addrs.filter((a) => !a.host || !a.port || a.host === '0.0.0.0' || a.host === '::' || a.host.startsWith('127.'));
    record('every Sudoku link points at its own public host:port', badSudoku.length === 0, addrs.map((a) => `${a.host}:${a.port}`).join(', '));
  }
  const sh = subUrl.hostname.replace(/^\[|\]$/g, '');
  record('subscription URL uses the direct public IP:port', (!eh || sh === eh) && (!ep || Number(subUrl.port || 80) === ep) && sh !== '0.0.0.0' && !/trycloudflare/.test(subUrl.host), subUrl.origin);
}

const xrayBin = args.xray || process.env.XRAY_BIN || path.join(tmp, 'data', 'bin', 'xray');
const connectHost = args['connect-host'];
const connectPort = args['connect-port'] ? Number(args['connect-port']) : null;
const target = args.target || 'http://www.gstatic.com/generate_204';

function linkToOutbound(link) {
  // minimal independent parser (does not reuse the panel's code on purpose)
  if (link.startsWith('vmess://')) {
    const o = JSON.parse(Buffer.from(link.slice(8), 'base64').toString());
    return { protocol: 'vmess', addr: o.add, port: +o.port, net: o.net, path: o.path, host: o.host, mode: o.type && o.type !== 'none' ? o.type : o.mode, tls: o.tls === 'tls', sni: o.sni, alpn: o.alpn, settings: (a, p) => ({ address: a, port: p, id: o.id, alterId: 0, security: 'auto' }) };
  }
  const u = new URL(link);
  const proto = u.protocol.slice(0, -1);
  if (proto === 'ss') {
    const [method, pw] = Buffer.from(decodeURIComponent(u.username), 'base64url').toString().split(/:(.*)/s);
    const kv = Object.fromEntries(decodeURIComponent(u.searchParams.get('plugin') || '').split(';').slice(1).map((x) => x.split('=')));
    return { protocol: 'shadowsocks', addr: u.hostname, port: +u.port, net: 'ws', path: kv.path, host: kv.host, tls: 'tls' in kv, settings: (a, p) => ({ address: a, port: p, method, password: pw }) };
  }
  const q = u.searchParams;
  const cred = decodeURIComponent(u.username);
  const flow = q.get('flow');
  return {
    protocol: proto, addr: u.hostname, port: +u.port, net: q.get('type'), path: q.get('type') === 'grpc' ? q.get('serviceName') : q.get('path'), host: q.get('host'), mode: q.get('mode'), alpn: q.get('alpn'),
    tls: q.get('security') === 'tls', reality: q.get('security') === 'reality' ? { serverName: q.get('sni'), fingerprint: q.get('fp') || 'chrome', password: q.get('pbk'), shortId: q.get('sid'), spiderX: q.get('spx') || '/' } : null, sni: q.get('sni'),
    settings: (a, p) => (proto === 'vless' ? { address: a, port: p, id: cred, encryption: 'none', ...(flow ? { flow } : {}) } : { address: a, port: p, password: cred })
  };
}

function streamOf(o) {
  const h = o.host || undefined;
  let ss;
  if (o.net === 'ws') ss = { network: 'ws', wsSettings: { path: o.path, host: h } };
  else if (o.net === 'httpupgrade') ss = { network: 'httpupgrade', httpupgradeSettings: { path: o.path, host: h } };
  else if (o.net === 'grpc') ss = { network: 'grpc', grpcSettings: { serviceName: o.path, multiMode: o.mode === 'multi' } };
  else if (o.net === 'xhttp') ss = { network: 'xhttp', xhttpSettings: { path: o.path, host: h, mode: o.mode || 'auto' } };
  else if (o.net === 'tcp' || o.net === 'raw') ss = { network: 'raw' };
  else throw new Error(`unknown transport ${o.net}`);
  if (o.tls) Object.assign(ss, { security: 'tls', tlsSettings: { serverName: o.sni || o.host, ...(o.alpn ? { alpn: o.alpn.split(',') } : {}), ...(caFile ? { certificates: [{ usage: 'verify', certificateFile: caFile }] } : {}) } });
  if (o.reality) Object.assign(ss, { security: 'reality', realitySettings: o.reality });
  return ss;
}

async function runClient(link) {
  const o = linkToOutbound(link);
  const { host: addr, port } = connectFor(o.addr, o.port);
  const socks = await freePort();
  const cfg = { log: { loglevel: 'warning' }, inbounds: [{ listen: '127.0.0.1', port: socks, protocol: 'socks', settings: { udp: false } }], outbounds: [{ protocol: o.protocol, settings: o.settings(addr, port), streamSettings: streamOf(o) }] };
  const f = path.join(tmp, `c-${socks}.json`);
  fs.writeFileSync(f, JSON.stringify(cfg));
  const p = spawn(xrayBin, ['run', '-c', f], { stdio: 'ignore', env: childEnv });
  for (let i = 0; i < 40; i++) { if (await new Promise((r) => { const s = net.connect(socks, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) break; await sleep(150); }
  await sleep(300);
  return { p, socks, o };
}

function curlVia(socks, url = target) {
  try {
    const out = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code} %{size_download} %{time_total}', '--max-time', '20', '--socks5-hostname', `127.0.0.1:${socks}`, url], { encoding: 'utf8' });
    const [code, size, time] = out.trim().split(' ');
    return { ok: code === '204' || code === '200', code, size: +size, time: +time };
  } catch (e) {
    return { ok: false, code: 'ERR', error: e.message.split('\n')[0] };
  }
}

// Sudoku is not an Xray outbound: it has its own client, so this script cannot drive it.
if (links.some((l) => l.startsWith('sudoku://'))) console.log('NOT VERIFIED  Sudoku traffic — needs the Sudoku client; this script only drives xray');
const xrayLinks = links.filter((l) => !l.startsWith('tg://') && !l.startsWith('sudoku://'));
const variants = [];
for (const link of xrayLinks) {
  const name = decodeURIComponent(link.startsWith('vmess://') ? JSON.parse(Buffer.from(link.slice(8), 'base64').toString()).ps : new URL(link).hash.slice(1));
  const { p, socks } = await runClient(link);
  // the public test targets occasionally drop a request from CI runners: up to 2 retries, each attempt is reported
  let r, big, okBig, tries = 0;
  do {
    if (tries) await sleep(1500);
    tries++;
    r = curlVia(socks);
    // a bigger download to produce measurable traffic
    big = curlVia(socks, args['big-url'] || 'http://speed.cloudflare.com/__down?bytes=2000000');
    okBig = big.ok && big.size >= 1_900_000;
  } while (!(r.ok && okBig) && tries < 3);
  p.kill('SIGKILL');
  record(`real traffic via ${name}`, r.ok && okBig, `HTTP ${r.code} in ${r.time}s; 2 MB download HTTP ${big.code} (${big.size} bytes)${tries > 1 ? ` (attempt ${tries})` : ''}`);
  variants.push({ name, ok: r.ok && okBig });
}
record(`subscription carries ≥ 12 Xray configs, all passing real traffic`, xrayLinks.length >= 12 && variants.every((v) => v.ok), `${variants.filter((v) => v.ok).length}/${xrayLinks.length}`);

// Connection Profiles: every registry profile this subscription offers must have passed a real Xray handshake above;
// a subscription config without a registry profile, or a profile that is not supported+active, is a failure.
{
  const reg = await api('GET', '/api/admin/profiles');
  const byId = new Map(reg.profiles.map((p) => [p.id, p]));
  const cfgs = (await api('GET', `/api/admin/users/${user.id}/configs`)).items.filter((c) => c.protocol !== 'mtproto');
  // match on the link without its #remark (vmess: without "ps"), since remarks may be tailored per subscription
  const key = (l) => (l.startsWith('vmess://') ? (({ ps, ...o }) => JSON.stringify(o))(JSON.parse(Buffer.from(l.slice(8), 'base64').toString())) : l.split('#')[0]);
  const subKeys = new Map(xrayLinks.map((l, i) => [key(l), !!variants[i]?.ok]));
  const seen = new Map();
  for (const c of cfgs) if (subKeys.has(key(c.link))) seen.set(c.profileId, (seen.get(c.profileId) ?? true) && subKeys.get(key(c.link)));
  const bad = [...seen].filter(([id, ok]) => !ok || !byId.get(id)?.availability?.active).map(([id]) => String(id));
  const untested = reg.profiles.filter((p) => p.availability.active && !seen.has(p.id)).map((p) => p.id);
  record(`every offered Connection Profile passed a real Xray handshake (${seen.size} profiles)`, seen.size > 0 && !bad.length, bad.length ? `failing/unregistered: ${bad.join(', ')}` : `not offered on this endpoint/settings: ${untested.length}`);

  // Profiles that are selectable but not offered with default settings (XHTTP modes chosen per inbound): switch every
  // XHTTP inbound to all three modes, require a real handshake for each newly offered profile, then restore.
  const xin = (await api('GET', '/api/admin/protocols')).inbounds.filter((ib) => ib.transport === 'xhttp' && ib.enabled);
  const saved = xin.map((ib) => [ib.id, ib.settings.modes?.length ? ib.settings.modes : ib.settings.security === 'reality' ? ['stream-one', 'stream-up', 'packet-up'] : ['packet-up', 'stream-up']]);
  for (const ib of xin) await api('PUT', `/api/admin/inbounds/${ib.id}`, { modes: ['packet-up', 'stream-up', 'stream-one'] });
  await waitForXray('after XHTTP modes change');
  const extra = (await api('GET', `/api/admin/users/${user.id}/configs`)).items.filter((c) => c.protocol !== 'mtproto' && c.profileId && !seen.has(c.profileId));
  const extraIds = new Map();
  for (const c of extra) {
    if (extraIds.has(c.profileId)) continue;
    const { p, socks } = await runClient(c.link);
    let r, tries = 0;
    do { if (tries) await sleep(1500); tries++; r = curlVia(socks); } while (!r.ok && tries < 3);
    p.kill('SIGKILL');
    extraIds.set(c.profileId, r.ok);
    record(`real traffic via selectable profile ${c.profileId}`, r.ok, `HTTP ${r.code}${tries > 1 ? ` (attempt ${tries})` : ''}`);
  }
  for (const [id, modes] of saved) await api('PUT', `/api/admin/inbounds/${id}`, { modes });
  await waitForXray('after XHTTP modes restore');
}

const tg = links.find((l) => l.startsWith('tg://'));
if (tg) {
  const q = new URL(tg.replace('tg://proxy', 'http://x/proxy')).searchParams;
  const { mtprotoProbe } = await import(pathToModule('adapters/mtproto/client.js'));
  const r = await mtprotoProbe(connectHost || q.get('server'), connectPort || Number(q.get('port')), q.get('secret'));
  record('MTProto user link: Telegram DC answers resPQ through the proxy', r.ok, r.ok ? `${r.ms} ms` : r.error);
} else record('MTProto link present in subscription', false, 'no tg:// link');

function pathToModule(rel) {
  const distDir = path.resolve(args['dist'] || 'dist/server');
  return 'file://' + path.join(distDir, rel);
}

await sleep(Number(args['traffic-wait'] || 8000));
const after = await api('GET', `/api/admin/users/${user.id}`);
record('traffic accounted to the user (Xray stats + MTProto counters)', after.used > 1_000_000, `used ${after.used} bytes (up ${after.usedUp}, down ${after.usedDown})`);
const traffic = await api('GET', `/api/admin/users/${user.id}/traffic`);
record('per-day traffic series populated', traffic.days.length > 0 && traffic.days[0].down > 0, JSON.stringify(traffic.days.slice(-1)));

// Per-config exports (the "Xray", "Fragment" and "sing-box" buttons of the subscription page): every one is run with a real client
async function runXrayJson(cfg) {
  const socks = await freePort();
  cfg.inbounds = [{ listen: '127.0.0.1', port: socks, protocol: 'socks' }];
  if (caFile) for (const ob of cfg.outbounds) if (ob.streamSettings?.tlsSettings) ob.streamSettings.tlsSettings.certificates = [{ usage: 'verify', certificateFile: caFile }];
  for (const ob of cfg.outbounds) if (ob.settings?.address) Object.assign(ob.settings, (({ host, port }) => ({ address: host, port }))(connectFor(ob.settings.address, ob.settings.port)));
  const f = path.join(tmp, `xjson-${socks}.json`);
  fs.writeFileSync(f, JSON.stringify(cfg));
  const p = spawn(xrayBin, ['run', '-c', f], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  p.stdout.on('data', (d) => (err += d));
  // wait for the client SOCKS port itself (a fixed sleep raced slow CI runners: curl exit 7 =
  // connection refused to a client that had not finished starting, reported as a config failure)
  for (let i = 0; i < 40; i++) { if (await new Promise((r) => { const s = net.connect(socks, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) break; await sleep(150); }
  await sleep(300);
  let r = curlVia(socks);
  if (!r.ok) { await sleep(1500); r = curlVia(socks); }
  if (!r.ok && err.trim()) console.log(`  xray json client log: ${err.trim().slice(-500)}`);
  p.kill('SIGKILL');
  return r;
}
{
  const all = await (await fetch(`${localSub}?format=xray`)).json();
  record('format=xray: one full client config per Xray link', Array.isArray(all) && all.length === xrayLinks.length, `${all.length} configs`);
  let ok = 0, frag = 0, fragOk = 0;
  for (let i = 0; i < xrayLinks.length; i++) {
    const one = await (await fetch(`${localSub}?format=xray&i=${i}`)).json();
    const r = await runXrayJson(one);
    if (r.ok) ok++; else console.log(`  xray json #${i} (${one.remarks}) failed: HTTP ${r.code}`);
    if (/security=reality/.test(xrayLinks[i]) && /type=tcp/.test(xrayLinks[i])) {
      frag++;
      const fc = await (await fetch(`${localSub}?format=fragment&i=${i}`)).json();
      const hasFragment = fc.outbounds?.some((o) => o.streamSettings?.finalmask?.tcp?.some((m) => m.type === 'fragment' && m.settings?.packets && m.settings?.lengths?.length && m.settings?.delays?.length));
      if (!hasFragment) console.log(`  fragment #${i}: export carries no finalmask fragment layer/params`);
      const fr = hasFragment ? await runXrayJson(fc) : { ok: false, code: 'NO-FRAGMENT' };
      if (fr.ok) fragOk++; else console.log(`  fragment #${i} failed: HTTP ${fr.code}`);
    }
  }
  record('format=xray&i=N: every per-config Xray JSON passes real traffic', ok === xrayLinks.length, `${ok}/${xrayLinks.length}`);
  record('format=fragment&i=N: every TLS-Fragment export (REALITY-Vision links) passes real traffic', frag > 0 && fragOk === frag, `${fragOk}/${frag}`);
}

if (args.singbox) {
  let tested = 0, passed = 0, checkFail = '';
  for (let i = 0; i < xrayLinks.length; i++) {
    const prof = await (await fetch(`${localSub}?format=singbox&i=${i}`)).json();
    const first = prof.outbounds.find((o) => ['vless', 'vmess', 'trojan'].includes(o.type));
    if (!first) continue; // shadowsocks needs the external v2ray-plugin; XHTTP / gRPC-multi have no sing-box form
    tested++;
    const mixed = await freePort();
    prof.inbounds = [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: mixed }];
    prof.route.auto_detect_interface = false;
    prof.dns = { servers: [{ tag: 'local', type: 'local' }], final: 'local' };
    prof.route.default_domain_resolver = 'local';
    if (caFile) for (const o of prof.outbounds) if (o.tls?.enabled && !o.tls.reality) o.tls.certificate_path = caFile;
    for (const o of prof.outbounds) if (o.server) { const c = connectFor(o.server, o.server_port); o.server = c.host; o.server_port = c.port; }
    prof.outbounds.find((o) => o.tag === 'Select').default = first.tag;
    const f = path.join(tmp, `sb-${i}.json`);
    fs.writeFileSync(f, JSON.stringify(prof));
    try { execFileSync(args.singbox, ['check', '-c', f], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { checkFail ||= `${first.tag}: ${(e.stderr || e.message).toString().slice(0, 200)}`; continue; }
    const sbLog = fs.openSync(path.join(tmp, `sb-${i}.log`), 'w');
    const p = spawn(args.singbox, ['run', '-c', f], { stdio: ['ignore', sbLog, sbLog], env: childEnv });
    await sleep(2500);
    let r;
    try { r = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '20', '-x', `socks5h://127.0.0.1:${mixed}`, target], { encoding: 'utf8' }); } catch (e) { r = 'ERR'; }
    p.kill('SIGKILL');
    if (r === '204' || r === '200') passed++; else console.log(`  sing-box "${first.tag}" failed: HTTP ${r} (log ${path.join(tmp, `sb-${i}.log`)})`);
  }
  record('format=singbox&i=N: every sing-box export passes `sing-box check`', !checkFail && tested > 0, checkFail || `${tested} profiles`);
  record('format=singbox&i=N: real sing-box client passes traffic for every sing-box-capable config', tested > 0 && passed === tested, `${passed}/${tested}`);
}


// ---- long-lived traffic (--long <secs>): every tunnel open at the same time for the whole period, data every second
if (args.long && args.long !== 'true') {
  const LONG = Number(args.long);
  const http = await import('node:http');
  const slow = http.createServer((req, res) => {
    const n = Number(new URL(req.url, 'http://x').searchParams.get('s') || LONG);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(n * 1024) });
    let i = 0;
    const t = setInterval(() => { res.write(Buffer.alloc(1024, 120)); if (++i >= n) { clearInterval(t); res.end(); } }, 1000);
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  // a public name for 127.0.0.1: an IP literal is blocked by the panel's routing (private CIDRs); the name reaches the
  // freedom outbound, which lets loopback through only with ARSHIA_EGRESS_ALLOW_PRIVATE=1 (set for the panel this script starts)
  const slowUrl = `http://${args["long-host"] || "localtest.me"}:${slow.address().port}/slow?s=${LONG}`;
  const { execFile } = await import('node:child_process');
  const curlLong = (proxyArgs) => new Promise((resolve) => {
    const t0 = Date.now();
    execFile('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code} %{size_download}', '--max-time', String(LONG + 60), ...proxyArgs, slowUrl], { encoding: 'utf8' }, (e, out) => {
      const [code, size] = String(out || '').trim().split(' ');
      const secs = (Date.now() - t0) / 1000;
      resolve({ ok: code === '200' && Number(size) === LONG * 1024 && secs >= LONG - 1, detail: `HTTP ${code || 'ERR'} ${size || 0}/${LONG * 1024} bytes in ${secs.toFixed(0)} s` });
    });
  });
  const procs = [];
  const jobs = [];
  for (const link of xrayLinks) {
    const name = decodeURIComponent(link.startsWith('vmess://') ? JSON.parse(Buffer.from(link.slice(8), 'base64').toString()).ps : new URL(link).hash.slice(1));
    const { p, socks } = await runClient(link);
    procs.push(p);
    jobs.push(curlLong(['--socks5-hostname', `127.0.0.1:${socks}`]).then((r) => ({ name: `Xray client · ${name}`, ...r })));
  }
  if (args.singbox) {
    for (let i = 0; i < xrayLinks.length; i++) {
      const prof = await (await fetch(`${localSub}?format=singbox&i=${i}`)).json();
      const first = prof.outbounds.find((o) => ['vless', 'vmess', 'trojan'].includes(o.type));
      if (!first) continue;
      const mixed = await freePort();
      prof.inbounds = [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: mixed }];
      prof.route.auto_detect_interface = false;
      prof.dns = { servers: [{ tag: 'local', type: 'local' }], final: 'local' };
      prof.route.default_domain_resolver = 'local';
      // the profile's route sends private addresses direct; the long-lived check must go through the proxy
      prof.route.rules = (prof.route.rules || []).filter((r) => !r.ip_is_private && !r.ip_cidr);
      prof.route.final = 'Select';
      if (caFile) for (const o of prof.outbounds) if (o.tls?.enabled && !o.tls.reality) o.tls.certificate_path = caFile;
      for (const o of prof.outbounds) if (o.server) { const c = connectFor(o.server, o.server_port); o.server = c.host; o.server_port = c.port; }
      prof.outbounds.find((o) => o.tag === 'Select').default = first.tag;
      const f = path.join(tmp, `sbl-${i}.json`);
      fs.writeFileSync(f, JSON.stringify(prof));
      const p = spawn(args.singbox, ['run', '-c', f], { stdio: 'ignore', env: childEnv });
      procs.push(p);
      await sleep(400);
      jobs.push(sleep(2500).then(() => curlLong(['-x', `socks5h://127.0.0.1:${mixed}`])).then((r) => ({ name: `sing-box client · ${first.tag}`, ...r })));
    }
  }
  const tgLink = links.find((l) => l.startsWith('tg://'));
  if (tgLink) {
    const q = new URL(tgLink.replace('tg://proxy', 'http://x/proxy')).searchParams;
    const { makeClientHandshake, TAG_PADDED } = await import(pathToModule('adapters/mtproto/obfs.js'));
    const crypto = await import('node:crypto');
    jobs.push(new Promise((resolve) => {
      const t0 = Date.now();
      const secret = Buffer.from(q.get('secret').replace(/^dd/, '').slice(0, 32), 'hex');
      const s = net.connect({ host: connectHost || q.get('server'), port: connectPort || Number(q.get('port')) });
      let enc, dec, buf = Buffer.alloc(0), sent = 0, answered = 0, nonce = null, timer = null, done = false;
      const finish = (ok, why) => { if (done) return; done = true; clearInterval(timer); s.destroy(); resolve({ name: 'MTProto (one connection, resPQ every 15 s)', ok, detail: `${answered}/${sent} answered over ${((Date.now() - t0) / 1000).toFixed(0)} s${why ? ' — ' + why : ''}` }); };
      const ask = () => {
        nonce = crypto.randomBytes(16);
        const msg = Buffer.alloc(40);
        msg.writeBigUInt64LE((BigInt(Math.floor(Date.now() / 1000)) << 32n) | (BigInt(crypto.randomInt(0, 2 ** 30)) << 2n), 8);
        msg.writeUInt32LE(20, 16); msg.writeUInt32LE(0xbe7e8ef1, 20); nonce.copy(msg, 24);
        const frame = Buffer.alloc(4); frame.writeUInt32LE(msg.length, 0);
        sent++;
        return enc.update(Buffer.concat([frame, msg]));
      };
      s.on('connect', () => {
        const hs = makeClientHandshake(TAG_PADDED, 2, secret);
        enc = hs.enc; dec = hs.dec;
        s.write(Buffer.concat([hs.packet, ask()]));
        timer = setInterval(() => {
          if (answered < sent) return finish(false, 'no answer within 15 s');
          if (Date.now() - t0 >= LONG * 1000) return finish(true);
          s.write(ask());
        }, 15000);
      });
      s.on('data', (d) => {
        buf = Buffer.concat([buf, dec.update(d)]);
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0) & 0x7fffffff;
          if (buf.length < 4 + len) break;
          const pkt = buf.subarray(4, 4 + len);
          buf = buf.subarray(4 + len);
          if (len >= 40 && pkt.readUInt32LE(20) === 0x05162463 && pkt.subarray(24, 40).equals(nonce)) answered++;
          else return finish(false, `unexpected answer (${len} bytes)`);
        }
      });
      s.on('error', (e) => finish(false, e.message));
      s.on('close', () => finish(false, 'connection closed'));
    }));
  }
  console.log(`  long-lived: ${jobs.length} tunnels streaming for ${LONG} s…`);
  const out = await Promise.all(jobs);
  for (const p of procs) p.kill('SIGKILL');
  slow.close();
  for (const r of out) record(`long-lived ${LONG} s: ${r.name}`, r.ok, r.detail);
  record(`long-lived ${LONG} s: every tunnel stayed up`, out.length > 0 && out.every((r) => r.ok), `${out.filter((r) => r.ok).length}/${out.length}`);
}

// The client-app import path over the HTTPS name: headers, Base64, v2rayNG/Hiddify parsing, Clash/sing-box UAs, real traffic
if (edgeName) {
  const httpsSub = detail.subscription.urls[0].url;
  const a = [path.resolve('scripts/sub-check.mjs'), httpsSub, '--resolve', `${edgeName}:443:127.0.0.1:${edgePort}`, '--ca', caFile, '--xray', xrayBin, ...(args.singbox ? ['--singbox', args.singbox] : []), '--report', path.join(tmp, 'sub-check.json')];
  let out = '', ok = true;
  try { out = execFileSync(process.execPath, a, { encoding: 'utf8', env: childEnv }); } catch (e) { ok = false; out = String(e.stdout || '') + String(e.stderr || ''); }
  console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  record('sub-check over the emulated HTTPS edge (import + real traffic)', ok, (out.match(/(\d+\/\d+) subscription checks passed/) || [])[1]);
}

// enforcement: suspend → links must stop working; reactivate → work again; expiry → stop
async function linkWorks() {
  const { p, socks } = await runClient(xrayLinks[0]);
  const r = curlVia(socks);
  p.kill('SIGKILL');
  return r.ok;
}
// ---- admin benchmark + Smart Connection (with --long: the panel may reach a local speed target by name)
if (args.long && args.long !== 'true') {
  const http = await import('node:http');
  const tgt = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/__down') { const n = Number(u.searchParams.get('bytes') || 0); res.writeHead(200, { 'content-length': n }); return res.end(Buffer.alloc(n, 97)); }
    if (u.pathname === '/__up') { let n = 0; req.on('data', (d) => (n += d.length)); req.on('end', () => res.writeHead(200, { 'content-length': String(n).length }).end(String(n))); return; }
    res.writeHead(404, { 'content-length': 0 }).end();
  });
  await new Promise((r) => tgt.listen(0, '127.0.0.1', r));
  await api('PUT', '/api/admin/settings/network', { benchTarget: `http://${args['long-host'] || 'localtest.me'}:${tgt.address().port}` });
  await api('POST', '/api/admin/benchmark/run', { serverId: 0, samples: 3, downMB: 1, upMB: 1 });
  let b;
  for (let t0 = Date.now(); Date.now() - t0 < 240000; await sleep(1000)) { b = await api('GET', '/api/admin/benchmark'); if (!b.status.running) break; }
  const bad = b.latest.filter((r) => !r.ok);
  record(`benchmark: every config measured through a real tunnel (${b.latest.length})`, b.latest.length > 0 && !bad.length && b.latest.every((r) => r.ping_ms > 0 && r.down_mbps > 0 && r.up_mbps > 0 && r.loss_pct === 0), bad.map((r) => `${r.protocol}/${r.variant}: ${r.error}`).join('; ') || `best ${b.best?.protocol}/${b.best?.variant} score ${b.best?.score}, ping ${b.best?.ping_ms} ms, down ${b.best?.down_mbps} Mbit/s`);
  record('smart connection: best and fallback recommended from measured scores', !!b.best && !!b.fallback && b.best.score >= b.fallback.score);
  await api('PUT', '/api/admin/settings/network', { smartOrder: true });
  const ordered = Buffer.from(await (await fetch(localSub, { headers: { 'user-agent': 'v2rayNG' } })).text(), 'base64').toString().split('\n').filter(Boolean);
  record('smart connection: subscription still lists every config when ordered by score', ordered.length > 0, `${ordered.length} configs`);
  await api('PUT', '/api/admin/settings/network', { smartOrder: false, benchTarget: '' });
  const mon = await api('GET', '/api/admin/monitor');
  record('monitoring: live values and service status', mon.services.xray.state === 'running' && typeof mon.memory.rss === 'number' && mon.benchmark.results === b.latest.length);
  tgt.close();
}
await api('POST', `/api/admin/users/${user.id}/suspend`);
await sleep(2500);
record('suspended user: connection is refused', !(await linkWorks()));
const subSusp = Buffer.from(await (await fetch(localSub, { headers: { 'user-agent': 'v2rayNG' } })).text(), 'base64').toString();
record('suspended user: subscription returns no configs', subSusp.trim() === '');
await api('POST', `/api/admin/users/${user.id}/reactivate`);
await sleep(2500);
record('reactivated user: connection works again', await linkWorks());
await api('PUT', `/api/admin/users/${user.id}`, { expireAt: Date.now() - 1000 });
await sleep(2500);
const exp = await api('GET', `/api/admin/users/${user.id}`);
record('expired user: status is expired', exp.effectiveStatus === 'expired', exp.effectiveStatus);
record('expired user: connection is refused', !(await linkWorks()));
if (tg) {
  const q = new URL(tg.replace('tg://proxy', 'http://x/proxy')).searchParams;
  const { mtprotoProbe } = await import(pathToModule('adapters/mtproto/client.js'));
  const r = await mtprotoProbe(connectHost || q.get('server'), connectPort || Number(q.get('port')), q.get('secret'), 2, 6000);
  record('expired user: MTProto secret is rejected', !r.ok, r.error || 'connected (unexpected)');
}
await api('DELETE', `/api/admin/users/${user.id}`);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (args.report) fs.writeFileSync(args.report, JSON.stringify({ at: new Date().toISOString(), base, node: process.version, results }, null, 2));
panel?.kill('SIGTERM');
process.exit(failed.length ? 1 : 0);
