import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';

// Sudoku accounts are linked to a panel account by users.id. An alias is only a display name.
describe('Sudoku identity migration and lifecycle', () => {
  let app: any;
  let ctx: any;
  let dataDir: string;

  const usersFile = () => path.join(dataDir, 'sudoku', 'users.json');
  const writeLegacy = (accounts: Array<Record<string, unknown>>) => {
    fs.mkdirSync(path.dirname(usersFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(usersFile(), JSON.stringify(accounts, null, 2), { mode: 0o600 });
  };
  const readStored = () => JSON.parse(fs.readFileSync(usersFile(), 'utf8')) as any[];
  const createUser = (username: string, over: Record<string, unknown> = {}) =>
    ctx.core.users.create({
      username,
      allowedProtocols: ['sudoku'],
      quotaBytes: 10 * 1024 ** 3,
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

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    dataDir = r.dataDir;
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(PROJECT_BIN, path.join(binDir, 'sudoku'));
    fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    await ctx.core.sudoku.ensureKeys();
  }, 90000);

  afterAll(async () => {
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('links a legacy account by exact panel match and keeps the key', async () => {
    const u = createUser('legacy-user', { expireAt: Date.now() + 30 * 86_400_000 });
    writeLegacy([{ id: 'legacy1', alias: 'legacy-user', key: 'aa'.repeat(64), bandwidth: [0, 0], data: 10, blocked: false, createdAt: 1, expiresAt: u.expireAt }]);
    const report = await ctx.core.migrateSudokuIdentity();
    expect(report.linked).toBe(1);
    const stored = readStored();
    expect(stored[0].panelUserId).toBe(u.id);
    expect(stored[0].origin).toBe('panel');
    // a legacy plaintext key is encrypted at rest on read, but the private key value is preserved
    expect(ctx.core.sudoku.listUsers().find((a: any) => a.id === 'legacy1')!.key).toBe('aa'.repeat(64));
  }, 60000);

  it('keeps a standalone account standalone', async () => {
    writeLegacy([{ id: 'solo1', alias: 'standalone-person', key: 'bb'.repeat(64), bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }]);
    const report = await ctx.core.migrateSudokuIdentity();
    expect(report.standalone).toBe(1);
    const stored = readStored();
    expect(stored[0].panelUserId).toBeNull();
    expect(stored[0].origin).toBe('standalone');
  }, 60000);

  it('does not link a name collision with a panel account that has no Sudoku', async () => {
    const u = createUser('no-sudoku-here', { allowedProtocols: ['vless'], expireAt: 0 });
    writeLegacy([{ id: 'coll1', alias: 'no-sudoku-here', key: 'cc'.repeat(64), bandwidth: [0, 0], data: 5, blocked: false, createdAt: 1, expiresAt: 0 }]);
    const report = await ctx.core.migrateSudokuIdentity();
    expect(report.collisions.some((c: string) => c.startsWith('no-sudoku-here'))).toBe(true);
    const stored = readStored().find((a) => a.id === 'coll1')!;
    expect(stored.panelUserId).toBeNull();
    expect(stored.origin).toBe('standalone');
    expect(ctx.core.sudoku.findUserByPanelId(u.id)).toBeUndefined();
  }, 60000);

  it('does not link when the expiry does not prove ownership', async () => {
    const u = createUser('expiry-mismatch', { expireAt: Date.now() + 10 * 86_400_000 });
    writeLegacy([{ id: 'mism1', alias: 'expiry-mismatch', key: 'dd'.repeat(64), bandwidth: [0, 0], data: 10, blocked: false, createdAt: 1, expiresAt: 0 }]);
    const report = await ctx.core.migrateSudokuIdentity();
    expect(report.linked).toBe(0);
    expect(readStored()[0].panelUserId).toBeNull();
    expect(readStored()[0].origin).toBe('standalone');
    expect(ctx.core.sudoku.findUserByPanelId(u.id)).toBeUndefined();
  }, 60000);

  it('does not link two accounts to one panel user', async () => {
    const u = createUser('double-match', { expireAt: 0 });
    writeLegacy([
      { id: 'd1', alias: 'double-match', key: 'ee'.repeat(64), bandwidth: [0, 0], data: 10, blocked: false, createdAt: 1, expiresAt: 0 },
      { id: 'd2', alias: 'DOUBLE-MATCH', key: 'ff'.repeat(64), bandwidth: [0, 0], data: 10, blocked: false, createdAt: 2, expiresAt: 0 }
    ]);
    const report = await ctx.core.migrateSudokuIdentity();
    expect(report.duplicates.includes('double-match')).toBe(true);
    const stored = readStored();
    expect(stored.filter((a) => a.panelUserId === u.id)).toHaveLength(1);
    const owners = stored.filter((a) => a.panelUserId != null);
    expect(owners.every((a) => a.panelUserId === u.id)).toBe(true);
  }, 60000);

  it('is idempotent and handles a partially migrated file', async () => {
    // one account already migrated, one not
    const u = createUser('partial-user', { expireAt: 0 });
    writeLegacy([
      { id: 'p1', alias: 'partial-user', panelUserId: u.id, origin: 'panel', key: '11'.repeat(64), bandwidth: [0, 0], data: 10, blocked: false, createdAt: 1, expiresAt: 0 },
      { id: 'p2', alias: 'partial-other', key: '22'.repeat(64), bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }
    ]);
    const first = await ctx.core.migrateSudokuIdentity();
    const second = await ctx.core.migrateSudokuIdentity();
    expect(first.linked).toBe(1);
    expect(second.linked).toBe(1);
    expect(readStored()).toHaveLength(2);
    expect(readStored().find((a) => a.id === 'p1')!.panelUserId).toBe(u.id);
    expect(readStored().find((a) => a.id === 'p2')!.panelUserId).toBeNull();
  }, 60000);

  it('keeps the link across a panel rename and updates the alias', async () => {
    const u = createUser('before-rename', { expireAt: 0 });
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    const before = ctx.core.sudoku.findUserByPanelId(u.id)!;
    ctx.core.users.update(u.id, { username: 'after-rename' });
    await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: 'after-rename', quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    const after = ctx.core.sudoku.findUserByPanelId(u.id)!;
    expect(after.id).toBe(before.id);
    expect(after.key).toBe(before.key);
    expect(after.alias).toBe('after-rename');
  }, 60000);

  it('does not hijack a standalone account with the same name', async () => {
    // a standalone account already uses the target name
    writeLegacy([{ id: 'solo2', alias: 'taken-name', origin: 'standalone', panelUserId: null, key: '33'.repeat(64), bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }]);
    const u = createUser('taken-name', { expireAt: 0 });
    const created = await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    expect(created).toBeTruthy();
    expect(created!.id).not.toBe('solo2');
    expect(created!.alias).toBe(`taken-name-u${u.id}`);
    const solo = readStored().find((a) => a.id === 'solo2')!;
    expect(solo.panelUserId).toBeNull();
  }, 60000);

  it('deletes only the linked account when a panel user is deleted', async () => {
    writeLegacy([
      { id: 'keep-solo', alias: 'delete-me', origin: 'standalone', panelUserId: null, key: '44'.repeat(64), bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }
    ]);
    const u = createUser('delete-me', { expireAt: 0 });
    const linked = await ctx.core.sudoku.syncUser({ panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true });
    expect(linked!.alias).toBe(`delete-me-u${u.id}`);
    const cookie = await login(app);
    const call = api(app, cookie);
    const r = await call('DELETE', `/api/admin/users/${u.id}`);
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 200));
    expect(ctx.core.sudoku.findUserByPanelId(u.id)).toBeUndefined();
    expect(readStored().some((a) => a.id === 'keep-solo')).toBe(true);
  }, 60000);

  it('keeps repeated synchronization idempotent', async () => {
    const u = createUser('idem-user', { expireAt: 0 });
    const input = { panelUserId: u.id, username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true };
    await ctx.core.sudoku.syncUser(input);
    const count = ctx.core.sudoku.listUsers().length;
    await ctx.core.sudoku.syncUser(input);
    await ctx.core.sudoku.syncUser(input);
    expect(ctx.core.sudoku.listUsers().length).toBe(count);
    expect(ctx.core.sudoku.listUsers().filter((a: any) => a.panelUserId === u.id)).toHaveLength(1);
  }, 60000);
});
