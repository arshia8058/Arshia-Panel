import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DB } from '../../src/db/database.js';
import { SecretBox } from '../../src/security/crypto.js';
import { UserService, type UserInput } from '../../src/modules/users/service.js';
import { applyUsersImport, exportUsers } from '../../src/services/backup.js';

// User-level tests for the Telegram proxy block. A real (temporary) SQLite database is used, but no
// panel, gateway or proxy process is started: everything here is in-process storage logic.

const box = new SecretBox(Buffer.alloc(32, 7));
const dirs: string[] = [];
const dbs: DB[] = [];

async function freshUsers(): Promise<{ users: UserService; db: DB; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-tg-'));
  dirs.push(dir);
  const db = await openDatabase(path.join(dir, 'panel.db'), {});
  dbs.push(db);
  return { users: new UserService(db, box), db, dir };
}

const base = (patch: Partial<UserInput> = {}): UserInput => ({
  username: 'tg-user',
  quotaBytes: 10 * 1024 ** 3,
  expireAt: null,
  durationDays: 30,
  startOnFirstUse: false,
  allowedProtocols: ['vless', 'vmess'],
  allowedSchemes: ['http'],
  allowedSecurities: ['none'],
  allowedTransports: ['raw'],
  deviceLimit: 0,
  note: '',
  resetPeriod: 'none',
  ...patch
});

afterEach(() => {
  for (const db of dbs.splice(0)) { try { (db as any).close?.(); } catch { /* ignore */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('create user with Telegram proxy', () => {
  it('adds mtproto and keeps the custom secret the admin typed', async () => {
    const { users } = await freshUsers();
    const secret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const u = users.create(base({ telegramProxy: { enabled: true, secret } }));

    expect(u.allowedProtocols).toContain('mtproto');
    expect(users.creds(u.id).mtSecret).toBe(secret);
    expect(users.telegramProxy(u.id)).toEqual({ enabled: true, secret });
  });

  it('generates a valid 16-byte secret when the field is empty', async () => {
    const { users } = await freshUsers();
    const u = users.create(base({ telegramProxy: { enabled: true, secret: '' } }));

    expect(u.allowedProtocols).toContain('mtproto');
    expect(users.creds(u.id).mtSecret).toMatch(/^[0-9a-f]{32}$/);
  });

  it('normalizes a dd-prefixed secret from the form', async () => {
    const { users } = await freshUsers();
    const u = users.create(base({ telegramProxy: { enabled: true, secret: 'ddA1B2C3D4E5F60718293A4B5C6D7E8F90' } }));
    expect(users.creds(u.id).mtSecret).toBe('a1b2c3d4e5f60718293a4b5c6d7e8f90');
  });

  it('creates no proxy when the block says disabled', async () => {
    const { users } = await freshUsers();
    const u = users.create(base({ telegramProxy: { enabled: false } }));
    expect(u.allowedProtocols).not.toContain('mtproto');
    expect(users.telegramProxy(u.id).enabled).toBe(false);
  });

  it('leaves users without the block exactly as before', async () => {
    const { users } = await freshUsers();
    const u = users.create(base());
    expect(u.allowedProtocols).toEqual(['vless', 'vmess']);
    // the record still carries a random secret, as every panel user always has, but no proxy membership
    expect(users.creds(u.id).mtSecret).toMatch(/^[0-9a-f]{32}$/);
    expect(users.telegramProxy(u.id).enabled).toBe(false);
  });
});

describe('edit user / rotate / toggle', () => {
  it('toggles membership through update() and keeps the rest of the protocols', async () => {
    const { users } = await freshUsers();
    const u = users.create(base());
    const on = users.update(u.id, { telegramProxy: { enabled: true } });
    expect(on.allowedProtocols).toContain('mtproto');
    expect(on.allowedProtocols).toContain('vless');
    const off = users.update(u.id, { telegramProxy: { enabled: false } });
    expect(off.allowedProtocols).not.toContain('mtproto');
  });

  it('applies a custom secret sent with the edit form', async () => {
    const { users } = await freshUsers();
    const u = users.create(base());
    const secret = 'ffeeddccbbaa99887766554433221100';
    users.update(u.id, { telegramProxy: { enabled: true, secret } });
    expect(users.creds(u.id).mtSecret).toBe(secret);
  });

  it('rotates the secret without touching uuid/password', async () => {
    const { users } = await freshUsers();
    const u = users.create(base({ telegramProxy: { enabled: true } }));
    const before = users.creds(u.id);
    const after = users.setMtprotoSecret(u.id, null);
    const now = users.creds(u.id);
    expect(after).not.toBe(before.mtSecret);
    expect(after).toMatch(/^[0-9a-f]{32}$/);
    expect(now.uuid).toBe(before.uuid);
    expect(now.password).toBe(before.password);
    expect(now.mtSecret).toBe(after);
  });

  it('rejects a malformed secret instead of storing it', async () => {
    const { users } = await freshUsers();
    const u = users.create(base());
    expect(() => users.setTelegramProxy(u.id, { enabled: true, secret: 'not-a-secret' })).toThrow(/32 hex/);
    // nothing was written: still disabled and still the original random secret
    expect(users.telegramProxy(u.id).enabled).toBe(false);
  });
});

describe('backup and restore', () => {
  it('carries the Telegram proxy through export and import', async () => {
    const { users, db } = await freshUsers();
    const secret = '00112233445566778899aabbccddeeff';
    users.create(base({ username: 'keep-me', telegramProxy: { enabled: true, secret } }));
    const dump = JSON.parse(JSON.stringify(exportUsers(users)));

    const second = await freshUsers();
    applyUsersImport(second.db, second.users, dump, 'merge');
    const restored = second.users.getByUsername('keep-me');
    expect(restored).toBeTruthy();
    expect(restored!.allowedProtocols).toContain('mtproto');
    expect(second.users.creds(restored!.id).mtSecret).toBe(secret);
    expect(second.users.telegramProxy(restored!.id)).toEqual({ enabled: true, secret });
    void db;
  });

  it('restores a user that has no Telegram proxy without adding one', async () => {
    const { users } = await freshUsers();
    users.create(base({ username: 'plain-user' }));
    const dump = JSON.parse(JSON.stringify(exportUsers(users)));

    const second = await freshUsers();
    applyUsersImport(second.db, second.users, dump, 'merge');
    const restored = second.users.getByUsername('plain-user');
    expect(restored!.allowedProtocols).not.toContain('mtproto');
    expect(second.users.telegramProxy(restored!.id).enabled).toBe(false);
  });
});
