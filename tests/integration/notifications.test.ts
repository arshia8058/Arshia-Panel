import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

let t: Awaited<ReturnType<typeof makeApp>>;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  t = await makeApp();
  call = api(t.app, await login(t.app));
});
afterAll(async () => t.close());

describe('notifications', () => {
  it('filters by level and marks a single item as read', async () => {
    const tag = Date.now();
    t.ctx.notifications.add('warn', 'test.warn', `Warn ${tag}`, 'body', `test-warn-${tag}`);
    t.ctx.notifications.add('error', 'test.error', `Error ${tag}`, 'body', `test-error-${tag}`);

    const all = await call('GET', '/api/admin/notifications?limit=200');
    expect(all.status).toBe(200);
    const id = all.json.items.find((n: any) => n.title === `Warn ${tag}`).id;

    const warn = await call('GET', '/api/admin/notifications?level=warn&limit=200');
    expect(warn.json.items.length).toBeGreaterThan(0);
    expect(warn.json.items.every((n: any) => n.level === 'warn')).toBe(true);
    expect(warn.json.items.some((n: any) => n.id === id)).toBe(true);

    const r = await call('POST', `/api/admin/notifications/${id}/read`);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    // already read: second call changes nothing
    expect((await call('POST', `/api/admin/notifications/${id}/read`)).json.ok).toBe(false);

    const after = await call('GET', '/api/admin/notifications?limit=200');
    expect(after.json.items.find((n: any) => n.id === id).read_at).toBeTruthy();

    expect((await call('GET', '/api/admin/notifications?level=bad')).status).toBe(400);
  });
});
