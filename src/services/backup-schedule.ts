import { z } from 'zod';
import type { SnapshotService } from './backup.js';

/**
 * Scheduled full database snapshots.
 *
 * The schedule is off by default and stored in the settings key/value store. A tick every five minutes creates one
 * snapshot when the interval has passed (measured from the last successful run, so a restart does not skip or repeat
 * a run), then removes scheduled snapshots beyond the retention count. Snapshots created by the admin are never
 * removed here. A failed run is recorded and retried after 30 minutes, not on every tick.
 */
export const backupScheduleSchema = z.object({
  enabled: z.boolean().default(false),
  everyHours: z.number().int().min(1).max(720).default(24),
  /** How many scheduled snapshots to keep (manual snapshots are not counted). */
  keep: z.number().int().min(1).max(100).default(7)
});
export type BackupSchedule = z.infer<typeof backupScheduleSchema>;

export interface BackupScheduleStatus extends BackupSchedule {
  lastRunAt: number | null;
  lastError: string | null;
  nextRunAt: number | null;
  due: boolean;
  latest: { id: number; file: string; ts: number; size: number } | null;
}

const KEY = 'backupSchedule';
const LAST_RUN = 'backupScheduleLastRun';
const LAST_ERROR = 'backupScheduleLastError';
const TICK_MS = 5 * 60_000;
const RETRY_AFTER_FAILURE_MS = 30 * 60_000;

export interface BackupScheduleDeps {
  snapshots: SnapshotService;
  store: { getState(key: string): string | null; setState(key: string, value: string): void };
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  notify?(level: 'info' | 'warn' | 'error', title: string, body: string): void;
  now?(): number;
}

export class BackupScheduleService {
  private timer: NodeJS.Timeout | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private failedAt = 0;

  constructor(private readonly d: BackupScheduleDeps) {}

  config(): BackupSchedule {
    try {
      const raw = this.d.store.getState(KEY);
      if (raw) return backupScheduleSchema.parse(JSON.parse(raw));
    } catch {
      /* a corrupt value falls back to the safe default (off) */
    }
    return backupScheduleSchema.parse({});
  }

  save(patch: Partial<BackupSchedule>): BackupScheduleStatus {
    const next = backupScheduleSchema.parse({ ...this.config(), ...patch });
    this.d.store.setState(KEY, JSON.stringify(next));
    return this.status();
  }

  status(): BackupScheduleStatus {
    const c = this.config();
    const now = this.now();
    const lastRunAt = this.lastRunAt();
    // no successful run yet: due at once; otherwise the interval is counted from the last run, so a restart neither
    // skips a run nor repeats one
    const nextRunAt = !c.enabled ? null : lastRunAt == null ? now : lastRunAt + c.everyHours * 3_600_000;
    const scheduled = this.d.snapshots.list().filter((s: any) => s.kind === 'scheduled');
    const latest = scheduled[0] ?? null;
    return {
      ...c,
      lastRunAt,
      lastError: this.d.store.getState(LAST_ERROR) || null,
      nextRunAt,
      due: nextRunAt != null && now >= nextRunAt,
      latest: latest ? { id: latest.id, file: latest.file, ts: latest.ts, size: latest.size } : null
    };
  }

  /** Creates a snapshot only when the interval has passed. Returns null when it is not due (or the retry delay holds). */
  runIfDue(): { id: number; file: string; size: number } | null {
    if (!this.status().due) return null;
    if (this.failedAt && this.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return null;
    return this.run();
  }

  private run(): { id: number; file: string; size: number } | null {
    try {
      const r = this.d.snapshots.create('scheduled', 'scheduled');
      this.d.store.setState(LAST_RUN, String(this.now()));
      this.d.store.setState(LAST_ERROR, '');
      this.failedAt = 0;
      const purged = this.prune(this.config().keep);
      this.d.log('info', `scheduled snapshot ${r.file} created (${purged} old scheduled snapshot(s) removed)`);
      return r;
    } catch (e) {
      const msg = (e as Error).message;
      this.failedAt = this.now();
      this.d.store.setState(LAST_ERROR, msg);
      this.d.log('error', `scheduled snapshot failed: ${msg}`);
      this.d.notify?.('error', 'Scheduled backup failed', msg);
      return null;
    }
  }

  /** Keeps the newest `keep` scheduled snapshots. Admin-created snapshots are not touched. */
  prune(keep: number): number {
    const auto = this.d.snapshots.list().filter((s: any) => s.kind === 'scheduled');
    let purged = 0;
    for (const s of auto.slice(Math.max(1, keep))) {
      try {
        this.d.snapshots.delete(s.id);
        purged++;
      } catch {
        /* a row whose file is already gone can stay; the next tick tries again */
      }
    }
    return purged;
  }

  start(): void {
    if (this.timer || this.initialTimer) return;
    // writing a snapshot is synchronous, so two ticks cannot overlap; give startup a minute, then check every five
    const tick = () => {
      // a scheduled-backup tick must never take the panel down (e.g. DB closed during shutdown)
      try {
        this.runIfDue();
      } catch (e) {
        try { this.d.log('error', `scheduled snapshot tick failed: ${(e as Error).message}`); } catch { /* shutting down */ }
      }
    };
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      tick();
    }, 60_000);
    this.initialTimer.unref();
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  private lastRunAt(): number | null {
    const v = Number(this.d.store.getState(LAST_RUN));
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }
}
