import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';
import { totp } from '../../src/security/totp.js';
import { migrate } from '../../src/db/database.js';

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
    expect(r.json).toEqual({ added: 1, replaced: 0, skipped: exp.json.users.length });
  });
  it('dashboard and analytics return measured data only', async () => {
    const d = await call('GET', '/api/admin/dashboard');
    expect(d.json.users.total).toBeGreaterThan(0);
    expect(d.json.online.count).toBe(0);
    expect(d.json.protocols.find((p: any) => p.name === 'vless').label).toBe('service_offline'); // xray not started in this test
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
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    expect((db.prepare("SELECT COUNT(*) c FROM servers WHERE kind = 'tunnel'").get() as any).c).toBe(0);
    const row = db.prepare('SELECT server_id FROM configurations WHERE id = ?').get(Number(cfg.lastInsertRowid)) as any;
    expect(row.server_id).toBeNull();
  });
});
