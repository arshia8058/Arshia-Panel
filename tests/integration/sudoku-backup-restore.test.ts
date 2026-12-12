import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, login, makeApp } from '../helpers/app.js';

const PROJECT_BIN = '/workspace/chats/c68a7ef8ac97ceb574150fb0/data/bin/sudoku';

describe('Sudoku backup/restore (temp data dir)', () => {
  let dataDir: string;
  let first: Awaited<ReturnType<typeof makeApp>>;
  let second: Awaited<ReturnType<typeof makeApp>> | null = null;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-sudoku-backup-'));
    first = await makeApp(dataDir);
    call = api(first.app, await login(first.app, ADMIN.username, ADMIN.password));
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (!fs.existsSync(path.join(binDir, 'sudoku'))) {
      fs.copyFileSync(PROJECT_BIN, path.join(binDir, 'sudoku'));
      fs.chmodSync(path.join(binDir, 'sudoku'), 0o755);
    }
    const s = first.ctx.core.sudoku;
    s.setPort(39765);
    s.setControllerPort(39766);
    await s.ensureKeys();
    await s.start();
  }, 90000);

  afterAll(async () => {
    try { await second?.close(); } catch { /* ignore */ }
    try { await first?.close(); } catch { /* ignore */ }
  }, 90000);

  it('creates a verified snapshot containing Sudoku users', async () => {
    await first.ctx.core.sudoku.createUser({ alias: 'backup-user', data: 2 });
    const snap = await call('POST', '/api/admin/backup/snapshots', { note: 'sudoku-backup' });
    expect(snap.status).toBe(200);
    const sidecar = path.join(dataDir, 'backups', `${snap.json.file}.sudoku-users.json`);
    expect(fs.existsSync(sidecar)).toBe(true);
    const v = await call('GET', `/api/admin/backup/snapshots/${snap.json.id}/verify`);
    expect(v.status).toBe(200);
    expect(v.json.ok).toBe(true);
  }, 60000);

  it('restores Sudoku users after reopen', async () => {
    const snaps = await call('GET', '/api/admin/backup/snapshots');
    const snap = snaps.json.items.find((s: any) => s.note === 'sudoku-backup');
    expect(snap).toBeTruthy();

    await first.ctx.core.sudoku.createUser({ alias: 'after-snapshot-user', data: 1 });
    expect(first.ctx.core.sudoku.listUsers().map((u: any) => u.alias)).toContain('after-snapshot-user');

    const sched = await call('POST', `/api/admin/backup/snapshots/${snap.id}/restore`, { confirm: true });
    expect(sched.status).toBe(200);

    await first.close();
    first = null as any;

    second = await makeApp(dataDir);
    const aliases = second.ctx.core.sudoku.listUsers().map((u: any) => u.alias);
    expect(aliases).toContain('backup-user');
    expect(aliases).not.toContain('after-snapshot-user');
    await second.close();
    second = null;
  }, 90000);

  it('does not restore when the Sudoku sidecar is invalid', async () => {
    const third = await makeApp(dataDir);
    const call3 = api(third.app, await login(third.app, ADMIN.username, ADMIN.password));
    const s = await call3('POST', '/api/admin/backup/snapshots', { note: 'bad-sidecar' });
    expect(s.status).toBe(200);
    const sidecar = path.join(dataDir, 'backups', `${s.json.file}.sudoku-users.json`);
    fs.writeFileSync(sidecar, '{not json', { mode: 0o600 });

    const sched = await call3('POST', `/api/admin/backup/snapshots/${s.json.id}/restore`, { confirm: true });
    // a corrupted sidecar is refused immediately, not at boot
    expect(sched.status).toBe(409);
    expect(String(sched.json.error ?? sched.json.message ?? '')).toMatch(/JSON|checksum/i);
    expect(fs.existsSync(path.join(dataDir, 'restore-pending.json'))).toBe(false);
    await third.close();
    // the app still starts and the live Sudoku data is unchanged
    const again = await makeApp(dataDir);
    try {
      expect(again.ctx.core.sudoku.listUsers().map((u: any) => u.alias)).toContain('backup-user');
    } finally {
      await again.close();
    }
  }, 60000);
});
