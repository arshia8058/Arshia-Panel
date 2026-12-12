#!/usr/bin/env node
/**
 * Subscription import check — does what a client app does when you paste the subscription URL, with independent
 * parsers that follow v2rayNG / Hiddify rules (no panel code is reused):
 *   - fetches the URL like v2rayNG, Hiddify, Streisand, Clash Meta and sing-box (their User-Agents), no redirects followed
 *   - checks status, Content-Type, subscription-userinfo, profile-update-interval, profile-title, content-disposition
 *   - decodes the body the way v2rayNG does (Base64, standard or URL-safe, padding optional) and parses every line
 *     (vmess JSON, vless/trojan URI incl. ws/httpupgrade/grpc/xhttp/tcp + tls/reality, ss SIP002 + v2ray-plugin, tg://)
 *   - validates the Clash YAML and sing-box JSON variants (and runs `sing-box check` when --singbox is given)
 *   - optionally (--xray) builds an Xray client from each parsed link and fetches a URL through it (real traffic)
 *
 * Usage:
 *   node scripts/sub-check.mjs https://panel.example.com/sub/<token> [--xray ./xray] [--singbox ./sing-box]
 *   test options: --resolve host:port:ip:port (connect elsewhere, keep SNI/Host)  --ca ca.pem (extra trusted CA)
 * Exit code 0 = every check passed.
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const subUrl = argv.find((a) => /^https?:\/\//.test(a));
const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (!subUrl) { console.error('usage: sub-check.mjs <subscription url> [--xray path] [--singbox path] [--resolve host:port:ip:port] [--ca file]'); process.exit(2); }
const resolve = (opt('resolve') || '').split(',').filter(Boolean).map((r) => { const [h, p, ip, ip2] = r.split(':'); return { h, p: +p, ip, port: +ip2 }; });
const ca = opt('ca') ? fs.readFileSync(opt('ca')) : undefined;
const results = [];
const rec = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mapAddr = (host, port) => resolve.find((r) => r.h === host && r.p === port) || null;

function get(url, ua) {
  return new Promise((done, fail) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const port = +(u.port || (isHttps ? 443 : 80));
    const m = mapAddr(u.hostname, port);
    const req = (isHttps ? https : http).request({ host: m ? m.ip : u.hostname, port: m ? m.port : port, path: u.pathname + u.search, method: 'GET', servername: isHttps ? u.hostname : undefined, ca, headers: { host: u.host, 'user-agent': ua, accept: '*/*', 'accept-encoding': 'identity' }, timeout: 20000 }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', fail);
    req.end();
  });
}

