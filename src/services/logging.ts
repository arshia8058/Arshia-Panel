import type { DB } from '../db/database.js';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

interface EventEntry {
  ts: number;
  level: EventLevel;
  category: string;
  message: string;
  meta: string | null;
}

/** Strip anything that looks like a secret before persisting/printing. */
export function redact(text: string): string {
  return text
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '***bot-token***')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '***uuid***')
    .replace(/\/sub\/[A-Za-z0-9_-]{16,}/g, '/sub/***')
    .replace(/(bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1***')
    .replace(/("?(api[_-]?key|authorization|x-api-key|password|token)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1***');
}

/**
 * Batched writer for request logs and system events. Writes are grouped into a single
 * transaction every second (or when the queue grows) to keep CPU and disk I/O low.
 */
/** Upper bound for rows kept in memory per queue while the database keeps failing. */
const MAX_QUEUED_ROWS = 5000;

export class LogService {
  private events: EventEntry[] = [];
  /** Rows that already failed one flush; they are dropped (and counted as lost) if the retry fails too. */
  private retried = new WeakSet<object>();
  private timer: NodeJS.Timeout | null = null;
  private insertEvt;

  constructor(private readonly db: DB, private readonly quiet = false, private readonly flushMs = 1000) {
    this.insertEvt = db.prepare('INSERT INTO events(ts, level, category, message, meta) VALUES (?, ?, ?, ?, ?)');
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), this.flushMs);
      this.timer.unref();
    }
  }

  event(level: EventLevel, category: string, message: string, meta?: Record<string, unknown>) {
    const safeMsg = redact(message).slice(0, 2000);
    const metaStr = meta ? redact(JSON.stringify(meta)).slice(0, 4000) : null;
    this.events.push({ ts: Date.now(), level, category, message: safeMsg, meta: metaStr });
    if (!this.quiet && level !== 'debug') {
      const line = `[${new Date().toISOString()}] ${level.toUpperCase()} [${category}] ${safeMsg}`;
      if (level === 'error') console.error(line);
      else console.log(line);
    }
    if (this.events.length >= 200) this.flush();
  }

  flush() {
    if (!this.events.length) return;
    const evts = this.events;
    this.events = [];
    try {
      this.db.transaction(() => {
        for (const e of evts) this.insertEvt.run(e.ts, e.level, e.category, e.message, e.meta);
      })();
    } catch (err) {
      if (!this.quiet) console.error('[logging] flush failed', err);
      const keep = evts.filter((e) => !this.retried.has(e));
      for (const e of keep) this.retried.add(e);
      this.events = keep.concat(this.events);
      if (this.events.length >= MAX_QUEUED_ROWS) this.events.splice(0, this.events.length - MAX_QUEUED_ROWS + 1);
    }
  }

  /** Delete old system events. */
  prune(eventDays: number) {
    return this.db.prepare('DELETE FROM events WHERE ts < ?').run(Date.now() - eventDays * 86_400_000).changes;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
  }
}
