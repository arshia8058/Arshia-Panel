import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

describe('backup snapshot restore (temp data dir)', () => {
  let dataDir: string;
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-backup-restore-'));
    first = await makeApp(dataDir);
    call = api(first.app, await login(first.app, ADMIN.username, ADMIN.password));
  }, 30000);

  afterAll(async () => {
    try { await second?.close(); } catch { /* ignore */ }
    try { await first?.close(); } catch { /* ignore */ }
  }, 30000);

  it('creates and verifies a snapshot', async () => {
    const r = await call('POST', '/api/admin/backup/snapshots', { note: 'restore-test' });
    expect(r.status).toBe(200);
    expect(typeof r.json.id).toBe('number');
    const v = await call('GET', `/api/admin/backup/snapshots/${r.json.id}/verify`);
    expect(v.status).toBe(200);
    expect(v.json.ok).toBe(true);
  }, 30000);

  it('restores the pre-snapshot state after reopening the panel', async () => {
    const snap = await call('POST', '/api/admin/backup/snapshots', { note: 'restore-test-2' });
    expect(snap.status).toBe(200);
    const snapId = snap.json.id;

    // mutate state after the snapshot
    const created = await call('POST', '/api/admin/users', {
      username: 'restoreprobe',
      quotaGb: 1,
      days: 1,
      allowedProtocols: ['vless']
    });
    expect(created.status).toBe(200);

    const before = await call('GET', '/api/admin/users?search=restoreprobe');
    expect(before.json.items.some((u: any) => u.username === 'restoreprobe')).toBe(true);

    const sched = await call('POST', `/api/admin/backup/snapshots/${snapId}/restore`, { confirm: true });
    expect(sched.status).toBe(200);

    await first.close();
    first = null as any;

    second = await makeApp(dataDir);
    const call2 = api(second.app, await login(second.app, ADMIN.username, ADMIN.password));
    const after = await call2('GET', '/api/admin/users?search=restoreprobe');
    expect(after.json.items.some((u: any) => u.username === 'restoreprobe')).toBe(false);
  }, 60000);
});
