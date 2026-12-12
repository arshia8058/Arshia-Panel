import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';

// End-to-end through the real subscription routes with a real (temporary) Sudoku core.
// Two official outputs only: sudoku:// (native) and the mihomo YAML profile.
describe('Sudoku subscription outputs', () => {
  let app: any;
  let ctx: any;
  const port = 38865;

  const createUser = (username: string, over: Record<string, unknown> = {}) =>
    ctx.core.users.create({
      username,
      allowedProtocols: ['sudoku'],
      quotaBytes: 2 * 1024 ** 3,
      durationDays: 30,
      startOnFirstUse: false,
      resetPeriod: 'none',
      deviceLimit: 0,
      connLimitEnabled: false,
      note: '',
      allowedSchemes: [],
      allowedSecurities: [],
      allowedTransports: [],
      ...over
    });

  const sub = (token: string, query: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/sub/${token}?${query}`, headers });

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    const binDir = path.join(r.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (!fs.existsSync(path.join(binDir, 'sudoku'))) {
      fs.copyFileSync(PROJECT_BIN, path.join(binDir, 'sudoku'));
      fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    }
    const s = ctx.core.sudoku;
    s.setPort(port);
    s.setControllerPort(port + 1);
    await s.ensureKeys();
    await s.start();
  }, 90000);

  afterAll(async () => {
    try { await ctx.core.sudoku.stop(); } catch { /* ignore */ }
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('serves the native link of the real user only', async () => {
    const u = createUser('native-user');
    const token = ctx.core.users.subToken(u.id);
    const res = await sub(token, 'format=plain');
    expect(res.statusCode).toBe(200);
    expect(res.body.trim()).toMatch(/^sudoku:\/\/\S+$/);
    const stored = ctx.core.sudoku.findUserByAlias('native-user');
    expect(stored).toBeTruthy();
    // the short link is base64(JSON) with the real host, port and the user's own split key
    const payload = JSON.parse(Buffer.from(res.body.trim().slice('sudoku://'.length), 'base64').toString('utf8'));
    expect(payload.k).toBe(stored.key);
    expect(payload.h).toBe('127.0.0.1');
    expect(payload.p).toBe(port);
  }, 60000);

  it('gives two users different native links', async () => {
    const a = createUser('two-a');
    const b = createUser('two-b');
    const la = (await sub(ctx.core.users.subToken(a.id), 'format=plain')).body.trim();
    const lb = (await sub(ctx.core.users.subToken(b.id), 'format=plain')).body.trim();
    expect(la).not.toBe(lb);
    expect(ctx.core.sudoku.findUserByAlias('two-a')!.key).not.toBe(ctx.core.sudoku.findUserByAlias('two-b')!.key);
  }, 60000);

  it('serves a valid mihomo YAML with the user key, server and limits', async () => {
    const u = createUser('yaml-user');
    const token = ctx.core.users.subToken(u.id);
    const res = await sub(token, 'format=yaml');
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/yaml');
    const doc = parse(res.body) as any;
    const p = doc.proxies[0];
    const stored = ctx.core.sudoku.findUserByAlias('yaml-user')!;
    expect(p.type).toBe('sudoku');
    expect(p.key).toBe(stored.key);
    expect(p.server).toBe('127.0.0.1');
    expect(p.port).toBe(port);
    expect(p['aead-method']).toBe('chacha20-poly1305');
    expect(p['padding-min']).toBe(5);
    expect(p['padding-max']).toBe(15);
    expect(p['table-type']).toBe('prefer_entropy');
    expect(p.httpmask.mode).toBe('auto');
    expect(doc.proxies).toHaveLength(1);
  }, 60000);

  it('refuses Clash, sing-box and Xray JSON with a clear error instead of broken content', async () => {
    const u = createUser('only-sudoku');
    const token = ctx.core.users.subToken(u.id);
    for (const [format, hint] of [['clash', 'format=yaml'], ['singbox', 'format=yaml'], ['xray', 'format=yaml'], ['fragment', 'format=yaml']] as const) {
      const res = await sub(token, `format=${format}`);
      expect(res.statusCode).toBe(409);
      expect(res.body).toContain('Sudoku');
      expect(res.body).toContain(hint);
      expect(res.body).not.toContain('trojan');
    }
  }, 60000);

  it('serves a mihomo YAML profile to a Clash client that has only Sudoku', async () => {
    const u = createUser('clash-sudoku');
    const token = ctx.core.users.subToken(u.id);
    const res = await sub(token, '', { 'user-agent': 'ClashMetaForAndroid/2.10.1.Meta' });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/yaml');
    expect((parse(res.body) as any).proxies[0].type).toBe('sudoku');
  }, 60000);

  it('does not hand an app that cannot import Sudoku a 200 with an empty body', async () => {
    const u = createUser('v2ray-client');
    const token = ctx.core.users.subToken(u.id);
    const res = await sub(token, 'format=base64', { 'user-agent': 'v2rayNG/1.10.5' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatch(/imported by the detected app/i);
  }, 60000);

  it('serves no config for a blocked or expired user', async () => {
    const blocked = createUser('blocked-sudoku');
    ctx.core.users.setStatus(blocked.id, 'suspended');
    const rb = await sub(ctx.core.users.subToken(blocked.id), 'format=plain');
    expect(rb.body).not.toContain('sudoku://');

    const expired = createUser('expired-sudoku-out', { expireAt: Date.now() - 1000 });
    const re = await sub(ctx.core.users.subToken(expired.id), 'format=plain');
    expect(re.body).not.toContain('sudoku://');
    const ry = await sub(ctx.core.users.subToken(expired.id), 'format=yaml');
    expect(ry.statusCode).not.toBe(200);
  }, 60000);

  it('lists both official outputs in the admin config list and serves the YAML download', async () => {
    const u = createUser('admin-yaml');
    const cookie = await login(app);
    const call = api(app, cookie);
    const list = await call('GET', `/api/admin/users/${u.id}/configs`);
    expect(list.status).toBe(200);
    const item = list.json.items.find((i: any) => i.protocol === 'sudoku');
    expect(item.variant).toBe('Native');
    expect(item.link).toMatch(/^sudoku:\/\//);
    expect((parse(item.extra.yaml) as any).proxies[0].type).toBe('sudoku');
    const dl = await app.inject({ method: 'GET', url: `/api/admin/users/${u.id}/sudoku-yaml`, headers: { cookie } });
    expect(dl.statusCode).toBe(200);
    expect(String(dl.headers['content-type'])).toContain('text/yaml');
    expect((parse(dl.body) as any).proxies[0].key).toBe(ctx.core.sudoku.findUserByAlias('admin-yaml')!.key);
  }, 60000);

  it('serves a per-user YAML from the Sudoku page endpoint', async () => {
    const u = createUser('page-yaml');
    await sub(ctx.core.users.subToken(u.id), 'format=plain');
    const cookie = await login(app);
    const call = api(app, cookie);
    const r = await call('POST', `/api/admin/sudoku/users/${ctx.core.sudoku.findUserByAlias('page-yaml')!.id}/export-yaml`, { publicHost: '203.0.113.7' });
    expect(r.status).toBe(200);
    const p = (parse(r.json.yaml) as any).proxies[0];
    expect(p.type).toBe('sudoku');
    expect(p.server).toBe('203.0.113.7');
    expect(p.port).toBe(port);
  }, 60000);

  it('reports a missing Sudoku config instead of inventing one', async () => {
    const u = createUser('no-sudoku', { allowedProtocols: ['vless'] });
    const cookie = await login(app);
    const call = api(app, cookie);
    const dl = await call('GET', `/api/admin/users/${u.id}/sudoku-yaml`);
    expect(dl.status).toBe(404);
    expect(dl.body).toMatch(/no Sudoku config/i);
  }, 60000);
});
