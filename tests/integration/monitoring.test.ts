import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

/** The monitoring endpoints must return measured values with an explicit scope/status — never a guess. */
let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => t.close());

describe('container resources endpoint', () => {
  it('reports memory/cpu/disk with a scope and no invented limits', async () => {
    await t.ctx.sysinfo.refreshBreakdown(t.ctx.config.dataDir, Date.now(), true);
    const r = await call('GET', '/api/admin/system/resources');
    expect(r.status).toBe(200);
    const m = r.json.memory;
    const c = r.json.cpu;
    const d = r.json.disk;
    expect(m.total).toBeGreaterThan(0);
    expect(['container', 'host']).toContain(m.scope);
    expect(['set', 'unlimited', 'unknown']).toContain(m.limitStatus);
    if (m.limitStatus === 'set') expect(m.limit).toBeGreaterThan(0);
    expect(m.used).toBeGreaterThanOrEqual(0);
    expect(m.used).toBeLessThanOrEqual(m.total);
    expect(c.effective).toBeGreaterThan(0);
    expect(['container', 'host']).toContain(c.scope);
    expect(d.path).toBe(t.ctx.config.dataDir);
    expect(d.total).toBeGreaterThan(0);
    expect(d.used).toBeGreaterThanOrEqual(0);
    // the breakdown is measured (the data dir always exists and holds the database)
    expect(d.breakdown.some((b: any) => b.label === 'data' && b.bytes > 0)).toBe(true);
    expect(r.json.container.hostname).toBeTruthy();
    expect(r.json.container.kernel).toBeTruthy();
    expect(r.json.panel.rss).toBeGreaterThan(0);
  });

  it('every reported limit carries its source (cgroup file) — nothing hardcoded', async () => {
    const r = await call('GET', '/api/admin/system/resources');
    for (const l of r.json.container.limits) {
      expect(typeof l.name).toBe('string');
      expect(typeof l.value).toBe('string');
      expect(l.source).toMatch(/cgroup/);
    }
  });
});

describe('ports endpoint', () => {
  it('lists only LISTEN TCP sockets and unconnected UDP sockets, with an honest reach status', async () => {
    const r = await call('GET', '/api/admin/ports');
    expect(r.status).toBe(200);
    const allowed = ['external_confirmed', 'external_failed', 'unverified', 'uncheckable'];
    for (const p of [...r.json.listening, ...r.json.udp]) {
      expect(allowed).toContain(p.reach);
      expect(p.port).toBeGreaterThan(0);
      expect(p.port).toBeLessThan(65536);
      expect(['tcp', 'udp']).toContain(p.protocol);
    }
    expect(r.json.listening.every((p: any) => p.protocol === 'tcp')).toBe(true);
    expect(r.json.udp.every((p: any) => p.protocol === 'udp')).toBe(true);
    // without an external checker nothing may be claimed as confirmed from the internet
    if (!r.json.checkerConfigured) expect(r.json.listening.some((p: any) => p.reach === 'external_confirmed')).toBe(false);
    expect(r.json.notes.join(' ')).toMatch(/UDP inbound reachability/);
  });

  it('a loopback-only socket is never reported as reachable', async () => {
    const r = await call('GET', '/api/admin/ports');
    const loop = r.json.listening.filter((p: any) => p.address === '127.0.0.1' || p.address === '::1');
    expect(loop.every((p: any) => p.reach === 'uncheckable')).toBe(true);
  });
});