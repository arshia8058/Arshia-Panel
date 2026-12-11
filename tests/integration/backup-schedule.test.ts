import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app, ADMIN.username, ADMIN.password));
});
afterAll(async () => {
  await t.close();
});

describe('scheduled backup API', () => {
  it('is off by default and reports the next run', async () => {
    const r = await call('GET', '/api/admin/backup/schedule');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enabled: false, everyHours: 24, keep: 7, lastRunAt: null, nextRunAt: null, latest: null });
  });

  it('stores the schedule and returns the next run time', async () => {
    const r = await call('PUT', '/api/admin/backup/schedule', { enabled: true, everyHours: 6, keep: 3 });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enabled: true, everyHours: 6, keep: 3, due: true });
    expect(typeof r.json.nextRunAt).toBe('number');
    const again = await call('GET', '/api/admin/backup/schedule');
    expect(again.json).toMatchObject({ enabled: true, everyHours: 6, keep: 3 });
  });

  it('refuses values outside the allowed range', async () => {
    expect((await call('PUT', '/api/admin/backup/schedule', { everyHours: 0 })).status).toBe(400);
    expect((await call('PUT', '/api/admin/backup/schedule', { keep: 0 })).status).toBe(400);
  });
});

describe('system health API', () => {
  it('returns measured checks and the selected window', async () => {
    const r = await call('GET', '/api/admin/system?hours=168');
    expect(r.status).toBe(200);
    expect(r.json.healthWindow.hours).toBe(168);
    expect(r.json.healthWindow.bucketMs).toBeGreaterThan(60_000);
    expect(r.json.checks.map((c: any) => c.id)).toEqual(['memory', 'disk', 'xray', 'mtproto', 'errors', 'backup']);
    expect(['ok', 'warn', 'bad']).toContain(r.json.healthStatus);
    expect(r.json.backup).toMatchObject({ enabled: true, everyHours: 6, keep: 3 });
  });

  it('defaults to 24 hours and clamps the window', async () => {
    expect((await call('GET', '/api/admin/system')).json.healthWindow).toMatchObject({ hours: 24, bucketMs: 60_000 });
    expect((await call('GET', '/api/admin/system?hours=9999')).json.healthWindow.hours).toBe(168);
    expect((await call('GET', '/api/admin/system?hours=abc')).json.healthWindow.hours).toBe(24);
  });
});
