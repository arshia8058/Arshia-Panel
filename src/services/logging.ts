import type { DB } from '../db/database.js';
import { safeLog } from '../utils/stdio.js';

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

/** Identical events (same level/category/message) allowed per window before they are folded into a counter. */
const REPEAT_BURST = 5;
const REPEAT_WINDOW_MS = 60_000;
/** Hard cap on rows in the events table; the oldest are pruned past it (also pruned by age). */
export const DEFAULT_MAX_EVENT_ROWS = 50_000;
const PRUNE_EVERY_MS = 10 * 60_000;

export interface LogServiceOptions {
  /** Row cap for the events table (default 50 000). */
  maxRows?: number;
  /** Retention in days, read on every automatic prune (Settings → eventRetentionDays). */
  retentionDays?: () => number;
}

export class LogService {
  private events: EventEntry[] = [];
  /** Rows that already failed one flush; they are dropped (and counted as lost) if the retry fails too. */
  private retried = new WeakSet<object>();
  private timer: NodeJS.Timeout | null = null;
  private insertEvt;
  private repeats = new Map<string, { first: number; count: number; suppressed: number; level: EventLevel; category: string; message: string }>();
  private inEvent = false;
  private lastPrune = 0;
  private readonly maxRows: number;
  private readonly retentionDays: () => number;
  /** Events folded into a "repeated N times" summary since start (for tests/diagnostics). */
  suppressedTotal = 0;

  constructor(private readonly db: DB, private readonly quiet = false, private readonly flushMs = 1000, opts: LogServiceOptions = {}) {
    this.insertEvt = db.prepare('INSERT INTO events(ts, level, category, message, meta) VALUES (?, ?, ?, ?, ?)');
    this.maxRows = Math.max(100, opts.maxRows ?? DEFAULT_MAX_EVENT_ROWS);
    this.retentionDays = opts.retentionDays ?? (() => 30);
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.flush();
        if (Date.now() - this.lastPrune >= PRUNE_EVERY_MS) this.autoPrune();
      }, this.flushMs);
      this.timer.unref();
      this.autoPrune();
    }
  }

  event(level: EventLevel, category: string, message: string, meta?: Record<string, unknown>) {
    // an event logged while logging (e.g. from an error handler triggered by a console write) is dropped: no recursion
    if (this.inEvent) return;
    this.inEvent = true;
    try {
      const safeMsg = redact(String(message)).slice(0, 2000);
      const now = Date.now();
      this.closeRepeatWindows(now);
      const key = `${level}\u0000${category}\u0000${safeMsg}`;
      const r = this.repeats.get(key);
      if (r) {
        r.count++;
        if (r.count > REPEAT_BURST) {
          r.suppressed++;
          this.suppressedTotal++;
          return;
        }
      } else {
        if (this.repeats.size > 1000) this.repeats.clear();
        this.repeats.set(key, { first: now, count: 1, suppressed: 0, level, category, message: safeMsg });
      }
      let metaStr: string | null = null;
      if (meta) {
        try {
          metaStr = redact(JSON.stringify(meta)).slice(0, 4000);
        } catch {
          metaStr = null;
        }
      }
      this.push({ ts: now, level, category, message: safeMsg, meta: metaStr });
    } finally {
      this.inEvent = false;
    }
  }

  private push(e: EventEntry) {
    this.events.push(e);
    if (this.events.length > MAX_QUEUED_ROWS) this.events.splice(0, this.events.length - MAX_QUEUED_ROWS);
    if (!this.quiet && e.level !== 'debug') safeLog(e.level === 'error' ? 'stderr' : 'stdout', `[${new Date(e.ts).toISOString()}] ${e.level.toUpperCase()} [${e.category}] ${e.message}`);
    if (this.events.length >= 200) this.flush();
  }

  /** End repeat windows older than REPEAT_WINDOW_MS; one summary row per suppressed burst. */
  private closeRepeatWindows(now: number, all = false) {
    for (const [key, r] of this.repeats) {
      if (!all && now - r.first < REPEAT_WINDOW_MS) continue;
      this.repeats.delete(key);
      if (r.suppressed > 0) this.push({ ts: now, level: r.level, category: r.category, message: `(previous message repeated ${r.suppressed} more times in ${Math.round(REPEAT_WINDOW_MS / 1000)} s) ${r.message}`.slice(0, 2000), meta: null });
    }
  }

  flush() {
    this.closeRepeatWindows(Date.now());
    if (!this.events.length) return;
    const evts = this.events;
    this.events = [];
    try {
      this.db.transaction(() => {
        for (const e of evts) this.insertEvt.run(e.ts, e.level, e.category, e.message, e.meta);
      })();
    } catch (err) {
      if (!this.quiet) safeLog('stderr', `[logging] flush failed: ${(err as Error)?.message ?? err}`);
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

  /** Keep at most `maxRows` newest events. */
  pruneToCap(maxRows = this.maxRows) {
    const row = this.db.prepare('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?').get(maxRows) as { id: number } | undefined;
    if (!row) return 0;
    return this.db.prepare('DELETE FROM events WHERE id <= ?').run(row.id).changes;
  }

  /** Age + row-cap pruning; runs on start and every 10 minutes. Never throws. */
  autoPrune() {
    this.lastPrune = Date.now();
    try {
      let days = 30;
      try {
        days = this.retentionDays();
      } catch {
        /* default */
      }
      return { age: this.prune(days), cap: this.pruneToCap() };
    } catch {
      return { age: 0, cap: 0 };
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // fold pending repeat counters into a summary before the final flush
    this.closeRepeatWindows(Date.now(), true);
    this.flush();
  }
}
