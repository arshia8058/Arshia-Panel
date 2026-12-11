import type { DB } from '../db/database.js';
import { redact } from './logging.js';

export class ActivityService {
  constructor(private readonly db: DB) {}
  log(actorType: 'admin' | 'system' | 'bot' | 'public', actor: string, action: string, target?: string | null, details?: unknown, ip?: string | null) {
    const d = details === undefined ? null : redact(typeof details === 'string' ? details : JSON.stringify(details)).slice(0, 4000);
    this.db.prepare('INSERT INTO activity_logs(ts, actor_type, actor, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)').run(Date.now(), actorType, actor.slice(0, 80), action, target ?? null, d, ip ?? null);
  }
  list(o: { page: number; pageSize: number; action?: string; actor?: string; target?: string }) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.action) {
      where.push('action LIKE ?');
      args.push(`${o.action}%`);
    }
    if (o.actor) {
      where.push('actor = ?');
      args.push(o.actor);
    }
    if (o.target) {
      where.push('target = ?');
      args.push(o.target);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM activity_logs ${w}`).get(...args) as { c: number }).c;
    const items = this.db.prepare(`SELECT * FROM activity_logs ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, o.pageSize, (o.page - 1) * o.pageSize);
    return { items, total };
  }
  prune(days: number) {
    return this.db.prepare('DELETE FROM activity_logs WHERE ts < ?').run(Date.now() - days * 86_400_000).changes;
  }
}

export type NotificationLevel = 'info' | 'warn' | 'error';
export class NotificationService {
  private listeners: Array<(n: { level: NotificationLevel; kind: string; title: string; body: string }) => boolean | Promise<boolean>> = [];
  private processing = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly db: DB) {}
  onNotify(fn: (n: { level: NotificationLevel; kind: string; title: string; body: string }) => boolean | Promise<boolean>) {
    this.listeners.push(fn);
  }
  /** Starts the durable queue worker and recovers interrupted rows. */
  start() {
    try { this.db.prepare("UPDATE notifications SET status = 'pending', next_attempt_at = 0, processing_started_at = NULL WHERE status = 'sending'").run(); } catch { /* ignore */ }
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.processQueue().catch(() => undefined), 15_000);
    this.timer.unref();
    void this.processQueue().catch(() => undefined);
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  /** Adds a notification to the durable queue. Returns false when deduped or invalid. */
  add(level: NotificationLevel, kind: string, title: string, body = '', dedupeKey?: string, dedupeMs = 86_400_000): boolean {
    const key = dedupeKey ?? null;
    if (key) {
      try {
        const r = this.db.prepare('SELECT id FROM notifications WHERE (dedupe_key = ? OR event_key = ?) AND ts > ?').get(key, key, Date.now() - dedupeMs);
        if (r) return false;
      } catch { /* ignore */ }
    }
    try {
      this.db.prepare('INSERT INTO notifications(ts, level, kind, title, body, dedupe_key, event_key, status, attempts, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        Date.now(), level, kind, redact(title).slice(0, 200), redact(body).slice(0, 2000), key, key, 'pending', 0, Date.now()
      );
    } catch {
      return false;
    }
    void this.processQueue().catch(() => undefined);
    return true;
  }
  async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      const now = Date.now();
      // recover stale sending rows
      try { this.db.prepare("UPDATE notifications SET status = 'pending', next_attempt_at = ?, processing_started_at = NULL WHERE status = 'sending' AND processing_started_at IS NOT NULL AND processing_started_at < ?").run(now, now - 120_000); } catch { /* ignore */ }
      const rows = this.db.prepare("SELECT * FROM notifications WHERE status IN ('pending','failed') AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id ASC LIMIT 20").all(now) as any[];
      for (const row of rows) {
        const claimed = this.db.prepare("UPDATE notifications SET status = 'sending', processing_started_at = ?, attempts = attempts + 1 WHERE id = ? AND status IN ('pending','failed')").run(now, row.id);
        if (claimed.changes === 0) continue;
        const updated = this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(row.id) as any;
        let ok = this.listeners.length === 0 ? true : true;
        // if there are listeners, require at least one successful delivery; disabled bot counts as not-ok so it retries later
        if (this.listeners.length > 0) {
          ok = false;
          for (const l of this.listeners) {
            try {
              const r = await l({ level: updated.level, kind: updated.kind, title: updated.title, body: updated.body });
              if (r !== false) ok = true;
            } catch {
              /* listener failed */
            }
          }
        }
        if (ok) {
          this.db.prepare("UPDATE notifications SET status = 'sent', sent_at = ?, last_error = NULL, processing_started_at = NULL WHERE id = ?").run(Date.now(), row.id);
        } else {
          const attempts = Number(updated.attempts || 0);
          if (attempts >= 5) {
            this.db.prepare("UPDATE notifications SET status = 'failed', last_error = ?, processing_started_at = NULL WHERE id = ?").run('delivery failed', row.id);
          } else {
            const delays = [5000, 30000, 120000, 600000, 3600000];
            const delay = delays[Math.min(Math.max(attempts - 1, 0), delays.length - 1)];
            this.db.prepare("UPDATE notifications SET status = 'pending', next_attempt_at = ?, last_error = ?, processing_started_at = NULL WHERE id = ?").run(Date.now() + delay, 'delivery failed', row.id);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }
  list(o: { level?: NotificationLevel; limit?: number } = {}) {
    const limit = Math.max(1, Math.min(200, o.limit ?? 50));
    const w = o.level ? 'WHERE level = ?' : '';
    const args = o.level ? [o.level] : [];
    return {
      items: this.db.prepare(`SELECT * FROM notifications ${w} ORDER BY id DESC LIMIT ?`).all(...args, limit),
      unread: (this.db.prepare('SELECT COUNT(*) c FROM notifications WHERE read_at IS NULL').get() as { c: number }).c
    };
  }
  markRead(id: number) {
    return this.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(Date.now(), id).changes > 0;
  }
  markAllRead() {
    this.db.prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL').run(Date.now());
  }
  retry(id: number): boolean {
    const row = this.db.prepare('SELECT id FROM notifications WHERE id = ?').get(id) as any;
    if (!row) return false;
    this.db.prepare("UPDATE notifications SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, processing_started_at = NULL WHERE id = ?").run(Date.now(), id);
    void this.processQueue().catch(() => undefined);
    return true;
  }
  prune(days: number) {
    return this.db.prepare("DELETE FROM notifications WHERE status IN ('sent','failed') AND ts < ?").run(Date.now() - days * 86_400_000).changes;
  }
  /** Archive old notifications (alias for prune). */
  archive(days: number) { return this.prune(days); }
}
