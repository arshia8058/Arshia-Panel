import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DB } from '../../src/db/database.js';
import { SecretBox } from '../../src/security/crypto.js';
import { NodeService } from '../../src/services/nodes/service.js';

/**
 * NodeService against a stub remote panel (plain HTTP on loopback, allowPrivate) and an in-memory DB.
 * No cores, no external network: the stub is the whole "remote".
 */

interface StubState {
  logins: number;
  loginDelayMs: number;
  password: string;
  usersStatus: number;
  /** Fail the next /api/admin/users read with 401 once, then answer normally. */
  users401Once: boolean;
  configsStatus: number;
  methods: string[];
  onCreateUser?: () => void;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function stubPanel(): Promise<{ base: string; state: StubState }> {
  const state: StubState = { logins: 0, loginDelayMs: 0, password: 'secret-pw', usersStatus: 200, users401Once: false, configsStatus: 200, methods: [] };
  const srv = http.createServer((req, res) => {
    const url = req.url ?? '';
    state.methods.push(`${req.method} ${url}`);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (url === '/api/auth/login' && req.method === 'POST') {
        state.logins++;
        const body = JSON.parse(raw || '{}');
        const answer = () =>
          body.password === state.password
            ? json(200, { ok: true }, { 'set-cookie': `sid=s${state.logins}; Path=/; HttpOnly` })
            : json(401, { error: 'bad credentials' });
        if (state.loginDelayMs) setTimeout(answer, state.loginDelayMs);
        else answer();
      } else if (url === '/api/auth/status') {
        json(200, { authenticated: true, version: '1.20.0', role: 'admin', permissions: [], instanceName: 'Remote' });
      } else if (url === '/api/admin/node-info') {
        json(200, { instanceName: 'Remote', version: '1.20.0', publicUrl: null, country: { code: null, name: null, ip: null, state: 'unknown' }, hosts: [], users: 0 });
      } else if (url.startsWith('/api/admin/users?')) {
        if (state.users401Once) {
          state.users401Once = false;
          json(401, { error: 'session expired' });
        } else if (state.usersStatus !== 200) json(state.usersStatus, { error: 'no' });
        else json(200, { items: [], total: 0 });
      } else if (url === '/api/admin/users' && req.method === 'POST') {
        state.onCreateUser?.();
        json(200, { id: 42 });
      } else if (/^\/api\/admin\/users\/\d+$/.test(url) && req.method === 'PUT') {
        json(200, { ok: true });
      } else if (/^\/api\/admin\/users\/\d+\/configs$/.test(url)) {
        if (state.configsStatus !== 200) json(state.configsStatus, { error: 'configs broken' });
        else json(200, { items: [{ protocol: 'vless', link: 'vless://00000000-0000-4000-8000-000000000000@example.com:443#x' }] });
      } else {
        json(404, { error: 'not found' });
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
  return { base: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, state };
}

async function makeService(): Promise<{ svc: NodeService; db: DB; box: SecretBox }> {
  const db = await openDatabase(':memory:', { driver: 'sqljs' });
  cleanups.push(() => db.close());
  const box = new SecretBox(Buffer.alloc(32, 7));
  const svc = new NodeService({ db, box, logs: { event: () => undefined } as any, allowPrivate: true, log: () => undefined });
  return { svc, db, box };
}

function insertUser(db: DB, username = 'alice'): number {
  const now = Date.now();
  const info = db
    .prepare('INSERT INTO users(username, cred_enc, created_at, updated_at, sub_token_hash, sub_token_enc) VALUES (?,?,?,?,?,?)')
    .run(username, 'x', now, now, `hash-${username}`, 'x');
  return Number(info.lastInsertRowid);
}

describe('node create/update normalisation', () => {
  it('stores the normalised URL and rejects a duplicate under another spelling', async () => {
    const { base } = await stubPanel();
    const { svc } = await makeService();
    const n = await svc.create({ name: 'Node One', url: `${base}/`, username: 'admin', password: 'secret-pw', locations: [{ code: 'NL' }] }, 'tester');
    expect(n.url).toBe(base);
    expect(n.status).toBe('ok');
    await expect(svc.create({ name: 'Node Two', url: base, username: 'admin', password: 'secret-pw' }, 'tester')).rejects.toThrow(/قبلاً ثبت|already registered/);
  });

  it('rejects an update that normalises onto another node', async () => {
    const a = await stubPanel();
    const b = await stubPanel();
    const { svc } = await makeService();
    await svc.create({ name: 'Node A', url: a.base, username: 'admin', password: 'secret-pw' }, 'tester');
    const nb = await svc.create({ name: 'Node B', url: b.base, username: 'admin', password: 'secret-pw' }, 'tester');
    await expect(svc.update(nb.id, { url: `${a.base}/` }, 'tester')).rejects.toThrow(/قبلاً ثبت|already registered/);
    expect(svc.get(nb.id)!.url).toBe(b.base);
  });

  it('a note-only edit (form resends same url/username) does not rediscover or clear status', async () => {
    const { base, state } = await stubPanel();
    const { svc } = await makeService();
    const n = await svc.create({ name: 'Node One', url: base, username: 'admin', password: 'secret-pw' }, 'tester');
    expect(n.status).toBe('ok');
    expect(n.version).toBe('1.20.0');
    const logins = state.logins;
    const updated = await svc.update(n.id, { note: 'hello', username: 'admin', url: `${base}/` }, 'tester');
    expect(state.logins).toBe(logins);
    expect(updated.status).toBe('ok');
    expect(updated.version).toBe('1.20.0');
    expect(updated.note).toBe('hello');
    // A real username change does rediscover.
    await svc.update(n.id, { username: 'root' }, 'tester');
    expect(state.logins).toBe(logins + 1);
  });
});

describe('node locations on update', () => {
  it('diffs by code: kept rows keep their id and assignments, removed rows unlink', async () => {
    const { base } = await stubPanel();
    const { svc, db } = await makeService();
    const n = await svc.create(
      { name: 'Node One', url: base, username: 'admin', password: 'secret-pw', locations: [{ code: 'NL', name: 'Holland' }, { code: 'DE' }] },
      'tester'
    );
    const nl = svc.locations(n.id).find((l) => l.code === 'NL')!;
    const userId = insertUser(db);
    svc.setAssignments(userId, [{ nodeId: n.id, locationId: nl.id }], 'tester');

    const updated = await svc.update(n.id, { locations: [{ code: 'nl', name: 'Netherlands', enabled: false }, { code: 'FR' }] }, 'tester');
    expect(updated.locations.map((l) => l.code).sort()).toEqual(['FR', 'NL']);
    const nlAfter = svc.locations(n.id).find((l) => l.code === 'NL')!;
    expect(nlAfter.id).toBe(nl.id);
    expect(nlAfter.name).toBe('Netherlands');
    expect(nlAfter.enabled).toBe(0);
    expect(svc.assignments(userId)[0].location_id).toBe(nl.id);

    await svc.update(n.id, { locations: [{ code: 'FR' }] }, 'tester');
    expect(svc.locations(n.id).map((l) => l.code)).toEqual(['FR']);
    expect(svc.assignments(userId)[0].location_id).toBeNull();
  });
});

describe('node sessions', () => {
  it('dedupes concurrent logins into one', async () => {
    const { base, state } = await stubPanel();
    state.loginDelayMs = 60;
    const { svc, db, box } = await makeService();
    const now = Date.now();
    const info = db
      .prepare('INSERT INTO nodes(name, url, username, password_enc, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('Node One', base, 'admin', box.encrypt('secret-pw'), 'unknown', now, now);
    const id = Number(info.lastInsertRowid);
    await Promise.all([svc.remoteUsers(id), svc.remoteUsers(id), svc.remoteUsers(id)]);
    expect(state.logins).toBe(1);
  });

  it('retries once with a fresh login when the cached session is rejected', async () => {
    const { base, state } = await stubPanel();
    const { svc } = await makeService();
    const n = await svc.create({ name: 'Node One', url: base, username: 'admin', password: 'secret-pw' }, 'tester');
    await svc.remoteUsers(n.id); // caches the session
    const logins = state.logins;
    state.users401Once = true;
    const r = await svc.remoteUsers(n.id);
    expect(r.total).toBe(0);
    expect(state.logins).toBe(logins + 1);
  });

  it('does not retry when a fresh login session is rejected (wrong permission, not a stale cookie)', async () => {
    const { base, state } = await stubPanel();
    state.usersStatus = 401;
    const { svc, db, box } = await makeService();
    const now = Date.now();
    const info = db
      .prepare('INSERT INTO nodes(name, url, username, password_enc, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('Node One', base, 'admin', box.encrypt('secret-pw'), 'unknown', now, now);
    await expect(svc.remoteUsers(Number(info.lastInsertRowid))).rejects.toThrow(/نشست|session/);
    expect(state.logins).toBe(1);
  });
});

describe('testDraft with a stored node', () => {
  it('falls back to the stored password/url/username when nodeId is given', async () => {
    const { base } = await stubPanel();
    const { svc } = await makeService();
    const n = await svc.create({ name: 'Node One', url: base, username: 'admin', password: 'secret-pw' }, 'tester');
    const r = await svc.testDraft({ nodeId: n.id });
    expect(r.ok).toBe(true);
    expect(r.url).toBe(base);
    await expect(svc.testDraft({ nodeId: n.id, password: 'wrong' })).rejects.toThrow(/اشتباه|rejected/);
    await expect(svc.testDraft({ nodeId: 9999 })).rejects.toThrow(/پیدا نشد|not found/);
  });
});

describe('syncOne bookkeeping', () => {
  it('marks the assignment error when the node is disabled instead of leaving a stale ok', async () => {
    const { base } = await stubPanel();
    const { svc, db } = await makeService();
    const n = await svc.create({ name: 'Node One', url: base, username: 'admin', password: 'secret-pw', enabled: false }, 'tester');
    const userId = insertUser(db);
    svc.setAssignments(userId, [{ nodeId: n.id }], 'tester');
    db.prepare("UPDATE user_nodes SET status = 'ok' WHERE user_id = ?").run(userId);
    const [r] = await svc.syncUser({ id: userId, username: 'alice', allowedProtocols: ['vless'], quotaBytes: 0, expireAt: null }, 'tester');
    expect(r.ok).toBe(false);
    const a = svc.assignments(userId)[0];
    expect(a.status).toBe('error');
    expect(a.last_error).toMatch(/غیرفعال|disabled/);
  });

  it('persists the secret before upsert and the remote id before fetchConfigs', async () => {
    const { base, state } = await stubPanel();
    const { svc, db } = await makeService();
    const n = await svc.create({ name: 'Node One', url: base, username: 'admin', password: 'secret-pw' }, 'tester');
    const userId = insertUser(db);
    svc.setAssignments(userId, [{ nodeId: n.id }], 'tester');

    let secretStoredAtCreate = false;
    state.onCreateUser = () => {
      secretStoredAtCreate = !!(db.prepare('SELECT secret_enc FROM user_nodes WHERE user_id = ?').get(userId) as any)?.secret_enc;
    };
    state.configsStatus = 500;
    const [failed] = await svc.syncUser({ id: userId, username: 'alice', allowedProtocols: ['vless'], quotaBytes: 0, expireAt: null }, 'tester');
    expect(failed.ok).toBe(false);
    expect(secretStoredAtCreate).toBe(true);
    const a = svc.assignments(userId)[0];
    expect(a.status).toBe('error');
    expect(a.remote_user_id).toBe(42); // learned from upsert, kept despite the configs failure
    expect(a.remote_username).toBe('alice');
    expect(a.secret_enc).toBeTruthy();

    // The retry updates the known remote account instead of creating a second one.
    state.configsStatus = 200;
    state.methods.length = 0;
    const [ok] = await svc.syncUser({ id: userId, username: 'alice', allowedProtocols: ['vless'], quotaBytes: 0, expireAt: null }, 'tester');
    expect(ok.ok).toBe(true);
    expect(state.methods).toContain('PUT /api/admin/users/42');
    expect(state.methods).not.toContain('POST /api/admin/users');
    expect(svc.assignments(userId)[0].status).toBe('ok');
  });
});
