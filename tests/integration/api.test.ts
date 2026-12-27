import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';
import { totp } from '../../src/security/totp.js';
import { migrate, schemaVersion } from '../../src/db/database.js';

let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => t.close());

describe('authentication & security', () => {
  it('rejects unauthenticated admin calls and bad CSRF', async () => {
    expect((await t.app.inject({ url: '/api/admin/users' })).statusCode).toBe(401);
    const cookie = await login(t.app);
    const r = await t.app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie }, payload: { username: 'x1' } });
    expect(r.statusCode).toBe(403);
    const r2 = await t.app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie, 'x-arshia-csrf': '1', origin: 'https://evil.example' }, payload: { username: 'x1' } });
    expect(r2.statusCode).toBe(403);
  });
  it('accepts login through an HTTPS edge that rewrites Host (Altare/Cloudflare style)', async () => {
    const h = { 'x-arshia-csrf': '1', 'content-type': 'application/json', origin: 'https://panel.example.com', host: '10.0.0.5:3000' };
    // cross-site with a rewritten Host -> still rejected
    const bad = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...h, 'sec-fetch-site': 'cross-site' }, payload: { username: ADMIN.username, password: ADMIN.password } });
    expect(bad.statusCode).toBe(403);
    // browser says same-origin -> accepted
    const ok = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...h, 'sec-fetch-site': 'same-origin' }, payload: { username: ADMIN.username, password: ADMIN.password } });
    expect(ok.statusCode).toBe(200);
    // X-Forwarded-Host matching the Origin -> accepted (older browsers without Sec-Fetch-Site)
    const xf = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...h, 'x-forwarded-host': 'panel.example.com' }, payload: { username: ADMIN.username, password: ADMIN.password } });
    expect(xf.statusCode).toBe(200);
    // configured HTTPS name -> accepted
    process.env.PUBLIC_DOMAIN = 'panel.example.com';
    try {
      const cfg = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: h, payload: { username: ADMIN.username, password: ADMIN.password } });
      expect(cfg.statusCode).toBe(200);
    } finally {
      delete process.env.PUBLIC_DOMAIN;
    }
  });
  it('wrong password is rejected, repeated failures lock the login', async () => {
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-arshia-csrf': '1' }, payload: { username: 'locktest', password: 'nope' } })).statusCode;
    expect(last).toBe(429);
    t.ctx.loginGuard.success('ip:127.0.0.1'); // unlock for the following tests
  });
  it('sends security headers and never exposes secrets in settings', async () => {
    const r = await t.app.inject({ url: '/healthz' });
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    const s = await call('GET', '/api/admin/settings');
    expect(s.body).not.toMatch(/secret|password_hash|bot_token/i);
  });
  it('validates input strictly', async () => {
    expect((await call('POST', '/api/admin/users', { username: 'bad name!' })).status).toBe(400);
    expect((await call('POST', '/api/admin/users', { username: 'ok', quotaGb: -1 })).status).toBe(400);
    expect((await call('POST', '/api/admin/users', { username: "x'; DROP TABLE users;--" })).status).toBe(400);
  });
});

describe('RBAC & admins', () => {
  it('viewer can read but not write; owner manages admins', async () => {
    expect((await call('POST', '/api/admin/admins', { username: 'viewer1', password: 'Viewer-Pass-1', role: 'viewer' })).status).toBe(200);
    const v = api(t.app, await login(t.app, 'viewer1', 'Viewer-Pass-1'));
    expect((await v('GET', '/api/admin/users')).status).toBe(200);
    expect((await v('POST', '/api/admin/users', { username: 'nope1' })).status).toBe(403);
    expect((await v('GET', '/api/admin/admins')).status).toBe(403);
    expect((await v('PUT', '/api/admin/settings/general', { instanceName: 'x' })).status).toBe(403);
  });
  it('cannot delete or demote the last owner', async () => {
    const list = (await call('GET', '/api/admin/admins')).json.items;
    const owner = list.find((a: any) => a.username === ADMIN.username);
    expect((await call('PUT', `/api/admin/admins/${owner.id}`, { role: 'viewer' })).status).toBe(400);
  });
});

