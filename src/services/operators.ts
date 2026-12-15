import type { DB } from '../db/database.js';

/**
 * Operator (reseller) credit.
 *
 * An operator has a byte credit (`admins.quota_bytes`). Each user the operator creates reserves its own
 * quota for as long as the user is valid. `free = total - reserved`; every allocation checks `free` inside
 * the same synchronous database transaction as the write, so two simultaneous requests cannot both spend
 * the same credit. When a user expires its reservation is released exactly once (`users.quota_released`),
 * so a repeated expiry pass never returns the same quota twice. Owners are unlimited.
 *
 * Every credit and reservation event is written to `operator_ledger`. The table is append-only: no route
 * updates or deletes a row.
 */
export class QuotaError extends Error {
  /** The HTTP layer answers a rejected credit request with 409 Conflict, never 500. */
  readonly statusCode = 409;
}

/** One end-of-subscription message for both reasons (quota used up or expiry date reached). */
export const DEFAULT_USER_MESSAGES = {
  title: '',
  body: 'اشتراک شما به اتمام رسیده است. برای تمدید به @Arshia_Kennedy پیام دهید.'
};
export type UserMessages = typeof DEFAULT_USER_MESSAGES;

export interface Credit {
  /** Total credit in bytes; -1 = unlimited (owner). */
  total: number;
  /** Sum of the quotas of this operator's users that still hold a reservation. */
  reserved: number;
  /** Bytes consumed by users whose reservation already ended (expired or deleted); never given back. */
  consumed: number;
  /** total - reserved - consumed; -1 = unlimited. */
  free: number;
  unlimited: boolean;
}

export interface LedgerEntry {
  id: number;
  ts: number;
  action: string;
  actor: string;
  actorId: number | null;
  bytesBefore: number;
  bytesAfter: number;
  detail: string;
  result: string;
}

const gib = (n: number) => `${(n / 1024 ** 3).toFixed(2)} GiB`;

export class OperatorService {
  constructor(
    private readonly db: DB,
    private readonly store: { getState(key: string): string | null; setState(key: string, value: string): void }
  ) {}

  /** Owner-managed default texts for the two user-facing end-of-service messages. */
  messages(): UserMessages {
    try {
      const raw = this.store.getState('userMessages');
      if (raw) {
        // old state used four separate quota/expiry fields; it maps to one message so existing installs keep their text
        const v = JSON.parse(raw) as Partial<UserMessages> & { quotaTitle?: string; quotaBody?: string; expiryTitle?: string; expiryBody?: string };
        return {
          title: v.title ?? v.quotaTitle ?? v.expiryTitle ?? DEFAULT_USER_MESSAGES.title,
          body: v.body ?? v.quotaBody ?? v.expiryBody ?? DEFAULT_USER_MESSAGES.body
        };
      }
    } catch {
      /* a corrupt value falls back to the built-in defaults */
    }
    return { ...DEFAULT_USER_MESSAGES };
  }

  saveMessages(patch: Partial<UserMessages>): UserMessages {
    const cur = this.messages();
    const next = { title: patch.title ?? cur.title, body: patch.body ?? cur.body };
    this.store.setState('userMessages', JSON.stringify(next));
    return next;
  }

  credit(adminId: number): Credit {
    const a = this.db.prepare('SELECT role, quota_bytes FROM admins WHERE id = ?').get(adminId) as { role: string; quota_bytes: number } | undefined;
    if (!a) return { total: 0, reserved: 0, consumed: 0, free: 0, unlimited: false };
    const total = a.role === 'owner' ? -1 : Number(a.quota_bytes ?? 0);
    const reserved = Number((this.db.prepare('SELECT COALESCE(SUM(quota_bytes), 0) n FROM users WHERE created_by = ? AND quota_released = 0').get(adminId) as { n: number }).n ?? 0);
    // traffic already spent stays spent: an expired user whose reservation was released keeps its used bytes,
    // and a deleted user keeps them in the immutable usage_archive table (the user row is gone)
    // traffic already spent stays spent even across periodic resets: use lifetime_used (which addTraffic keeps
    // growing) instead of the current-period used_up/used_down, which a reset would zero out. Fall back to the
    // current-period columns for rows written before lifetime_used existed.
    // lifetime_used is authoritative, but legacy rows may have 0 there while the current-period or archived counters still hold spent bytes; take the larger value so consumed credit is never undercounted.
    const releasedUsed = Number((this.db.prepare('SELECT COALESCE(SUM(MAX(lifetime_used, used_up + used_down)), 0) n FROM users WHERE created_by = ? AND quota_released = 1').get(adminId) as { n: number }).n ?? 0);
    const archivedUsed = Number((this.db.prepare('SELECT COALESCE(SUM(MAX(lifetime_used, used_bytes)), 0) n FROM usage_archive WHERE created_by = ?').get(adminId) as { n: number }).n ?? 0);
    const consumed = releasedUsed + archivedUsed;
    return { total, reserved, consumed, free: total < 0 ? -1 : Math.max(0, total - reserved - consumed), unlimited: total < 0 };
  }

  assertFree(adminId: number, bytes: number): void {
    if (bytes <= 0) return;
    const c = this.credit(adminId);
    if (c.unlimited) return;
    if (bytes > c.free) {
      throw new QuotaError(
        `اعتبار آزاد اپراتور کافی نیست — اعتبار کل ${gib(c.total)}، رزروشده ${gib(c.reserved)}، آزاد ${gib(c.free)}، درخواست ${gib(bytes)} / operator credit is not enough: total ${gib(c.total)}, reserved ${gib(c.reserved)}, free ${gib(c.free)}, requested ${gib(bytes)}`
      );
    }
  }