// ---------------------------------------------------------------- v2rayNG-style decoding and parsing
function v2rayngDecode(text) {
  const t = text.trim().replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]+$/.test(t)) return null;
  const b = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return /:\/\//.test(b) ? b : null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseLink(line) {
  const errs = [];
  const need = (c, m) => { if (!c) errs.push(m); };
  let o;
  if (line.startsWith('vmess://')) {
    let j;
    try { j = JSON.parse(Buffer.from(line.slice(8).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return { errs: ['vmess body is not base64 JSON'] }; }
    o = { proto: 'vmess', host: j.add, port: +j.port, id: j.id, net: j.net || 'tcp', path: j.path || '', hostHdr: j.host || '', tls: j.tls === 'tls', sni: j.sni || '', mode: j.net === 'grpc' ? j.type : j.mode, alpn: j.alpn || '', name: j.ps };
    need(String(j.v) === '2', 'vmess v must be 2');
    need(UUID.test(j.id || ''), 'vmess id must be a UUID');
  } else if (line.startsWith('ss://')) {
    const u = new URL(line);
    const info = decodeURIComponent(u.username);
    const dec = info.includes(':') ? info : Buffer.from(info.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString();
    const [method, ...pw] = dec.split(':');
    const plugin = decodeURIComponent(u.searchParams.get('plugin') || '').split(';');
    const kv = Object.fromEntries(plugin.slice(1).map((x) => [x.split('=')[0], x.split('=').slice(1).join('=')]));
    o = { proto: 'shadowsocks', host: u.hostname, port: +u.port, method, password: pw.join(':'), net: plugin[0] === 'v2ray-plugin' ? 'ws' : 'tcp', path: kv.path || '/', hostHdr: kv.host || '', tls: 'tls' in kv, sni: kv.host || '', name: decodeURIComponent(u.hash.slice(1)) };
    need(/^(aes-(128|256)-gcm|chacha20-ietf-poly1305|2022-.+)$/.test(method), `ss method ${method} unknown to v2rayNG`);
    need(pw.join(':').length > 0, 'ss password missing');
  } else if (/^(vless|trojan):\/\//.test(line)) {
    const u = new URL(line);
    const q = u.searchParams;
    const net = q.get('type') || 'tcp';
    const sec = q.get('security') || 'none';
    o = { proto: u.protocol.slice(0, -1), host: u.hostname.replace(/^\[|\]$/g, ''), port: +u.port, id: decodeURIComponent(u.username), net, path: net === 'grpc' ? q.get('serviceName') || '' : q.get('path') || '', hostHdr: q.get('host') || '', tls: sec === 'tls', sni: q.get('sni') || '', mode: q.get('mode') || '', flow: q.get('flow') || '', alpn: q.get('alpn') || '', reality: sec === 'reality' ? { pbk: q.get('pbk'), sid: q.get('sid') || '', sni: q.get('sni'), fp: q.get('fp') || 'chrome', spx: q.get('spx') || '' } : null, name: decodeURIComponent(u.hash.slice(1)) };
    if (o.proto === 'vless') { need(UUID.test(o.id), 'vless id must be a UUID'); need(q.get('encryption') === 'none', 'vless encryption=none missing'); }
    else need(o.id.length > 0, 'trojan password missing');
    need(['tcp', 'ws', 'httpupgrade', 'grpc', 'xhttp', 'splithttp'].includes(net), `transport ${net} unknown to v2rayNG`);
    need(['none', 'tls', 'reality'].includes(sec), `security ${sec} unknown`);
    if (net === 'grpc') need(!!o.path && ['gun', 'multi'].includes(o.mode || 'gun'), 'grpc needs serviceName (+ mode gun|multi)');
    if (net === 'xhttp') need(['auto', 'packet-up', 'stream-up', 'stream-one'].includes(o.mode || 'auto'), `xhttp mode ${o.mode} invalid`);
    if (o.reality) { need(/^[A-Za-z0-9_-]{43}$/.test(o.reality.pbk || ''), 'reality pbk must be a 32-byte base64url key'); need(/^[0-9a-f]{0,16}$/.test(o.reality.sid), 'reality sid must be hex'); need(!!o.reality.sni, 'reality sni missing'); }
    if (sec === 'tls' && o.port === 443) need(!!o.sni, 'tls on :443 without sni');
  } else if (line.startsWith('tg://') || line.startsWith('https://t.me/')) {
    const u = new URL(line.replace('tg://proxy', 'http://x/proxy'));
    o = { proto: 'mtproto', host: u.searchParams.get('server'), port: +u.searchParams.get('port'), secret: u.searchParams.get('secret') };
    need(/^(dd|ee)?[0-9a-f]{32}/i.test(o.secret || ''), 'mtproto secret malformed');
  } else return { errs: [`unknown scheme: ${line.slice(0, 12)}`] };
  need(!!o.host && o.host !== '0.0.0.0' && !o.host.startsWith('127.'), `bad host ${o.host}`);
  need(o.port > 0 && o.port < 65536, `bad port ${o.port}`);
  if (['ws', 'httpupgrade', 'xhttp'].includes(o.net)) need(o.path.startsWith('/'), `${o.net} path must start with /`);
  return { o, errs };
}

// ---------------------------------------------------------------- real traffic through a parsed link
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function traffic(o, xray) {
  const m = mapAddr(o.host, o.port);
  const addr = m ? m.ip : o.host, port = m ? m.port : o.port;
  const users = o.proto === 'vless' ? { vnext: [{ address: addr, port, users: [{ id: o.id, encryption: 'none', ...(o.flow ? { flow: o.flow } : {}) }] }] } : o.proto === 'vmess' ? { vnext: [{ address: addr, port, users: [{ id: o.id, security: 'auto' }] }] } : o.proto === 'trojan' ? { servers: [{ address: addr, port, password: o.id }] } : { servers: [{ address: addr, port, method: o.method, password: o.password }] };
  const h = o.hostHdr || undefined;
  const ss = o.net === 'ws' ? { network: 'ws', wsSettings: { path: o.path, host: h } } : o.net === 'httpupgrade' ? { network: 'httpupgrade', httpupgradeSettings: { path: o.path, host: h } } : o.net === 'grpc' ? { network: 'grpc', grpcSettings: { serviceName: o.path, multiMode: o.mode === 'multi' } } : o.net === 'xhttp' ? { network: 'xhttp', xhttpSettings: { path: o.path, host: h, mode: o.mode || 'auto' } } : { network: 'raw' };
  if (o.tls) Object.assign(ss, { security: 'tls', tlsSettings: { serverName: o.sni || o.hostHdr || o.host, fingerprint: 'chrome', ...(o.alpn ? { alpn: o.alpn.split(',') } : {}), ...(opt('ca') ? { certificates: [{ usage: 'verify', certificateFile: path.resolve(opt('ca')) }] } : {}) } });
  if (o.reality) Object.assign(ss, { security: 'reality', realitySettings: { serverName: o.reality.sni, fingerprint: o.reality.fp, password: o.reality.pbk, shortId: o.reality.sid, spiderX: o.reality.spx } });
  const socks = await freePort();
  const f = path.join(os.tmpdir(), `subcheck-${socks}.json`);
  fs.writeFileSync(f, JSON.stringify({ log: { loglevel: 'warning' }, inbounds: [{ listen: '127.0.0.1', port: socks, protocol: 'socks' }], outbounds: [{ protocol: o.proto, settings: users, streamSettings: ss }] }));
  const env = { ...process.env, ...(opt('ca') ? { SSL_CERT_FILE: path.resolve(opt('ca')) } : {}) };
  const p = spawn(xray, ['run', '-c', f], { stdio: 'ignore', env });
  await sleep(1300);
  let code = 'ERR';
  try { code = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '20', '--socks5-hostname', `127.0.0.1:${socks}`, opt('target') || 'http://www.gstatic.com/generate_204'], { encoding: 'utf8' }); } catch { /* ERR */ }
  p.kill('SIGKILL');
  if (process.env.SUBCHECK_KEEP) console.log('      config: ' + f); else fs.rmSync(f, { force: true });
  return code;
}

