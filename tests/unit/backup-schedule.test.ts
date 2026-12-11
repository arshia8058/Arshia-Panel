import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/db/database.js';
import { SnapshotService } from '../../src/services/backup.js';
import { BackupScheduleService } from '../../src/services/backup-schedule.js';

const HOUR = 3_600_000;

async function setup() {
  // sql.js can only copy a database that lives on disk, which is what SnapshotService writes
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-backup-schedule-'));
  const db = await openDatabase(path.join(dir, 'arshia-panel.db'), { driver: 'sqljs' });
  const snapshots = new SnapshotService(db, dir, path.join(dir, 'arshia-panel.db'));
  const state = new Map<string, string>();
  const clock = { t: Date.UTC(2026, 0, 1, 12) };
  const svc = new BackupScheduleService({
    snapshots,
    store: { getState: (k) => state.get(k) ?? null, setState: (k, v) => void state.set(k, v) },
    log: () => undefined,
    now: () => clock.t
  });
  return { db, dir, snapshots, svc, clock, state };
}

const scheduled = (db: any) => db.prepare("SELECT * FROM backups WHERE kind = 'scheduled' ORDER BY id").all() as any[];

describe('scheduled backups', () => {
  it('is off by default and creates nothing', async () => {
    const { db, svc } = await setup();
    expect(svc.status()).toMatchObject({ enabled: false, everyHours: 24, keep: 7, lastRunAt: null, nextRunAt: null, due: false });
    expect(svc.runIfDue()).toBeNull();
    expect(scheduled(db)).toEqual([]);
  });

  it('creates one scheduled snapshot when due, then waits for the interval', async () => {
    const { db, svc, clock } = await setup();
    svc.save({ enabled: true, everyHours: 24, keep: 7 });
    clock.t += 1000;
    expect(svc.runIfDue()).not.toBeNull();
    expect(scheduled(db)).toHaveLength(1);
    expect(scheduled(db)[0].kind).toBe('scheduled');
    expect(svc.status()).toMatchObject({ lastRunAt: clock.t, due: false });

    clock.t += 23 * HOUR;
    expect(svc.runIfDue()).toBeNull();
    clock.t += HOUR;
    expect(svc.runIfDue()).not.toBeNull();
    expect(scheduled(db)).toHaveLength(2);
  });

  it('keeps the newest N scheduled snapshots and never deletes the manual ones', async () => {
    const { db, svc, snapshots, clock } = await setup();
    snapshots.create('manual one');
    snapshots.create('manual two');
    svc.save({ enabled: true, everyHours: 1, keep: 2 });
    for (let i = 0; i < 4; i++) {
      clock.t += HOUR + 1;
      expect(svc.runIfDue()).not.toBeNull();
    }
    expect(scheduled(db)).toHaveLength(2);
    expect((db.prepare("SELECT COUNT(*) c FROM backups WHERE kind = 'snapshot'").get() as any).c).toBe(2);
    expect(svc.prune(3)).toBe(0);
  });

  it('records a failure, keeps the previous run time and retries after 30 minutes', async () => {
    const { db, svc, snapshots, clock } = await setup();
    svc.save({ enabled: true, everyHours: 1, keep: 3 });
    clock.t += 1000;
    svc.runIfDue();
    const okRun = svc.status().lastRunAt;

    clock.t += HOUR + 1;
    const realCreate = snapshots.create.bind(snapshots);
    (snapshots as any).create = () => {
      throw new Error('disk full');
    };
    expect(svc.runIfDue()).toBeNull();
    expect(svc.status()).toMatchObject({ lastError: 'disk full', lastRunAt: okRun, due: true });

    (snapshots as any).create = realCreate;
    expect(svc.runIfDue()).toBeNull(); // retry delay still holds
    clock.t += 30 * 60_000;
    expect(svc.runIfDue()).not.toBeNull();
    expect(svc.status().lastError).toBeNull();
    expect(scheduled(db)).toHaveLength(2);
  });

  it('rejects an out-of-range schedule value instead of storing it', async () => {
    const { svc } = await setup();
    expect(() => svc.save({ everyHours: 0 })).toThrow();
    expect(svc.status().everyHours).toBe(24);
  });
});
