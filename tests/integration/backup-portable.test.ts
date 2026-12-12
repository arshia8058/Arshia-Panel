import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from '../helpers/app.js';
import { applyPendingRestore, readRestoreResult, SNAPSHOT_FORMAT_VERSION } from '../../src/services/backup.js';

// A snapshot carries the database, the Sudoku users file, a manifest and checksums. Restore runs before the DB
// opens, validates everything, stages both files and rolls back on a failure.
describe('Portable snapshot and safe restore', () => {
  let app: any;
  let ctx: any;
  let dataDir: string;
  let snapId: number;
  let snapFile: string;

  const sha = (file: string) => {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
  };
  const freshDir = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `arshia-${name}-`));
  const marker = (dir: string, file: string, checksum: string) =>
    fs.writeFileSync(path.join(dir, 'restore-pending.json'), JSON.stringify({ file, at: Date.now(), checksum }), { mode: 0o600 });

  beforeAll(async () => {
    const r = await makeApp();
    app = r.app;
    ctx = r.ctx;
    dataDir = r.dataDir;
    // two accounts: a linked one and a standalone one, plus traffic and a suspension
    const linked = ctx.core.users.create({
      username: 'linked-user', allowedProtocols: ['sudoku', 'vless'], quotaBytes: 5 * 1024 ** 3, durationDays: 30,
      startOnFirstUse: false, resetPeriod: 'none', deviceLimit: 0, connLimitEnabled: false, note: 'linked note',
      allowedSchemes: [], allowedSecurities: [], allowedTransports: []
    });
    const suspended = ctx.core.users.create({
      username: 'suspended-user', allowedProtocols: ['vless'], quotaBytes: 2 * 1024 ** 3, durationDays: 30,
      startOnFirstUse: false, resetPeriod: 'none', deviceLimit: 0, connLimitEnabled: false, note: '',
      allowedSchemes: [], allowedSecurities: [], allowedTransports: []
    });
    ctx.core.users.setStatus(suspended.id, 'suspended');
    ctx.core.users.addTraffic([{ userId: linked.id, protocol: 'vless', up: 123456, down: 654321 }]);
    fs.mkdirSync(path.join(dataDir, 'sudoku'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'sudoku', 'users.json'), JSON.stringify([
      { id: 'su-linked', alias: 'linked-user', panelUserId: linked.id, origin: 'panel', key: 'aa'.repeat(64), bandwidth: [0, 0], data: 5, blocked: false, createdAt: 1, expiresAt: null },
      { id: 'su-standalone', alias: 'standalone-1', origin: 'standalone', panelUserId: null, key: 'bb'.repeat(64), bandwidth: [0, 0], data: 0, blocked: false, createdAt: 2, expiresAt: null }
    ], null, 2), { mode: 0o600 });
    const snap = ctx.snapshots.create('portable-test');
    snapId = snap.id;
    snapFile = snap.file;
    expect(snap.sudokuAccounts).toBe(2);
  }, 60000);

  afterAll(async () => {
    try { await app.close(); } catch { /* ignore */ }
  }, 60000);

  it('writes a manifest and the Sudoku sidecar with checksums', async () => {
    const base = path.join(dataDir, 'backups', snapFile);
    const manifest = JSON.parse(fs.readFileSync(`${base}.manifest.json`, 'utf8'));
    expect(manifest.format).toBe('arshia-snapshot');
    expect(manifest.version).toBe(SNAPSHOT_FORMAT_VERSION);
    expect(manifest.components).toEqual(['database', 'sudoku-users']);
    expect(manifest.sudokuUsers.accounts).toBe(2);
    expect(manifest.database.sha256).toBe(sha(base));
    expect(fs.existsSync(`${base}.sudoku-users.json`)).toBe(true);
    expect(manifest.sudokuUsers.sha256).toBe(sha(`${base}.sudoku-users.json`));
    const v = ctx.snapshots.verify(snapId);
    expect(v).toMatchObject({ ok: true, manifest: true, sudokuAccounts: 2 });
  }, 60000);

  it('restores the database and the Sudoku users into a clean directory', async () => {
    const dir = freshDir('restore-clean');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    for (const f of fs.readdirSync(path.join(dataDir, 'backups'))) {
      if (f.startsWith(snapFile)) fs.copyFileSync(path.join(dataDir, 'backups', f), path.join(dir, 'backups', f));
    }
    marker(dir, snapFile, sha(path.join(dataDir, 'backups', snapFile)));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(true);
    expect(res.sudoku).toBe('restored');

    const restored = await makeApp(dir);
    try {
      const users = restored.ctx.core.users.all();
      const linked = users.find((u: any) => u.username === 'linked-user')!;
      expect(linked).toBeTruthy();
      expect(linked.used).toBe(123456 + 654321);
      expect(linked.note).toBe('linked note');
      expect(users.find((u: any) => u.username === 'suspended-user')!.effectiveStatus).toBe('suspended');
      const sudoku = restored.ctx.core.sudoku.listUsers();
      expect(sudoku).toHaveLength(2);
      expect(sudoku.find((a: any) => a.id === 'su-linked')!.panelUserId).toBe(linked.id);
      expect(sudoku.find((a: any) => a.id === 'su-standalone')!.panelUserId).toBeNull();
      // configuration generation still works after the restore
      expect(await restored.ctx.core.configsFor(linked.id)).toBeDefined();
    } finally {
      await restored.close();
    }
  }, 90000);

  it('refuses a corrupted database and keeps the live data', async () => {
    const dir = freshDir('restore-corrupt');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'arshia-panel.db'), 'live database');
    for (const f of fs.readdirSync(path.join(dataDir, 'backups'))) {
      if (f.startsWith(snapFile)) fs.copyFileSync(path.join(dataDir, 'backups', f), path.join(dir, 'backups', f));
    }
    const bad = path.join(dir, 'backups', snapFile);
    const buf = fs.readFileSync(bad);
    buf[buf.length - 10] ^= 0xff;
    fs.writeFileSync(bad, buf);
    marker(dir, snapFile, sha(path.join(dataDir, 'backups', snapFile)));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/checksum/i);
    expect(fs.readFileSync(path.join(dir, 'arshia-panel.db'), 'utf8')).toBe('live database');
    expect(readRestoreResult(dir)!.ok).toBe(false);
  }, 60000);

  it('refuses a manifest whose Sudoku sidecar is missing', async () => {
    const dir = freshDir('restore-nosidecar');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'arshia-panel.db'), 'live database');
    for (const f of fs.readdirSync(path.join(dataDir, 'backups'))) {
      if (f.startsWith(snapFile) && !f.includes('.sudoku-users.json')) fs.copyFileSync(path.join(dataDir, 'backups', f), path.join(dir, 'backups', f));
    }
    marker(dir, snapFile, sha(path.join(dataDir, 'backups', snapFile)));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Sudoku users file/i);
    expect(fs.readFileSync(path.join(dir, 'arshia-panel.db'), 'utf8')).toBe('live database');
  }, 60000);

  it('restores an older snapshot without a manifest and keeps current Sudoku data', async () => {
    const dir = freshDir('restore-old');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sudoku'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sudoku', 'users.json'), JSON.stringify([{ id: 'current', alias: 'current', key: 'cc'.repeat(64) }]));
    // old snapshots are a database file only (no manifest, no sidecar)
    const dbOnly = path.join(dir, 'backups', `snapshot-${Date.now()}-old.db`);
    fs.copyFileSync(path.join(dataDir, 'backups', snapFile), dbOnly);
    marker(dir, path.basename(dbOnly), sha(dbOnly));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(true);
    expect(res.sudoku).toBe('not-in-backup');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'sudoku', 'users.json'), 'utf8'))[0].id).toBe('current');
  }, 60000);

  it('handles an interrupted restore marker without touching live data', async () => {
    const dir = freshDir('restore-interrupted');
    fs.writeFileSync(path.join(dir, 'arshia-panel.db'), 'live database');
    marker(dir, 'snapshot-2026-01-01-missing.db', '00'.repeat(32));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/missing/i);
    expect(fs.readFileSync(path.join(dir, 'arshia-panel.db'), 'utf8')).toBe('live database');
    expect(fs.existsSync(path.join(dir, 'restore-pending.json'))).toBe(false);
  }, 60000);

  it('rejects a snapshot that claims a newer format version', async () => {
    const dir = freshDir('restore-newer');
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    for (const f of fs.readdirSync(path.join(dataDir, 'backups'))) {
      if (f.startsWith(snapFile)) fs.copyFileSync(path.join(dataDir, 'backups', f), path.join(dir, 'backups', f));
    }
    const manifestFile = path.join(dir, 'backups', `${snapFile}.manifest.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.version = SNAPSHOT_FORMAT_VERSION + 1;
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    marker(dir, snapFile, sha(path.join(dataDir, 'backups', snapFile)));
    const res = applyPendingRestore(dir, path.join(dir, 'arshia-panel.db'))!;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/newer/i);
    expect(fs.existsSync(path.join(dir, 'arshia-panel.db'))).toBe(false);
  }, 60000);
});
