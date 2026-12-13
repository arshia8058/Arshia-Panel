import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { makeApp, login } from '../helpers/app.js';

/**
 * Per-user bandwidth caps: they live on the user (so every device of that user shares one limit) and the Sudoku
 * core — the only core in this project that can shape traffic per account — receives them in its own config.
 * Xray-core has no per-user rate limit, which is why nothing here pretends otherwise.
 */

const CSRF = { 'x-arshia-csrf': '1' };
let app: FastifyInstance;
let ctx: any;
let close: () => Promise<void>;
let cookie: string;

beforeAll(async () => {
  const t = await makeApp();
  app = t.app;
  ctx = t.ctx;
  close = t.close;
  cookie = await login(app);
});
afterAll(async () => {
  await close?.();
});

const api = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, payload: payload as any, headers: { cookie, ...CSRF } });

const createUser = async (extra: Record<string, unknown> = {}) => {
  const r = await api('POST', '/api/admin/users', { username: 'speed_' + Math.random().toString(36).slice(2, 8), quotaGb: 10, days: 30, allowedSchemes: ['http'], ...extra });
  expect(r.statusCode).toBe(200);
  return JSON.parse(r.body);
};

describe('speed limits: storage and API', () => {
  it('defaults to unlimited (0 / 0) and stores separate down/up caps', async () => {
    const plain = await createUser();
    expect(plain.downloadMbps).toBe(0);
    expect(plain.uploadMbps).toBe(0);

    const capped = await createUser({ downloadMbps: 5, uploadMbps: 2 });
    expect(capped.downloadMbps).toBe(5);
    expect(capped.uploadMbps).toBe(2);

    const again = await api('GET', `/api/admin/users/${capped.id}`);
    expect(JSON.parse(again.body).downloadMbps).toBe(5);
    expect(JSON.parse(again.body).uploadMbps).toBe(2);
  });

  it('changes the caps on edit, independently, and 0 goes back to unlimited', async () => {
    const u = await createUser({ downloadMbps: 5, uploadMbps: 2 });
    const r1 = await api('PUT', `/api/admin/users/${u.id}`, { downloadMbps: 12 });
    expect(JSON.parse(r1.body).downloadMbps).toBe(12);
    expect(JSON.parse(r1.body).uploadMbps).toBe(2); // untouched
    const r2 = await api('PUT', `/api/admin/users/${u.id}`, { uploadMbps: 0 });
    expect(JSON.parse(r2.body).uploadMbps).toBe(0);
    expect(JSON.parse(r2.body).downloadMbps).toBe(12);
  });

  it('rejects a cap that is not a whole number of Mbps', async () => {
    const bad = await api('POST', '/api/admin/users', { username: 'speed_bad', quotaGb: 1, days: 1, downloadMbps: -3 });
    expect(bad.statusCode).toBe(400);
    const bad2 = await api('POST', '/api/admin/users', { username: 'speed_bad2', quotaGb: 1, days: 1, uploadMbps: 1.5 });
    expect(bad2.statusCode).toBe(400);
  });
});

describe('speed limits: the Sudoku core receives them per account', () => {
  const sudokuDir = () => path.join(ctx.config.dataDir, 'sudoku');
  const usersFile = () => path.join(sudokuDir(), 'users.json');
  const cfgFile = () => path.join(sudokuDir(), 'config.json');

  beforeAll(() => {
    // the master key pair normally comes from `sudoku -keygen`; seed it so the config can be written without
    // executing any binary (this environment must not run a proxy core at all)
    const su = ctx.core.sudoku as any;
    su.setState('masterPublicKey', ctx.box.encrypt('ab'.repeat(32)));
    su.setState('masterPrivateKey', ctx.box.encrypt('cd'.repeat(32)));
    fs.mkdirSync(sudokuDir(), { recursive: true, mode: 0o700 });
  });

  const seedAccount = (alias: string) => {
    const rows = fs.existsSync(usersFile()) ? JSON.parse(fs.readFileSync(usersFile(), 'utf8')) : [];
    if (!rows.some((r: any) => r.alias === alias)) {
      rows.push({ id: 'u_' + alias, alias, key: 'plain-key-for-test', bandwidth: [0, 0], data: 0, blocked: false, createdAt: Date.now(), expiresAt: 0 });
      fs.writeFileSync(usersFile(), JSON.stringify(rows, null, 2));
    }
  };

  const bandwidthOf = (alias: string): number[] => {
    const cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
    const u = cfg.users.find((x: any) => x.alias === alias);
    expect(u, `account ${alias} missing from the core config`).toBeTruthy();
    return u.bandwidth;
  };

  it('writes [download, upload] into the core config for the account', async () => {
    seedAccount('alice');
    await ctx.core.sudoku.syncUser({ username: 'alice', quotaBytes: 0, expireAt: null, allowed: true, canConnect: true, bandwidthUp: 2, bandwidthDown: 5 });
    expect(bandwidthOf('alice')).toEqual([5, 2]);
  });

  it('applies a new cap immediately (the change is detected and the config rewritten)', async () => {
    seedAccount('bob');
    await ctx.core.sudoku.syncUser({ username: 'bob', quotaBytes: 0, expireAt: null, allowed: true, canConnect: true, bandwidthUp: 1, bandwidthDown: 3 });
    expect(bandwidthOf('bob')).toEqual([3, 1]);
    await ctx.core.sudoku.syncUser({ username: 'bob', quotaBytes: 0, expireAt: null, allowed: true, canConnect: true, bandwidthUp: 0, bandwidthDown: 8 });
    expect(bandwidthOf('bob')).toEqual([8, 0]); // 0 = unlimited in the core
  });

  it('never wipes a limit when a periodic sync does not mention bandwidth', async () => {
    seedAccount('carol');
    await ctx.core.sudoku.syncUser({ username: 'carol', quotaBytes: 0, expireAt: null, allowed: true, canConnect: true, bandwidthUp: 4, bandwidthDown: 4 });
    expect(bandwidthOf('carol')).toEqual([4, 4]);
    // the periodic reconcile path passes no bandwidth at all
    await ctx.core.sudoku.syncUser({ username: 'carol', quotaBytes: 0, expireAt: null, allowed: true, canConnect: true });
    expect(bandwidthOf('carol')).toEqual([4, 4]);
  });
});
