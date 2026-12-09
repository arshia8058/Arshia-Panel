import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp, login, api } from '../helpers/app.js';
import { can, ROLES } from '../../src/security/rbac.js';

/** Every admin route, read from the source with the permission its guard names (so a new route is covered automatically). */
function routes(): Array<{ method: string; url: string; perm: string }> {
  const out: Array<{ method: string; url: string; perm: string }> = [];
  const src = fs.readFileSync('src/admin/routes.ts', 'utf8');
  for (const m of src.matchAll(/\.(get|post|put|delete)\('(\/api\/admin\/[^']+)',\s*\{[^}]*?perm\('([a-z.]+)'\)/g)) out.push({ method: m[1].toUpperCase(), url: m[2], perm: m[3] });
  const up = fs.readFileSync('src/admin/update.ts', 'utf8');
  for (const m of up.matchAll(/scope\.(get|post|put|delete)\('(\/api\/admin\/update\/[^']+)'/g)) out.push({ method: m[1].toUpperCase(), url: m[2], perm: 'system.manage' });
  return out.map((r) => ({ ...r, url: r.url.replace(':id', '999999').replace(':name', 'xray').replace(':section', 'general').replace(':op', 'vacuum') }));
}

describe('authorization matrix: every admin route × every role', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const clients: Record<string, ReturnType<typeof api>> = {};
  beforeAll(async () => {
    t = await makeApp();
    const owner = api(t.app, await login(t.app));
    clients.owner = owner;
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      const configLimit = role === 'operator' ? 100 : undefined;
      expect((await owner('POST', '/api/admin/admins', { username: `${role}1`, password: `${role}-Pass-123`, role, ...(configLimit !== undefined ? { configLimit } : {}) })).status).toBe(200);
      clients[role] = api(t.app, await login(t.app, `${role}1`, `${role}-Pass-123`));
    }
  });
  afterAll(async () => t?.close());

  it('found the routes', () => {
    expect(routes().length).toBeGreaterThan(60);
  });

  it('a role without the permission gets 403 on every route; with it, GETs never 403', async () => {
    const bad: string[] = [];
    for (const r of routes()) {
      for (const role of ROLES) {
        const allowed = can(role, r.perm as any);
        if (allowed && r.method !== 'GET') continue; // do not run real actions (restart, restore …) here
        const res = await clients[role](r.method, r.url, r.method === 'GET' ? undefined : {});
        if (!allowed && res.status !== 403) bad.push(`${role} ${r.method} ${r.url} → ${res.status} (needs ${r.perm})`);
        if (allowed && (res.status === 403 || res.status === 401)) bad.push(`${role} ${r.method} ${r.url} → ${res.status} (has ${r.perm})`);
      }
    }
    expect(bad).toEqual([]);
  }, 60_000);

  it('no session → 401 on every route; a cross-site Origin or a missing CSRF header → 403', async () => {
    const bad: string[] = [];
    for (const r of routes()) {
      const res = await t.app.inject({ method: r.method as any, url: r.url, headers: { 'x-arshia-csrf': '1' }, payload: r.method === 'GET' ? undefined : {} });
      if (res.statusCode !== 401) bad.push(`${r.method} ${r.url} → ${res.statusCode}`);
    }
    expect(bad).toEqual([]);
    const cookie = (clients.owner as any) && (await login(t.app));
    const evil = await t.app.inject({ method: 'POST', url: '/api/admin/notifications/read', headers: { cookie, 'x-arshia-csrf': '1', origin: 'https://evil.example.org' }, payload: {} });
    expect(evil.statusCode).toBe(403);
    const noHeader = await t.app.inject({ method: 'POST', url: '/api/admin/notifications/read', headers: { cookie }, payload: {} });
    expect(noHeader.statusCode).toBe(403);
  }, 60_000);
});
