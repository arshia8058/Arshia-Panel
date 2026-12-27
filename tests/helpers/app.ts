import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { createContext, type AppContext } from '../../src/context.js';
import { buildApp } from '../../src/app.js';
import { SUDOKU_BIN, hasSudokuBin } from './sudoku-bin.js';
import type { FastifyInstance } from 'fastify';

export const ADMIN = { username: 'owner', password: 'Owner-Pass-123' };

/**
 * Integration and unit tests must never touch the network. The panel downloads the external Sudoku
 * core from a GitHub release into <dataDir>/bin/sudoku the first time a user is written (every user
 * carries the sudoku protocol by default, so createContext alone puts that download on the hot path
 * of tests/integration/operators.test.ts and friends). Where a sandbox blocks GitHub the download
 * hangs or fails, which used to stall the shared `beforeAll` past the test timeout and cascade into
 * unrelated failures.
 *
 * So seed the data dir with a core *before* createContext(): the real binary when SUDOKU_BIN (or
 * ./data/bin/sudoku) is set, otherwise a test-only stub that answers the panel's `-keygen` calls.
 * Tests that exercise real Sudoku behaviour stay gated on SUDOKU_BIN and run against the real core,
 * never the stub (see tests/helpers/sudoku-bin.ts).
 */
function seedSudokuBinary(dir: string): void {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const target = path.join(binDir, 'sudoku');
  if (fs.existsSync(target)) return;
  const source = hasSudokuBin() ? SUDOKU_BIN : path.join(process.cwd(), 'tests', 'helpers', 'sudoku-stub.mjs');
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o755);
}

export async function makeApp(dataDir?: string): Promise<{ app: FastifyInstance; ctx: AppContext; dataDir: string; close: () => Promise<void> }> {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-test-'));
  seedSudokuBinary(dir);
  process.env.ADMIN_USERNAME = ADMIN.username;
  process.env.ADMIN_PASSWORD = ADMIN.password;
  const config = loadConfig({ dataDir: dir, quiet: true, webDir: path.join(dir, 'no-web'), selfUpdate: false, dbDriver: (process.env.DB_DRIVER as any) || 'auto' });
  const ctx = await createContext(config);
  const app = await buildApp(ctx);
  await app.ready();
  ctx.core.publicPort = 3999;
  // Tests never run a real core, but config issuance is gated on the core actually running and MTProto
  // health on the gateway listening. Represent that healthy deployment explicitly; tests for the dead-core
  // behaviour flip these states themselves.
  (ctx.core.xray as any).state = 'running';
  // (binary stays null: no core binary exists in tests, so version-gated profile logic and the
  // benchmark's "no binary" refusal keep their previous test-env behaviour)
  ctx.core.mtproto.startedAt = Date.now();
  ctx.core.mtproto.dcReachable = true;
  ctx.core.mtproto.dcCheckedAt = Date.now();
  (ctx.core.xray as any).lastRunningAt = Date.now();
  (ctx.core as any).gateway = { activeTunnels: () => 0, rate: () => ({ up: 0, down: 0 }), bytesIn: 0, bytesOut: 0, perProtocol: new Map() };
  // Applying a config would spawn the (fake) binary; the test double applies instantly and stays running.
  (ctx.core.xray as any).apply = async () => { (ctx.core.xray as any).state = 'running'; };
  ctx.publicUrl.set({ origin: 'http://203.0.113.10:3999', panelUrl: 'http://203.0.113.10:3999/', apiBaseUrl: '', source: 'FORCE_HOST' } as any);
  return { app, ctx, dataDir: dir, close: async () => { await app.close(); await ctx.close(); } };
}

export async function login(app: FastifyInstance, u = ADMIN.username, p = ADMIN.password, totp?: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-arshia-csrf': '1' }, payload: { username: u, password: p, ...(totp ? { totp } : {}) } });
  if (r.statusCode !== 200) throw new Error(`login ${r.statusCode} ${r.body}`);
  return String(r.headers['set-cookie']).split(';')[0];
}

export function api(app: FastifyInstance, cookie: string) {
  return async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method: method as any, url, headers: { cookie, 'x-arshia-csrf': '1' }, payload: payload as any });
    let json: any = null;
    try {
      json = JSON.parse(r.body);
    } catch {
      /* not json */
    }
    return { status: r.statusCode, json, body: r.body, headers: r.headers };
  };
}
