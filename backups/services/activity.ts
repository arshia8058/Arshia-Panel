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
  private listeners: Array<(n: { level: NotificationLevel; kind: string; title: string; body: string }) => void> = [];
  constructor(private readonly db: DB) {}
  onNotify(fn: (n: { level: NotificationLevel; kind: string; title: string; body: string }) => void) {
    this.listeners.push(fn);
  }
  /** Adds a notification unless one with the same dedupe key exists within `dedupeMs`. */
  add(level: NotificationLevel, kind: string, title: string, body = '', dedupeKey?: string, dedupeMs = 86_400_000): boolean {
    if (dedupeKey) {
      const r = this.db.prepare('SELECT id FROM notifications WHERE dedupe_key = ? AND ts > ?').get(dedupeKey, Date.now() - dedupeMs);
      if (r) return false;
    }
    this.db.prepare('INSERT INTO notifications(ts, level, kind, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), level, kind, redact(title).slice(0, 200), redact(body).slice(0, 2000), dedupeKey ?? null);
    for (const l of this.listeners) {
      try {
        l({ level, kind, title, body });
      } catch {
        /* listener errors never break the caller */
      }
    }
    return true;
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
  /** Marks one notification as read. Returns false when it does not exist or was already read. */
  markRead(id: number) {
    return this.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(Date.now(), id).changes > 0;
  }
  markAllRead() {
    this.db.prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL').run(Date.now());
  }
  prune(days: number) {
    return this.db.prepare('DELETE FROM notifications WHERE ts < ?').run(Date.now() - days * 86_400_000).changes;
  }
}
