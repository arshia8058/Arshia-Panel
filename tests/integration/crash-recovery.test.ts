import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';
import { readRestoreResult } from '../../src/services/backup.js';

describe('crash recovery (temp data dir)', () => {
  let dataDir: string;
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-crash-'));
    first = await makeApp(dataDir);
    call = api(first.app, await login(first.app, ADMIN.username, ADMIN.password));
  }, 30000);

  afterAll(async () => {
    try { await second?.close(); } catch { /* ignore */ }
    try { await first?.close(); } catch { /* ignore */ }
  }, 30000);

  it('restores database after a scheduled restore and reopen', async () => {
    const snap = await call('POST', '/api/admin/backup/snapshots', { note: 'crash-recovery' });
    expect(snap.status).toBe(200);
    const created = await call('POST', '/api/admin/users', {
      username: 'crashprobe',
      quotaGb: 1,
      days: 1,
      allowedProtocols: ['vless']
    });
    expect(created.status).toBe(200);
    const sched = await call('POST', `/api/admin/backup/snapshots/${snap.json.id}/restore`, { confirm: true });
    expect(sched.status).toBe(200);

    await first.close();
    first = null as any;
    second = await makeApp(dataDir);
    const call2 = api(second.app, await login(second.app, ADMIN.username, ADMIN.password));
    const after = await call2('GET', '/api/admin/users?search=crashprobe');
    expect(after.json.items.some((u: any) => u.username === 'crashprobe')).toBe(false);
  }, 60000);

  it('does not schedule restore for an invalid snapshot', async () => {
    const tmp = await makeApp(dataDir);
    const tmpCall = api(tmp.app, await login(tmp.app, ADMIN.username, ADMIN.password));
    const snap = await tmpCall('POST', '/api/admin/backup/snapshots', { note: 'bad-snapshot' });
    expect(snap.status).toBe(200);
    const file = path.join(dataDir, 'backups', snap.json.file);
    fs.writeFileSync(file, 'not a database');
    const sched = await tmpCall('POST', `/api/admin/backup/snapshots/${snap.json.id}/restore`, { confirm: true });
    expect(sched.status).not.toBe(200);
    await tmp.close();
  }, 30000);

  it('starts with a stale restore marker, records the failure and removes it', async () => {
    fs.writeFileSync(path.join(dataDir, 'restore-pending.json'), JSON.stringify({ file: 'snapshot-missing.db' }));
    const opened = await makeApp(dataDir);
    try {
      // a bad marker must not stop the panel: the live database stays open and the failure is reported
      expect(fs.existsSync(path.join(dataDir, 'restore-pending.json'))).toBe(false);
      const res = readRestoreResult(dataDir)!;
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/missing/i);
      // the restored database is open and usable: admin login still works
      await expect(login(opened.app)).resolves.toContain('ar_session=');
    } finally {
      await opened.close();
    }
  }, 30000);
});