// ---------------------------------------------------------------- run
const r = await get(subUrl, 'v2rayNG/1.10.5');
rec('HTTP 200 without redirect (v2rayNG User-Agent)', r.status === 200, `HTTP ${r.status}${r.headers.location ? ' → ' + r.headers.location : ''}`);
rec('Content-Type text/plain; charset=utf-8', /^text\/plain;\s*charset=utf-8$/i.test(r.headers['content-type'] || ''), r.headers['content-type']);
rec('subscription-userinfo header', /^upload=\d+; download=\d+; total=\d+; expire=\d+$/.test(r.headers['subscription-userinfo'] || ''), r.headers['subscription-userinfo']);
rec('profile-update-interval header (hours)', /^\d+$/.test(r.headers['profile-update-interval'] || ''), r.headers['profile-update-interval']);
const title = r.headers['profile-title'] || '';
rec('profile-title header (base64:…)', /^base64:[A-Za-z0-9+/=]+$/.test(title), title ? Buffer.from(title.slice(7), 'base64').toString() : 'missing');
rec('content-disposition header', /filename=/.test(r.headers['content-disposition'] || ''), r.headers['content-disposition']);
if (r.headers['profile-web-page-url']) console.log(`      profile-web-page-url: ${r.headers['profile-web-page-url']}`);
const text = v2rayngDecode(r.body);
rec('body is Base64 that v2rayNG decodes into share links', !!text, text ? '' : r.body.slice(0, 80));
const lines = (text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const parsed = lines.map((l) => ({ l, ...parseLink(l) }));
const bad = parsed.filter((p) => p.errs.length);
for (const b of bad) console.log(`      ✗ ${b.l.slice(0, 70)}… ${b.errs.join('; ')}`);
rec(`every line parses with v2rayNG/Hiddify rules`, lines.length > 0 && bad.length === 0, `${lines.length - bad.length}/${lines.length} ok`);
const kinds = {};
for (const p of parsed) if (p.o) { const k = `${p.o.proto}/${p.o.net || 'tcp'}${p.o.tls ? '+tls' : p.o.reality ? '+reality' : ''}@${p.o.host}:${p.o.port}`; kinds[k] = (kinds[k] || 0) + 1; }
console.log('      configs: ' + Object.entries(kinds).map(([k, n]) => `${k}${n > 1 ? ' ×' + n : ''}`).join(', '));
const plain = await get(subUrl + (subUrl.includes('?') ? '&' : '?') + 'format=plain', 'curl/8');
const full = plain.body.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
rec('?format=plain (unknown client) returns the full link list', plain.status === 200 && full.length >= lines.length && lines.every((l) => full.includes(l)), `${full.length} links (v2rayNG: ${lines.length})`);
// per-app tailoring: every app gets a subset of the full list without what it cannot import
const isXh = (l) => /[?&]type=xhttp/.test(l) || (l.startsWith('vmess://') && /"net":"xhttp"/.test(Buffer.from(l.slice(8), 'base64').toString()));
const isMulti = (l) => /[?&]mode=multi/.test(l) || (l.startsWith('vmess://') && /"type":"multi"/.test(Buffer.from(l.slice(8), 'base64').toString()));
rec('v2rayNG list: no tg:// and no SS-plugin links', !lines.some((l) => l.startsWith('tg://') || l.startsWith('ss://')));
for (const ua of ['Streisand/1.6', 'v2rayN/7.10', 'Happ/1.0']) {
  const x = await get(subUrl, ua);
  rec(`${ua.split('/')[0]} gets the same Base64 list as v2rayNG`, x.status === 200 && v2rayngDecode(x.body) === text);
}
for (const ua of ['HiddifyNext/2.5.7 (android) like ClashMeta v2ray sing-box', 'Shadowrocket/2070 CFNetwork/1410 Darwin/22.6.0']) {
  const x = await get(subUrl, ua);
  const ls = (v2rayngDecode(x.body) || '').split(/\r?\n/).filter(Boolean);
  rec(`${ua.split('/')[0]} gets Base64 without XHTTP / gRPC-multi / tg://`, x.status === 200 && ls.length > 0 && ls.every((l) => full.includes(l) && !isXh(l) && !isMulti(l) && !l.startsWith('tg://')), `${ls.length} links`);
}
const clash = await get(subUrl, 'clash.meta/1.19 mihomo');
rec('Clash Meta User-Agent gets YAML with proxies', clash.status === 200 && /^proxies:/m.test(clash.body) && /text\/yaml/.test(clash.headers['content-type'] || ''), clash.headers['content-type']);
const sb = await get(subUrl, 'SFA/1.11 (sing-box 1.11)');
let sbj = null;
try { sbj = JSON.parse(sb.body); } catch { /* */ }
rec('sing-box User-Agent gets a JSON profile with outbounds', !!sbj?.outbounds?.length, sbj ? `${sbj.outbounds.length} outbounds` : sb.body.slice(0, 60));
if (opt('singbox') && sbj) {
  const f = path.join(os.tmpdir(), `subcheck-sb-${process.pid}.json`);
  fs.writeFileSync(f, sb.body);
  let ok = 'ok';
  try { execFileSync(opt('singbox'), ['check', '-c', f], { stdio: 'pipe' }); } catch (e) { ok = String(e.stderr || e.message).slice(0, 200); }
  rec('sing-box profile passes `sing-box check`', ok === 'ok', ok);
}
if (opt('xray')) {
  let pass = 0, total = 0;
  // every link of the full list (the v2rayNG list leaves SS-WS out), each one parsed with the v2rayNG/Hiddify rules
  for (const p of full.map((l) => ({ l, ...parseLink(l) }))) {
    if (!p.o || p.o.proto === 'mtproto') continue;
    total++;
    const code = await traffic(p.o, opt('xray'));
    if (code === '204' || code === '200') pass++; else console.log(`      ✗ no traffic via ${p.o.name || p.l.slice(0, 50)} (HTTP ${code})`);
  }
  rec('real traffic through every Xray link of the full list', total > 0 && pass === total, `${pass}/${total}`);
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} subscription checks passed`);
if (opt('report')) fs.writeFileSync(opt('report'), JSON.stringify({ url: subUrl.replace(/\/sub\/[^/?]+/, '/sub/<token>'), at: new Date().toISOString(), results, configs: kinds }, null, 2));
process.exit(failed.length ? 1 : 0);
