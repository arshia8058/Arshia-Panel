import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DB } from '../../src/db/database.js';
import { SecretBox } from '../../src/security/crypto.js';
import { UserService } from '../../src/modules/users/service.js';
import { entryFromLink, ExternalPanelService, SNAPSHOT_TTL_MS } from '../../src/services/external/service.js';

// Real SQLite (sql.js) with the project's migrations, a fake panel over a fetch double, and the real
// UserService: this exercises the schema, the sync path and the aggregation without any network.

const box = new SecretBox(Buffer.alloc(32, 7));

function panelDouble(state: { users: any[]; configs: Record<number, string[]>; fail?: 'auth' | 'network' | 'partial' }) {
  return (async (input: any) => {
    const u = new URL(String(input));
    const p = u.pathname;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    if (p === '/api/auth/login') {
      if (state.fail === 'auth') return json({ error: 'bad' }, 401);
      return json({ ok: true }, 200, { 'set-cookie': 'arshia_session=test; Path=/' });
    }
    if (p === '/api/admin/users') {
      if (state.fail === 'network') throw new Error('ECONNREFUSED');
      if (state.fail === 'partial') return json({ items: [{ username: 'no-id' }] });
      return json({ items: state.users });
    }
    const m = p.match(/^\/api\/admin\/users\/(\d+)\/configs$/);
    if (m) {
      const id = Number(m[1]);
      return json({ items: (state.configs[id] ?? []).map((link) => ({ protocol: link.split('://')[0], link, remark: `ext-${id}` })) });
    }
    return json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
}

async function setup(state: Parameters<typeof panelDouble>[0]) {
  const db: DB = await openDatabase(':memory:', { driver: 'sqljs' });
  createUser(db, 'ali');
  createUser(db, 'sara');
  const svc = new ExternalPanelService(db, box, () => {}, panelDouble(state), true);
  return { db, svc };
}

function createUser(db: DB, username: string, serviceSource = 'both') {
  const users = new UserService(db, box);
  const u = users.create({
    username,
    quotaBytes: 100e9,
    expireAt: null,
    durationDays: 30,
    startOnFirstUse: false,
    allowedProtocols: ['vless'],
    deviceLimit: 0,
    note: '',
    resetPeriod: 'none',
    serviceSource: serviceSource as any
  } as any);
  return u;
}

const VLESS = 'vless://11111111-2222-3333-4444-555555555555@198.51.100.7:8443?type=ws&security=tls&sni=us.example&path=%2Fws#US';

describe('ExternalPanelService', () => {
  let db: DB;
  let svc: ExternalPanelService;
  const state = {
    users: [{ id: 11, username: 'ali', effectiveStatus: 'active' }, { id: 12, username: 'ghost', effectiveStatus: 'active' }],
    configs: { 11: [VLESS], 12: ['vless://22222222-2222-3333-4444-555555555555@198.51.100.8:443?type=ws&security=tls#US2'] } as Record<number, string[]>
  };

  beforeEach(async () => {
    ({ db, svc } = await setup({ ...state }));
  });

  it('stores credentials encrypted and exposes only the username', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'top-secret-pass' });
    const raw = db.prepare('SELECT password_enc FROM external_panel_credentials WHERE panel_id = ?').get(panel.id) as any;
    expect(raw.password_enc).not.toContain('top-secret-pass');
    expect(box.decrypt(raw.password_enc)).toBe('top-secret-pass');
    expect(JSON.stringify(panel)).not.toContain('top-secret-pass');
  });

  it('syncs users and configs idempotently (no duplicates on a second run)', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    const first = await svc.sync(panel.id);
    expect(first).toMatchObject({ status: 'ok', users: 2, configs: 2 });
    const snapsAfter1 = (db.prepare('SELECT COUNT(*) c FROM external_config_snapshots').get() as any).c;
    const second = await svc.sync(panel.id);
    expect(second.status).toBe('ok');
    expect((db.prepare('SELECT COUNT(*) c FROM external_users').get() as any).c).toBe(2);
    expect((db.prepare('SELECT COUNT(*) c FROM external_config_snapshots').get() as any).c).toBe(snapsAfter1);
  });

  it('never removes external rows when the panel answer is incomplete', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const bad = new ExternalPanelService(db, box, () => {}, panelDouble({ ...state, fail: 'partial' }), true);
    const r = await bad.sync(panel.id);
    expect(r.status).toBe('error');
    expect((db.prepare('SELECT COUNT(*) c FROM external_users WHERE removed_at IS NULL').get() as any).c).toBe(2);
  });

  it('marks a user removed only after a complete answer without them', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const shrunk = new ExternalPanelService(db, box, () => {}, panelDouble({ users: [state.users[0]], configs: state.configs }), true);
    const r = await shrunk.sync(panel.id);
    expect(r.removed).toBe(1);
    const row = db.prepare('SELECT removed_at FROM external_users WHERE username = ?').get('ghost') as any;
    expect(row.removed_at).toBeGreaterThan(0);
  });

  it('reports AUTH_ERROR without leaking the password', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'leaky-pass' });
    const bad = new ExternalPanelService(db, box, () => {}, panelDouble({ ...state, fail: 'auth' }), true);
    const r = await bad.sync(panel.id);
    expect(r.status).toBe('error');
    const logs = db.prepare('SELECT message FROM external_sync_logs').all() as any[];
    expect(JSON.stringify(logs)).not.toContain('leaky-pass');
  });

  it('keeps the last valid snapshot when the panel is unreachable', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const ali = db.prepare("SELECT id, external_id FROM external_users WHERE username = 'ali'").get() as any;
    const local = db.prepare("SELECT id FROM users WHERE username = 'ali'").get() as any;
    svc.map(panel.id, ali.external_id, local.id);
    const before = svc.entriesFor(local.id);
    expect(before).toHaveLength(1);
    const down = new ExternalPanelService(db, box, () => {}, panelDouble({ ...state, fail: 'network' }), true);
    await down.sync(panel.id);
    const after = down.entriesFor(local.id);
    expect(after.map((e) => e.link)).toEqual(before.map((e) => e.link));
  });

  it('aggregates only mapped users and keeps address, port, TLS and SNI intact', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const ali = db.prepare("SELECT id FROM users WHERE username = 'ali'").get() as any;
    const sara = db.prepare("SELECT id FROM users WHERE username = 'sara'").get() as any;
    const ext = db.prepare("SELECT external_id FROM external_users WHERE username = 'ali'").get() as any;
    svc.map(panel.id, ext.external_id, ali.id);
    const list = svc.entriesFor(ali.id);
    expect(list).toHaveLength(1);
    expect(list[0].link).toBe(VLESS); // the link is passed through untouched
    expect(list[0].protocol).toBe('vless');
    const p: any = list[0].params;
    expect(p.address).toBe('198.51.100.7');
    expect(p.port).toBe(8443);
    expect(p.tls).toBe(true);
    expect(p.sni).toBe('us.example');
    expect(p.path).toBe('/ws');
    expect(svc.entriesFor(sara.id)).toHaveLength(0); // no mapping, no foreign configs
  });

  it('auto-maps only when the username is unique on both sides', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const r = svc.autoMap(panel.id);
    expect(r.mapped).toBe(1); // ali ↔ ali; "ghost" has no local user; sara has no external user
    const m = db.prepare('SELECT linked_by FROM user_panel_mappings').all() as any[];
    expect(m).toHaveLength(1);
    expect(m[0].linked_by).toBe('username');
  });

  it('serves a snapshot after the TTL as stale but not after the hard limit', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    await svc.sync(panel.id);
    const ext = db.prepare("SELECT external_id FROM external_users WHERE username = 'ali'").get() as any;
    const local = db.prepare("SELECT id FROM users WHERE username = 'ali'").get() as any;
    svc.map(panel.id, ext.external_id, local.id);
    db.prepare('UPDATE external_config_snapshots SET fetched_at = ?').run(Date.now() - SNAPSHOT_TTL_MS - 1000);
    const stale = svc.linksFor(local.id)[0];
    expect(stale.stale).toBe(true);
    db.prepare('UPDATE external_config_snapshots SET fetched_at = ?').run(Date.now() - 30 * 86_400_000);
    expect(svc.entriesFor(local.id)).toHaveLength(0); // too old to trust: nothing is invented
  });

  it('refuses to map to a user that does not exist', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    expect(() => svc.map(panel.id, 11, 999999)).toThrow();
  });

  it('applies one sync at a time per panel', async () => {
    const panel = await svc.add({ name: 'US', url: 'https://panel2.example', username: 'admin', password: 'x' });
    const a = svc.sync(panel.id);
    const b = await svc.sync(panel.id);
    expect(b.status).toBe('skipped');
    expect((await a).status).toBe('ok');
  });

  it('parses an external link without rewriting it', () => {
    const e = entryFromLink(VLESS, 'x')!;
    expect(e.link).toBe(VLESS);
    expect(entryFromLink('hysteria2://x@1.2.3.4:443#h')).toBeTruthy();
    expect(entryFromLink('garbage')).toBeTruthy(); // kept for plain exports, never for clash
  });
});
