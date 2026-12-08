import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { createContext, type AppContext } from '../../src/context.js';
import { buildApp } from '../../src/app.js';
import type { FastifyInstance } from 'fastify';

export const ADMIN = { username: 'owner', password: 'Owner-Pass-123' };

export async function makeApp(dataDir?: string): Promise<{ app: FastifyInstance; ctx: AppContext; dataDir: string; close: () => Promise<void> }> {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-test-'));
  process.env.ADMIN_USERNAME = ADMIN.username;
  process.env.ADMIN_PASSWORD = ADMIN.password;
  const config = loadConfig({ dataDir: dir, quiet: true, webDir: path.join(dir, 'no-web'), selfUpdate: false, dbDriver: (process.env.DB_DRIVER as any) || 'auto' });
  const ctx = await createContext(config);
  const app = await buildApp(ctx);
  await app.ready();
  ctx.core.publicPort = 3999;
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
