import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { safeJson, jsonArray, jsonObject } from '../../src/utils/json.js';

/**
 * Resilience: one corrupt database value must never take down config generation, the user list or
 * the panel boot. These tests write the corruption the way a crash / manual edit would.
 */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => t.close());

describe('safe JSON helpers', () => {
  it('never throw and keep the fallback for corrupt / non-object values', () => {
    expect(safeJson('{"a":1}', {})).toEqual({ a: 1 });
    expect(safeJson('{broken', { a: 2 })).toEqual({ a: 2 });
    expect(safeJson('', { a: 3 })).toEqual({ a: 3 });
    expect(safeJson(null, [])).toEqual([]);
    expect(jsonArray<string>('["vless"]')).toEqual(['vless']);
    expect(jsonArray<string>('{"not":"an array"}')).toEqual([]);
    expect(jsonArray<string>('oops')).toEqual([]);
    expect(jsonObject('{"x":1}', {})).toEqual({ x: 1 });
    expect(jsonObject('[1,2]', { safe: true })).toEqual({ safe: true });
  });
});

describe('corrupt rows do not break the panel', () => {
  it('a user with a corrupt protocol column is still listed (treated as "all")', async () => {
    const u = (await call('POST', '/api/admin/users', { username: 'corruptproto' })).json;
    t.ctx.db.prepare("UPDATE users SET allowed_protocols = '[not json' WHERE id = ?").run(u.id);
    const list = await call('GET', '/api/admin/users?search=corruptproto');
    expect(list.status).toBe(200);
    expect(list.json.items[0].allowedProtocols.sort()).toEqual(['mtproto', 'shadowsocks', 'sudoku', 'trojan', 'vless', 'vmess']);
    const cfgs = await call('GET', `/api/admin/users/${u.id}/configs`);
    expect(cfgs.status).toBe(200);
    expect(cfgs.json.items.length).toBeGreaterThan(0); // [] = all, so it still gets its configs
  });

  it('a corrupt inbound settings row is skipped, not served with guessed defaults', async () => {
    const before = (await call('GET', '/api/admin/config-catalog')).json;
    const tag = 'vmess-ws';
    t.ctx.db.prepare("UPDATE inbounds SET settings = '{oops' WHERE tag = ?").run(tag);
    try {
      const after = (await call('GET', '/api/admin/config-catalog')).json;
      expect(after.total).toBeLessThan(before.total);
      expect(after.protocols.find((p: any) => p.value === 'vmess').configs).toBeLessThan(before.protocols.find((p: any) => p.value === 'vmess').configs);
      expect(t.ctx.core.corruptInbounds.has(tag)).toBe(true);
    } finally {
      t.ctx.db.prepare("UPDATE inbounds SET settings = '{}' WHERE tag = ?").run(tag);
    }
    t.ctx.core.listInbounds();
    expect(t.ctx.core.corruptInbounds.has(tag)).toBe(false);
  });

  it('a user whose credentials cannot be decrypted is skipped; everyone else keeps working', async () => {
    const good = (await call('POST', '/api/admin/users', { username: 'goodcreds', allowedProtocols: ['vless'] })).json;
    const bad = (await call('POST', '/api/admin/users', { username: 'badcreds', allowedProtocols: ['vless'] })).json;
    t.ctx.db.prepare("UPDATE users SET cred_enc = 'not-a-secretbox-value' WHERE id = ?").run(bad.id);
    try {
      const users = t.ctx.core.users.adapterUsers();
      expect(users.some((u) => u.id === good.id)).toBe(true);
      expect(users.some((u) => u.id === bad.id)).toBe(false);
      expect(t.ctx.core.users.credentialErrors.get(bad.id)).toMatch(/not readable|invalid/i);
      // the broken user's own config list is empty, not a 500
      const cfgs = await call('GET', `/api/admin/users/${bad.id}/configs`);
      expect(cfgs.status).toBe(200);
      expect(cfgs.json.items).toEqual([]);
      // and the good user still gets configs
      expect((await call('GET', `/api/admin/users/${good.id}/configs`)).json.items.length).toBeGreaterThan(0);
    } finally {
      t.ctx.core.users.regenerateCredentials(bad.id);
    }
  });

  it('deleting a user keeps its traffic history in the archive, removes configs and subscriptions (no orphan rows)', async () => {
    const u = (await call('POST', '/api/admin/users', { username: 'orphancheck' })).json;
    const bucket = Math.floor(Date.now() / 1_800_000) * 1_800_000;
    t.ctx.db.prepare('INSERT INTO traffic_logs(bucket, user_id, protocol, up, down) VALUES (?, ?, ?, ?, ?)').run(bucket, u.id, 'vless', 10, 20);
    t.ctx.db.prepare("INSERT INTO configurations(user_id, name, inbound_id, server_id, overrides, enabled, created_at, updated_at) SELECT ?, 'x', id, NULL, '{}', 1, ?, ? FROM inbounds LIMIT 1").run(u.id, Date.now(), Date.now());
    expect((await call('DELETE', `/api/admin/users/${u.id}`)).status).toBe(200);
    const count = (sql: string) => (t.ctx.db.prepare(sql).get(u.id) as { c: number }).c;
    // traffic history is never erased: the log rows stay and the usage is archived for the operator's credit
    expect(count('SELECT COUNT(*) c FROM traffic_logs WHERE user_id = ?')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM usage_archive WHERE user_id = ?')).toBe(1);
    expect(count('SELECT COUNT(*) c FROM configurations WHERE user_id = ?')).toBe(0);
    expect(count('SELECT COUNT(*) c FROM subscriptions WHERE user_id = ?')).toBe(0);
  });
});