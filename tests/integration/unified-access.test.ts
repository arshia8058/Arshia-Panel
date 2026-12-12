import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';

// One access decision for every protocol: the panel user status decides, the Sudoku core follows.
describe('Unified expiry and access enforcement', () => {
  let app: any;
  let ctx: any;
  const port = 39365;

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

  const sudokuUser = (alias: string) => ctx.core.sudoku.findUserByAlias(alias);
  const sub = (token: string, format = 'plain') => app.inject({ url: `/sub/${token}?format=${format}` });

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

  it('keeps a user with Sudoku usable while the panel account is active', async () => {
    const u = createUser('active-sudoku');
    await ctx.core.configsFor(u.id);
    await ctx.core.syncAdapters();
    expect(sudokuUser('active-sudoku')!.blocked).toBe(false);
    expect(sudokuUser('active-sudoku')!.expiresAt).toBe(u.expireAt);
  }, 60000);

  it('blocks the Sudoku core when the panel user is suspended', async () => {
    const u = createUser('suspended-sudoku');
    await ctx.core.configsFor(u.id);
    ctx.core.users.setStatus(u.id, 'suspended');
    await ctx.core.syncAdapters();
    expect(sudokuUser('suspended-sudoku')!.blocked).toBe(true);
    expect(await ctx.core.configsFor(u.id)).toHaveLength(0);
    expect((await sub(ctx.core.users.subToken(u.id))).body).not.toContain('sudoku://');
  }, 60000);

  it('blocks the Sudoku core when the panel user is limited by the shared quota', async () => {
    const u = createUser('limited-sudoku', { quotaBytes: 1024 ** 3 });
    await ctx.core.configsFor(u.id);
    ctx.core.users.addTraffic([{ userId: u.id, protocol: 'vless', up: 0.6e9, down: 0 }]);
    ctx.core.users.addTraffic([{ userId: u.id, protocol: 'sudoku', up: 0.5e9, down: 0 }]);
    expect(ctx.core.users.get(u.id).effectiveStatus).toBe('limited');
    await ctx.core.syncAdapters();
    expect(sudokuUser('limited-sudoku')!.blocked).toBe(true);
    // neither output can be fetched while limited
    expect(await ctx.core.configsFor(u.id)).toHaveLength(0);
    const plain = await sub(ctx.core.users.subToken(u.id), 'plain');
    expect(plain.body).not.toContain('sudoku://');
  }, 60000);

  it('blocks the Sudoku core at the expiry date', async () => {
    const u = createUser('expired-sudoku', { expireAt: Date.now() - 1000 });
    ctx.core.sudoku.syncUsers([{ panelUserId: u.id, username: 'expired-sudoku', quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true }]);
    await ctx.core.syncAdapters();
    expect(sudokuUser('expired-sudoku')!.blocked).toBe(true);
    expect(await ctx.core.configsFor(u.id)).toHaveLength(0);
  }, 60000);

  it('re-enables the Sudoku account after a renewal', async () => {
    const u = createUser('renewed-sudoku', { expireAt: Date.now() - 1000 });
    ctx.core.sudoku.syncUsers([{ panelUserId: u.id, username: 'renewed-sudoku', quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true }]);
    await ctx.core.syncAdapters();
    expect(sudokuUser('renewed-sudoku')!.blocked).toBe(true);
    ctx.core.users.update(u.id, { expireAt: Date.now() + 7 * 86_400_000 });
    await ctx.core.syncAdapters();
    expect(sudokuUser('renewed-sudoku')!.blocked).toBe(false);
    expect(await ctx.core.configsFor(u.id)).toHaveLength(1);
  }, 60000);

  it('keeps a hand-made Sudoku block through panel syncs and subscription fetches', async () => {
    const u = createUser('manual-block');
    await ctx.core.configsFor(u.id);
    const su = sudokuUser('manual-block')!;
    await ctx.core.sudoku.updateUser(su.id, { blocked: true });
    expect(sudokuUser('manual-block')!.blocked).toBe(true);

    await ctx.core.syncAdapters();
    expect(sudokuUser('manual-block')!.blocked).toBe(true);

    // a subscription request syncs the user; it must not clear the manual block
    const entries = await ctx.core.configsFor(u.id);
    expect(entries).toHaveLength(0);
    expect(sudokuUser('manual-block')!.blocked).toBe(true);

    // only the admin can lift it, from the Sudoku page
    await ctx.core.sudoku.updateUser(su.id, { blocked: false });
    await ctx.core.syncAdapters();
    expect(sudokuUser('manual-block')!.blocked).toBe(false);
    expect(await ctx.core.configsFor(u.id)).toHaveLength(1);
  }, 60000);

  it('keeps the blocked state across a Sudoku core restart', async () => {
    const u = createUser('restart-block');
    await ctx.core.configsFor(u.id);
    const su = sudokuUser('restart-block')!;
    await ctx.core.sudoku.updateUser(su.id, { blocked: true });
    await ctx.core.sudoku.restart();
    expect(sudokuUser('restart-block')!.blocked).toBe(true);
    expect(await ctx.core.configsFor(u.id)).toHaveLength(0);
    await ctx.core.sudoku.updateUser(su.id, { blocked: false });
  }, 90000);

  it('re-blocks a removed protocol and keeps the block after the service restarts', async () => {
    const u = createUser('protocol-removed');
    await ctx.core.configsFor(u.id);
    expect(sudokuUser('protocol-removed')!.blocked).toBe(false);
    ctx.core.users.update(u.id, { allowedProtocols: ['vless'] });
    await ctx.core.syncAdapters();
    expect(sudokuUser('protocol-removed')!.blocked).toBe(true);
    const entries = await ctx.core.configsFor(u.id);
    expect(entries.some((e) => e.protocol === 'sudoku')).toBe(false);

    await ctx.core.sudoku.stop();
    await ctx.core.sudoku.start();
    expect(sudokuUser('protocol-removed')!.blocked).toBe(true);
  }, 90000);

  it('does not revive an expired user by fetching the subscription page', async () => {
    const u = createUser('expired-fetch', { expireAt: Date.now() - 1000 });
    ctx.core.sudoku.syncUsers([{ username: 'expired-fetch', quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true }]);
    await ctx.core.syncAdapters();
    const before = sudokuUser('expired-fetch')!.blocked;
    await sub(ctx.core.users.subToken(u.id), 'yaml');
    await sub(ctx.core.users.subToken(u.id), 'plain');
    expect(before).toBe(true);
    expect(sudokuUser('expired-fetch')!.blocked).toBe(true);
  }, 60000);
});