  /**
   * Runs `fn` (the write) and the credit check in one transaction. A failed check leaves no partial row.
   * SQLite/sql.js runs synchronously here, so no second request can interleave between check and write.
   */
  withReservation<T>(adminId: number, bytes: number, fn: () => T): T {
    const r = this.db.transaction(() => {
      this.assertFree(adminId, bytes);
      return fn();
    })() as T;
    // sql.js keeps commits in memory for a short debounce; a credit reservation must be on disk before the
    // request returns, so a hard kill cannot lose it (node:sqlite flush is a no-op).
    this.db.flush();
    return r;
  }

  /**
   * An expired user released its reservation. Renewing it reserves the quota again, so the operator cannot
   * revive a user for free. Returns the reserved bytes (0 when nothing was released or no creator).
   */
  reserveRenewal(userId: number): number {
    const u = this.db.prepare('SELECT created_by, quota_bytes, quota_released FROM users WHERE id = ?').get(userId) as
      | { created_by: number | null; quota_bytes: number; quota_released: number }
      | undefined;
    if (!u || u.created_by == null || !u.quota_released) return 0;
    return this.withReservation(u.created_by, Number(u.quota_bytes ?? 0), () => {
      this.db.prepare('UPDATE users SET quota_released = 0 WHERE id = ?').run(userId);
      this.record(u.created_by!, null, 'system', 'quota.reserve', 0, Number(u.quota_bytes ?? 0), `user #${userId} renewed`);
      return Number(u.quota_bytes ?? 0);
    });
  }

  /** Sets the total credit. It may never drop below the credit that is already reserved. */
  setCredit(adminId: number, total: number, actor: { id: number | null; username: string }): Credit {
    // the read, the check and the write share one transaction, so a reservation made at the same moment is seen
    this.db.transaction(() => {
      const before = this.credit(adminId);
      if (before.unlimited) throw new QuotaError('an owner has no credit limit');
      if (total < before.reserved + before.consumed) {
        throw new QuotaError(
          `اعتبار جدید از اعتبار رزروشده و مصرف‌شده کمتر است — رزروشده ${gib(before.reserved)}، مصرف‌شده ${gib(before.consumed)} / the new credit is below the reserved and consumed amount (reserved ${gib(before.reserved)}, consumed ${gib(before.consumed)})`
        );
      }
      this.db.prepare('UPDATE admins SET quota_bytes = ? WHERE id = ?').run(total, adminId);
      this.record(adminId, actor.id, actor.username, total >= before.total ? 'credit.add' : 'credit.reduce', before.total, total, '');
    })();
    this.db.flush();
    return this.credit(adminId);
  }

  addCredit(adminId: number, delta: number, actor: { id: number | null; username: string }): Credit {
    const before = this.credit(adminId);
    if (before.unlimited) throw new QuotaError('an owner has no credit limit');
    return this.setCredit(adminId, Math.max(0, before.total + delta), actor);
  }

  record(adminId: number, actorId: number | null, actor: string, action: string, before: number, after: number, detail: string, result = 'ok'): void {
    this.db
      .prepare('INSERT INTO operator_ledger(ts, admin_id, actor_id, actor, action, bytes_before, bytes_after, detail, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), adminId, actorId, actor, action, Math.round(before), Math.round(after), detail, result);
  }

  ledger(adminId: number, page = 1, pageSize = 50): { items: LedgerEntry[]; total: number } {
    const total = (this.db.prepare('SELECT COUNT(*) c FROM operator_ledger WHERE admin_id = ?').get(adminId) as { c: number }).c;
    const rows = this.db
      .prepare('SELECT * FROM operator_ledger WHERE admin_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(adminId, pageSize, (page - 1) * pageSize) as any[];
    return {
      total,
      items: rows.map((r) => ({
        id: r.id, ts: r.ts, action: r.action, actor: r.actor, actorId: r.actor_id, bytesBefore: r.bytes_before, bytesAfter: r.bytes_after, detail: r.detail, result: r.result
      }))
    };
  }

  /**
   * Releases the reservation of every user whose validity has ended. Idempotent: only rows with
   * quota_released = 0 are selected and flipped, so a second pass finds nothing. Returns the number of users.
   */
  releaseExpired(now = Date.now()): number {
    const rows = this.db
      .prepare("SELECT id, username, created_by, quota_bytes FROM users WHERE created_by IS NOT NULL AND quota_released = 0 AND status != 'suspended' AND expire_at IS NOT NULL AND expire_at > 0 AND expire_at <= ?")
      .all(now) as Array<{ id: number; username: string; created_by: number; quota_bytes: number }>;
    if (!rows.length) return 0;
    let released = 0;
    this.db.transaction(() => {
      const upd = this.db.prepare('UPDATE users SET quota_released = 1 WHERE id = ? AND quota_released = 0');
      for (const r of rows) {
        if (upd.run(r.id).changes !== 1) continue; // another pass already released it
        this.record(r.created_by, null, 'system', 'quota.release', Number(r.quota_bytes ?? 0), 0, `user ${r.username} expired`);
        released++;
      }
    })();
    this.db.flush();
    return released;
  }

  /** Operator accounts with credit and user counts (owner view). */
  listOperators(): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(
        `SELECT a.id, a.username, a.disabled, a.created_at, a.last_login_at, a.quota_bytes,
                (SELECT COUNT(*) FROM users u WHERE u.created_by = a.id) users,
                (SELECT COUNT(*) FROM users u WHERE u.created_by = a.id AND u.status = 'active') active_users
           FROM admins a WHERE a.role = 'operator' ORDER BY a.id`
      )
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      disabled: !!r.disabled,
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at,
      users: r.users,
      activeUsers: r.active_users,
      credit: this.credit(r.id)
    }));
  }
}