describe('two-factor authentication', () => {
  it('setup → enable → login requires the code', async () => {
    await call('POST', '/api/admin/admins', { username: 'tfa1', password: 'Tfa-Pass-123', role: 'admin' });
    const a = api(t.app, await login(t.app, 'tfa1', 'Tfa-Pass-123'));
    const s = await a('POST', '/api/auth/2fa/setup');
    expect(s.json.uri).toContain('otpauth://totp/');
    expect((await a('POST', '/api/auth/2fa/enable', { code: totp(s.json.secret) })).status).toBe(200);
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-arshia-csrf': '1' }, payload: { username: 'tfa1', password: 'Tfa-Pass-123' } });
    expect(JSON.parse(r.body).code).toBe('totp_required');
    expect(await login(t.app, 'tfa1', 'Tfa-Pass-123', totp(s.json.secret))).toMatch(/ar_session=/);
  });
});

describe('users, configs and subscriptions', () => {
  let id = 0;
  let subPath = '';
  it('creates a user with quota/expiry and lists it', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'sara', quotaGb: 10, days: 30, allowedProtocols: ['vless', 'trojan', 'mtproto'] });
    expect(r.status).toBe(200);
    id = r.json.id;
    expect(r.json.quotaBytes).toBe(10 * 1024 ** 3);
    expect(r.json.expireAt).toBeGreaterThan(Date.now() + 29 * 86400000);
    expect((await call('POST', '/api/admin/users', { username: 'SARA' })).status).toBe(409);
    const l = await call('GET', '/api/admin/users?search=sar');
    expect(l.json.total).toBe(1);
  });
  it('generates configs for allowed protocols only (including the MTProto link)', async () => {
    const c = await call('GET', `/api/admin/users/${id}/configs`);
    const protos = new Set(c.json.items.map((x: any) => x.protocol));
    expect([...protos].sort()).toEqual(['mtproto', 'trojan', 'vless']);
    const tg = c.json.items.find((x: any) => x.protocol === 'mtproto');
    expect(tg.link).toMatch(/^tg:\/\/proxy\?server=203\.0\.113\.10&port=3999&secret=dd[0-9a-f]{32}$/);
  });
  it('subscription: smart detection, formats, filters and userinfo header', async () => {
    const d = await call('GET', `/api/admin/users/${id}`);
    subPath = new URL(d.json.subscription.urls[0].url).pathname;
    const b = await t.app.inject({ url: subPath, headers: { 'user-agent': 'v2rayNG/1.9' } });
    expect(b.statusCode).toBe(200);
    expect(b.headers['subscription-userinfo']).toMatch(/upload=0; download=0; total=10737418240; expire=\d+/);
    const links = Buffer.from(b.body, 'base64').toString().split('\n');
    expect(links.some((l) => l.startsWith('vless://'))).toBe(true);
    // per-app tailoring: v2rayNG gets no tg:// (Telegram-only), an unknown client gets the full list
    expect(b.headers['x-subscription-client']).toBe('v2rayng');
    expect(links.some((l) => l.startsWith('tg://'))).toBe(false);
    const full = Buffer.from((await t.app.inject({ url: subPath, headers: { 'user-agent': 'curl/8' } })).body, 'base64').toString().split('\n');
    expect(full.some((l) => l.startsWith('tg://'))).toBe(true);
    expect(links.every((l) => full.includes(l))).toBe(true);
    const hid = Buffer.from((await t.app.inject({ url: subPath, headers: { 'user-agent': 'HiddifyNext/2.5.7 (android) like ClashMeta v2ray sing-box' } })).body, 'base64').toString().split('\n');
    expect(hid.some((l) => /type=xhttp|mode=multi|^tg:/.test(l))).toBe(false);
    expect((await call('GET', '/api/admin/settings')).json.network.xhttpOnEdge).toBe(true);
    const clash = await t.app.inject({ url: subPath, headers: { 'user-agent': 'FlClash/0.8' } });
    expect(clash.body).toContain('proxy-groups:');
    const sb = await t.app.inject({ url: `${subPath}?format=singbox` });
    expect(JSON.parse(sb.body).outbounds.length).toBeGreaterThan(2);
    const only = await t.app.inject({ url: `${subPath}?format=plain&proto=trojan` });
    expect(only.body.trim().split('\n').every((l) => l.startsWith('trojan://'))).toBe(true);
    const lim = await t.app.inject({ url: `${subPath}?format=plain&limit=1` });
    expect(lim.body.trim().split('\n')).toHaveLength(1);
    const html = await t.app.inject({ url: subPath, headers: { 'user-agent': 'Mozilla/5.0 Chrome/120', accept: 'text/html' } });
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain('sara');
    expect(html.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await t.app.inject({ url: '/sub/doesnotexistdoesnotexist' })).statusCode).toBe(404);
  });
  it('suspended/expired users get an empty subscription; regenerate revokes the old link', async () => {
    await call('POST', `/api/admin/users/${id}/suspend`);
    const b = await t.app.inject({ url: `${subPath}?format=plain`, headers: { 'user-agent': 'x' } });
    expect(b.body.trim()).toBe('');
    await call('POST', `/api/admin/users/${id}/reactivate`);
    const r = await call('POST', `/api/admin/users/${id}/regenerate-token`);
    expect((await t.app.inject({ url: subPath })).statusCode).toBe(404);
    expect((await t.app.inject({ url: new URL(r.json.urls[0].url).pathname, headers: { 'user-agent': 'v2rayNG' } })).statusCode).toBe(200);
  });
  it('traffic accounting, quota limit, first-use activation and periodic reset', async () => {
    const users = t.ctx.core.users;
    const u2 = (await call('POST', '/api/admin/users', { username: 'fu', quotaGb: 0.001, days: 10, startOnFirstUse: true })).json;
    expect(u2.effectiveStatus).toBe('on_hold');
    expect(u2.expireAt).toBeNull();
    users.addTraffic([{ userId: u2.id, protocol: 'vless', up: 1000, down: 2000 }]);
    let g = users.get(u2.id)!;
    expect(g.effectiveStatus).toBe('active');
    expect(g.expireAt).toBeGreaterThan(Date.now() + 9 * 86400000);
    expect(g.used).toBe(3000);
    const changed = users.addTraffic([{ userId: u2.id, protocol: 'vless', up: 0, down: 2_000_000 }]);
    expect(changed).toBe(true);
    expect(users.get(u2.id)!.effectiveStatus).toBe('limited');
    const tr = await call('GET', `/api/admin/users/${u2.id}/traffic`);
    expect(tr.json.days[0].down).toBe(2_002_000);
    await call('PUT', `/api/admin/users/${u2.id}`, { resetPeriod: 'daily' });
    t.ctx.db.prepare('UPDATE users SET last_reset_at = ? WHERE id = ?').run(Date.now() - 3 * 86400000, u2.id);
    expect(users.applyPeriodicResets()).toContain('fu');
    g = users.get(u2.id)!;
    expect(g.used).toBe(0);
    expect(g.lifetimeUsed).toBe(2_003_000);
    expect(g.effectiveStatus).toBe('active');
  });
  it('bulk operations require confirm and are audited', async () => {
    const ids = (await call('GET', '/api/admin/users')).json.items.map((u: any) => u.id);
    expect((await call('POST', '/api/admin/users/bulk', { ids, action: 'suspend' })).status).toBe(400);
    expect((await call('POST', '/api/admin/users/bulk', { ids, action: 'renew', days: 5, confirm: true })).json.affected).toBe(ids.length);
    const a = await call('GET', '/api/admin/activity?action=users.bulk');
    expect(a.json.items[0].action).toBe('users.bulk_renew');
  });
  it('custom configuration adds a config with overrides to the subscription', async () => {
    const ib = (await call('GET', '/api/admin/protocols')).json.inbounds.find((i: any) => i.tag === 'vless-ws');
    const r = await call('POST', '/api/admin/configurations', { userId: id, name: 'CDN vless', inboundId: ib.id, overrides: { address: 'cdn.example.com', port: 443, tls: true, sni: 'cdn.example.com', host: 'cdn.example.com' } });
    expect(r.status).toBe(200);
    const c = await call('GET', `/api/admin/users/${id}/configs`);
    const custom = c.json.items.find((x: any) => x.remark === 'CDN vless');
    expect(custom.link).toContain('@cdn.example.com:443');
    expect(custom.link).toContain('security=tls');
  });
  it('users backup: export, preview and merge without overwriting', async () => {
    const exp = await call('GET', '/api/admin/backup/users');
    expect(exp.json.users.length).toBeGreaterThan(0);
    const prev = await call('POST', '/api/admin/backup/users/preview', exp.json);
    expect(prev.json.duplicates.length).toBe(exp.json.users.length);
    const file = { ...exp.json, users: [...exp.json.users, { ...exp.json.users[0], username: 'restored1', subToken: 'x'.repeat(32) }] };
    const r = await call('POST', '/api/admin/backup/users/import', { backup: file, mode: 'merge', confirm: true });
    expect(r.json).toEqual({ added: 1, replaced: 0, skipped: exp.json.users.length, archived: 0 });
  });
  it('dashboard and analytics return measured data only', async () => {
    // the helper marks Xray running; flip it down to check the honest offline label
    (t.ctx.core.xray as any).state = 'error';
    const d = await call('GET', '/api/admin/dashboard');
    (t.ctx.core.xray as any).state = 'running';
    expect(d.json.users.total).toBeGreaterThan(0);
    expect(d.json.online.count).toBe(0);
    expect(d.json.protocols.find((p: any) => p.name === 'vless').label).toBe('service_offline');
    const a = await call('GET', '/api/admin/analytics?days=7');
    expect(a.json.byProtocol.find((p: any) => p.protocol === 'vless').bytes).toBeGreaterThan(0);
  });
});

describe('persistence & restart recovery', () => {
  it('data survives a restart (users, tokens, settings) and snapshots restore on next start', async () => {
    await call('PUT', '/api/admin/settings/general', { instanceName: 'Persist Test' });
    const u = (await call('POST', '/api/admin/users', { username: 'persist1', quotaGb: 1 })).json;
    const sub = new URL((await call('GET', `/api/admin/users/${u.id}`)).json.subscription.urls[0].url).pathname;
    const snap = (await call('POST', '/api/admin/backup/snapshots', {})).json;
    await call('DELETE', `/api/admin/users/${u.id}`);
    expect((await call('POST', `/api/admin/backup/snapshots/${snap.id}/restore`, { confirm: true })).status).toBe(200);
    const dir = t.dataDir;
    await t.close();
    t = await makeApp(dir);
    call = api(t.app, await login(t.app));
    expect(t.ctx.restoredFrom).toBe(snap.file);
    expect((await call('GET', '/api/admin/settings')).json.general.instanceName).toBe('Persist Test');
    expect((await call('GET', '/api/admin/users?search=persist1')).json.total).toBe(1);
    expect((await t.app.inject({ url: sub, headers: { 'user-agent': 'v2rayNG' } })).statusCode).toBe(200);
  });
});

describe('direct IP:port only (no Cloudflare tunnel)', () => {
  it('servers list has only Direct/custom servers and no tunnel endpoint; settings have no tunnel keys', async () => {
    const s = await call('GET', '/api/admin/servers');
    expect(s.json.items.some((x: any) => x.kind === 'tunnel')).toBe(false);
    expect(s.json.tunnel).toBeUndefined();
    const direct = s.json.items.find((x: any) => x.kind === 'auto');
    expect(direct.endpoint).toMatchObject({ address: '203.0.113.10', port: 3999, tls: false });
    expect(s.json.publicUrl).toBe('http://203.0.113.10:3999/');
    expect((await call('POST', '/api/admin/tunnel', { enabled: true })).status).toBe(404);
    const n = (await call('GET', '/api/admin/settings')).json.network;
    expect('tunnelEnabled' in n || 'tunnelProtocol' in n).toBe(false);
    const d = (await call('GET', '/api/admin/dashboard')).json;
    expect(d.services.tunnel).toBeUndefined();
    expect(d.services.publicAddress.url).toBe('http://203.0.113.10:3999/');
  });
  it('subscription links and configs use public IP:port and never 0.0.0.0 / 127.0.0.1', async () => {
    const u = (await call('POST', '/api/admin/users', { username: 'direct1', allowedProtocols: ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'] })).json;
    const d = (await call('GET', `/api/admin/users/${u.id}`)).json;
    expect(d.subscription.urls).toHaveLength(1);
    expect(d.subscription.urls[0].url).toMatch(/^http:\/\/203\.0\.113\.10:3999\/sub\//);
    const c = (await call('GET', `/api/admin/users/${u.id}/configs`)).json.items;
    expect(c.length).toBeGreaterThanOrEqual(5);
    for (const x of c) {
      const text = x.link.startsWith('vmess://') ? Buffer.from(x.link.slice(8), 'base64').toString() : decodeURIComponent(x.link);
      expect(text).not.toMatch(/0\.0\.0\.0|127\.0\.0\.1|trycloudflare/);
      expect(text).toMatch(/203\.0\.113\.10/);
      expect(text).toMatch(/3999/);
    }
  });
  it('with only the 127.0.0.1 fallback, no links are generated (nothing leaks)', async () => {
    const prev = t.ctx.publicUrl.value!;
    t.ctx.publicUrl.set({ origin: 'http://127.0.0.1:3999', panelUrl: 'http://127.0.0.1:3999/', apiBaseUrl: '', source: 'fallback' } as any);
    try {
      const u = (await call('GET', '/api/admin/users?search=direct1')).json.items[0];
      expect((await call('GET', `/api/admin/users/${u.id}/configs`)).json.items).toHaveLength(0);
      expect((await call('GET', `/api/admin/users/${u.id}`)).json.subscription.urls).toHaveLength(0);
    } finally {
      t.ctx.publicUrl.set(prev);
    }
  });
  it('migration 2 removes old tunnel servers and re-points their configurations to Direct', async () => {
    const db = t.ctx.db;
    const u = (await call('GET', '/api/admin/users?search=direct1')).json.items[0];
    const ibId = (db.prepare('SELECT id FROM inbounds ORDER BY id LIMIT 1').get() as any).id;
    const now = Date.now();
    const srv = db.prepare("INSERT INTO servers(name, kind, address, port, tls, enabled, created_at, note) VALUES ('Cloudflare Tunnel', 'tunnel', '', 443, 1, 1, ?, '')").run(now);
    const sid = Number(srv.lastInsertRowid);
    const cfg = db.prepare("INSERT INTO configurations(user_id, name, inbound_id, server_id, overrides, enabled, created_at, updated_at) VALUES (?, 'via-tunnel', ?, ?, '{}', 1, ?, ?)").run(u.id, ibId, sid, now, now);
    db.pragma('user_version = 1');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion());
    expect((db.prepare("SELECT COUNT(*) c FROM servers WHERE kind = 'tunnel'").get() as any).c).toBe(0);
    const row = db.prepare('SELECT server_id FROM configurations WHERE id = ?').get(Number(cfg.lastInsertRowid)) as any;
    expect(row.server_id).toBeNull();
  });
});

describe('v1.1.0: inbound seeding, upgrade from v1.0.x, per-config exports, specs', () => {
  it('fresh install seeds 13 inbounds (7 classic + gRPC×3 + XHTTP + REALITY-Vision + REALITY-XHTTP); upgrade from a 7-inbound v1.0.x DB adds only the 6 new ones, keeping paths', async () => {
    const t2 = await makeApp();
    const rows = () => t2.ctx.db.prepare('SELECT tag, path, settings FROM inbounds ORDER BY id').all() as any[];
    expect(rows().map((r) => r.tag)).toEqual(['vless-ws', 'vless-httpupgrade', 'vmess-ws', 'vmess-httpupgrade', 'trojan-ws', 'trojan-httpupgrade', 'shadowsocks-ws', 'vless-grpc', 'vmess-grpc', 'trojan-grpc', 'vless-xhttp', 'vless-reality', 'vless-xhttp-reality']);
    // the stored REALITY settings never contain the private key (it is encrypted in panel state)
    expect(rows().some((r) => /privateKey/.test(r.settings))).toBe(false);
    // simulate a v1.0.1 database: only the 7 classic inbounds and no seed marker
    const dir = t2.dataDir;
    t2.ctx.db.prepare("DELETE FROM inbounds WHERE tag NOT IN ('vless-ws','vless-httpupgrade','vmess-ws','vmess-httpupgrade','trojan-ws','trojan-httpupgrade','shadowsocks-ws')").run();
    t2.ctx.settings.setState('inboundSeed', '');
    const classic = rows();
    await t2.close();
    const t3 = await makeApp(dir);
    const after = t3.ctx.db.prepare('SELECT tag, path FROM inbounds ORDER BY id').all() as any[];
    expect(after.slice(0, 7)).toEqual(classic.map((r) => ({ tag: r.tag, path: r.path })));
    expect(after).toHaveLength(13);
    const prefix = classic[0].path.split('/')[1];
    expect(after.find((r) => r.tag === 'vless-grpc').path).toBe(`/${prefix}.vless-grpc`);
    expect(after.find((r) => r.tag === 'vless-xhttp').path).toBe(`/${prefix}/vless-xh`);
    // a deleted inbound is not re-added on the next start
    t3.ctx.db.prepare("DELETE FROM inbounds WHERE tag = 'trojan-grpc'").run();
    await t3.close();
    const t4 = await makeApp(dir);
    expect((t4.ctx.db.prepare('SELECT COUNT(*) c FROM inbounds').get() as any).c).toBe(12);
    await t4.close();
  });

  it('rejects inbound combinations the single port cannot serve', async () => {
    expect((await call('POST', '/api/admin/inbounds', { protocol: 'vmess', transport: 'raw', path: '/abc/raw', security: 'reality' })).status).toBe(400);
    expect((await call('POST', '/api/admin/inbounds', { protocol: 'vless', transport: 'raw', path: '/abc/raw2' })).status).toBe(400);
    expect((await call('POST', '/api/admin/inbounds', { protocol: 'shadowsocks', transport: 'grpc', path: '/abc.ss' })).status).toBe(400);
    expect((await call('POST', '/api/admin/inbounds', { protocol: 'vless', transport: 'grpc', path: '/a/b' })).status).toBe(400);
  });

  it('dashboard: real server specs and a config count equal to what users actually get', async () => {
    const d = await call('GET', '/api/admin/dashboard');
    expect(d.json.specs.cores).toBeGreaterThan(0);
    expect(d.json.specs.memTotal).toBeGreaterThan(0);
    expect(d.json.specs.node).toBe(process.version);
    expect(typeof d.json.specs.os).toBe('string');
    const users = (await call('GET', '/api/admin/users?pageSize=200')).json.items;
    let n = 0;
    for (const u of users) if (u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold') n += (await call('GET', `/api/admin/users/${u.id}/configs`)).json.items.length;
    expect(d.json.configs).toBe(n);
  });

  it('per-config exports: ?i=N returns exactly one Xray config / sing-box profile; out of range is 404; page shows Xray/sing-box buttons', async () => {
    const u = (await call('POST', '/api/admin/users', { username: 'exp1', quotaGb: 1, days: 3 })).json;
    const sub = new URL((await call('GET', `/api/admin/users/${u.id}`)).json.subscription.urls[0].url).pathname;
    const x = await t.app.inject({ url: `${sub}?format=xray&i=0` });
    expect(Array.isArray(JSON.parse(x.body))).toBe(false);
    expect(JSON.parse(x.body).outbounds[0].tag).toBe('proxy');
    const sb = JSON.parse((await t.app.inject({ url: `${sub}?format=singbox&i=0` })).body);
    expect(sb.outbounds.filter((o: any) => ['vless', 'vmess', 'trojan'].includes(o.type))).toHaveLength(1);
    expect((await t.app.inject({ url: `${sub}?format=xray&i=999` })).statusCode).toBe(404);
    const html = (await t.app.inject({ url: sub, headers: { 'user-agent': 'Mozilla/5.0 Chrome', accept: 'text/html' } })).body;
    expect(html).toContain('?format=xray&amp;i=0');
    expect(html).toContain('↗ sing-box');
    const en = (await t.app.inject({ url: `${sub}?lang=en`, headers: { 'user-agent': 'Mozilla/5.0 Chrome', accept: 'text/html' } })).body;
    expect(en).toContain('dir="ltr"');
    expect(en).toContain('Copy all configs');
  });

  it('API JSON is brotli/gzip-compressed when the client accepts it', async () => {
    const cookie = await login(t.app);
    const r = await t.app.inject({ url: '/api/admin/dashboard', headers: { cookie, 'accept-encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBe('br');
    const plain = await t.app.inject({ url: '/api/admin/dashboard', headers: { cookie } });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(plain.body).version).toBeTruthy();
  });
});

describe('benchmark, Smart Connection and monitoring', () => {
  it('reports no results until a real benchmark ran and refuses to start without a running Xray', async () => {
    const b = await call('GET', '/api/admin/benchmark');
    expect(b.status).toBe(200);
    expect(b.json.latest).toEqual([]);
    expect(b.json.best).toBeNull();
    expect(b.json.smartOrder).toBe(false);
    const r = await call('POST', '/api/admin/benchmark/run', { serverId: 0 });
    expect(r.status).toBe(409);
    expect((await call('POST', '/api/admin/benchmark/run', { serverId: 0, downMB: 500 })).status).toBe(400);
  });
  it('orders a subscription by measured score only when smartOrder is on', async () => {
    const u = await call('POST', '/api/admin/users', { username: 'smarty', allowedProtocols: ['vless', 'trojan'] });
    const before = (await call('GET', `/api/admin/users/${u.json.id}/configs`)).json.items;
    const pick = before.find((x: any) => x.protocol === 'trojan' && x.variant === 'HU');
    expect(pick).toBeTruthy();
    expect(before[0]).not.toEqual(pick);
    // a stored measurement (rows as the benchmark writes them) for that config on the loopback server
    t.ctx.db.prepare("INSERT INTO benchmarks(ts, server_id, server_name, inbound_tag, protocol, variant, target, ok, ping_ms, loss_pct, probes, bytes, score) VALUES (?, 0, 'loopback', ?, 'trojan', 'HU', 'http://t', 1, 5, 0, 10, 0, 90)").run(Date.now(), pick.inboundTag);
    expect((await call('GET', `/api/admin/users/${u.json.id}/configs`)).json.items[0]).toEqual(before[0]);
    await call('PUT', '/api/admin/settings/network', { smartOrder: true });
    const after = (await call('GET', `/api/admin/users/${u.json.id}/configs`)).json.items;
    expect(after.length).toBe(before.length);
    expect(after[0].inboundTag).toBe(pick.inboundTag);
    expect(after[0].variant).toBe('HU');
    await call('PUT', '/api/admin/settings/network', { smartOrder: false });
    const b = await call('GET', '/api/admin/benchmark');
    expect(b.json.best.variant).toBe('HU');
  });
  it('monitoring returns live values and last real checks', async () => {
    const m = await call('GET', '/api/admin/monitor');
    expect(m.status).toBe(200);
    expect(m.json.memory.rss).toBeGreaterThan(0);
    expect(Array.isArray(m.json.inbounds)).toBe(true);
    expect(m.json.errors).toHaveProperty('lastHour');
    expect(m.json.benchmark.results).toBe(1);
  });
});
