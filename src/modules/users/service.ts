import crypto from 'node:crypto';
import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import { randomToken, sha256 } from '../../security/crypto.js';
import { jsonArray } from '../../utils/json.js';
import type { AdapterUser, CredentialSet } from '../../adapters/types.js';
import { newSecret } from '../../adapters/mtproto/obfs.js';

export const ALL_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto', 'sudoku'] as const;
export const RESET_PERIODS = ['none', 'daily', 'weekly', 'monthly'] as const;
/** Where a user's configs come from. See UserRow.configSource. */
export const CONFIG_SOURCES = ['local', 'nodes', 'both'] as const;
export type ConfigSource = (typeof CONFIG_SOURCES)[number];
export function normaliseConfigSource(v: unknown): ConfigSource {
  return v === 'local' || v === 'nodes' ? v : 'both';
}
export type EffectiveStatus = 'active' | 'on_hold' | 'suspended' | 'expired' | 'limited';
export const GiB = 1024 ** 3;
/** Iran Standard Time (no DST since 2022). Used for daily/weekly/monthly boundaries and chart buckets. */
export const TZ_OFFSET_MS = Number(process.env.TZ_OFFSET_MINUTES ?? 210) * 60_000;

export interface UserRow {
  id: number;
  username: string;
  status: 'active' | 'suspended';
  effectiveStatus: EffectiveStatus;
  createdAt: number;
  updatedAt: number;
  expireAt: number | null;
  durationDays: number;
  startOnFirstUse: boolean;
  activatedAt: number | null;
  quotaBytes: number;
  usedUp: number;
  usedDown: number;
  used: number;
  lifetimeUsed: number;
  resetPeriod: (typeof RESET_PERIODS)[number];
  lastResetAt: number | null;
  allowedProtocols: string[];
  /** Independent selection dimensions (empty = all). */
  allowedSchemes: string[];
  allowedSecurities: string[];
  allowedTransports: string[];
  /** Number of configs this user's selection really generates (quota accounting). */
  configCount: number;
  /**
   * Which side actually supplies this user's configs: `local` (this panel only), `nodes` (assigned nodes
   * only) or `both`. Node-only users are the reason this exists: the local selection must never be used as
   * a fallback for a user that was deliberately bound to nodes.
   */
  configSource: ConfigSource;
  /** Admin who created the user (operator credit); null = owner/system. */
  createdBy: number | null;
  /** Username of the creator, when it still exists. */
  creatorName: string | null;
  /** True when the expiry released this user's credit reservation (a renewal reserves it again). */
  quotaReleased: boolean;
  quotaMsgTitle: string;
  quotaMsgBody: string;
  expiryMsgTitle: string;
  expiryMsgBody: string;
  /** Maximum simultaneous connections (0 = unlimited). Enforced only when connLimitEnabled is on. */
  deviceLimit: number;
  /** Per-user switch for the simultaneous-connection limit. */
  connLimitEnabled: boolean;
  /** Bandwidth cap in Mbps for the whole user (every device together); 0 = unlimited. */
  downloadMbps: number;
  /** Bandwidth cap in Mbps for the whole user; 0 = unlimited. */
  uploadMbps: number;
  note: string;
  lastActivityAt: number | null;
}

export interface UserInput {
  username: string;
  quotaBytes: number;
  expireAt: number | null;
  durationDays: number;
  startOnFirstUse: boolean;
  allowedProtocols: string[];
  allowedSchemes?: string[];
  allowedSecurities?: string[];
  allowedTransports?: string[];
  deviceLimit: number;
  connLimitEnabled?: boolean;
  /** Bandwidth caps in Mbps (0 = unlimited). Applied by the cores that can shape per user. */
  downloadMbps?: number;
  uploadMbps?: number;
  note: string;
  resetPeriod: (typeof RESET_PERIODS)[number];
  createdBy?: number | null;
  configCount?: number;
  /** Where this user's configs come from (default both; `nodes` requires at least one assignment). */
  configSource?: ConfigSource;
  quotaMsgTitle?: string;
  quotaMsgBody?: string;
  expiryMsgTitle?: string;
  expiryMsgBody?: string;
  /**
   * Optional Telegram (MTProto) proxy for this user, set from the normal create/edit form.
   * enabled=false removes 'mtproto' from the user's protocols; true adds it. A secret is only
   * meaningful when enabled: an empty one keeps/generates the random 16-byte "dd" secret.
   */
  telegramProxy?: { enabled: boolean; secret?: string | null };
}

/**
 * A Telegram proxy secret is 16 bytes of hex, optionally written with the "dd" prefix clients show
 * (dd<32 hex>). Anything else is not a usable obfuscated2 secret, so the caller gets null.
 */
export function normalizeMtSecret(input?: string | null): string | null {
  if (!input) return null;
  const raw = String(input).trim().toLowerCase();
  const body = raw.length === 34 && raw.startsWith('dd') ? raw.slice(2) : raw;
  return /^[0-9a-f]{32}$/.test(body) ? body : null;
}

function genCreds(mtSecret?: string | null): CredentialSet {
  return { uuid: crypto.randomUUID(), password: randomToken(18), mtSecret: normalizeMtSecret(mtSecret) ?? newSecret() };
}

/**
 * The Telegram proxy toggle only decides whether 'mtproto' is in the user's protocol list; every
 * other protocol keeps its place and order, so a user created before this feature is unaffected.
 */
export function withTelegramProxy(protocols: string[], telegramProxy?: { enabled: boolean } | null): string[] {
  if (!telegramProxy) return [...protocols];
  const list = new Set(protocols);
  if (telegramProxy.enabled) list.add('mtproto');
  else list.delete('mtproto');
  return [...list];
}

export function effectiveStatus(r: { status: string; expire_at: number | null; quota_bytes: number; used_up: number; used_down: number; start_on_first_use: number; activated_at: number | null }, now = Date.now()): EffectiveStatus {
  if (r.status === 'suspended') return 'suspended';
  if (r.expire_at && now >= r.expire_at) return 'expired';
  if (r.quota_bytes > 0 && r.used_up + r.used_down >= r.quota_bytes) return 'limited';
  if (r.start_on_first_use && !r.activated_at) return 'on_hold';
  return 'active';
}

/** Start of the current period (in TZ_OFFSET local time) for quota resets. */
export function periodStart(period: string, now = Date.now()): number | null {
  if (period === 'none') return null;
  const local = new Date(now + TZ_OFFSET_MS);
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  let startLocal: number;
  if (period === 'daily') startLocal = Date.UTC(y, m, d);
  else if (period === 'weekly') {
    // weeks start on Saturday (Iranian week)
    const dow = local.getUTCDay(); // 0 = Sunday … 6 = Saturday
    const back = (dow + 1) % 7;
    startLocal = Date.UTC(y, m, d - back);
  } else startLocal = Date.UTC(y, m, 1);
  return startLocal - TZ_OFFSET_MS;
}

export class UserService {
  private listeners: Array<() => void> = [];
  private credCache = new Map<number, { enc: string; creds: CredentialSet }>();

  constructor(private readonly db: DB, private readonly box: SecretBox) {}
  /** Read-only handle for backup export (traffic logs and the usage archive live outside the user list). */
  get dbHandle(): DB { return this.db; }

  onChange(fn: () => void) {
    this.listeners.push(fn);
  }
  changed() {
    for (const l of this.listeners) l();
  }

  private map(r: any): UserRow {
    return {
      id: r.id,
      username: r.username,
      status: r.status,
      effectiveStatus: effectiveStatus(r),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      expireAt: r.expire_at,
      durationDays: r.duration_days,
      startOnFirstUse: !!r.start_on_first_use,
      activatedAt: r.activated_at,
      quotaBytes: r.quota_bytes,
      usedUp: r.used_up,
      usedDown: r.used_down,
      used: r.used_up + r.used_down,
      lifetimeUsed: r.lifetime_used,
      resetPeriod: r.reset_period,
      lastResetAt: r.last_reset_at,
      // corrupt JSON in one column must not make the whole user list unreadable
      // corrupt/absent protocols mean "all" (the same default the create API uses), never "none"
      allowedProtocols: jsonArray<string>(r.allowed_protocols, [...ALL_PROTOCOLS]),
      allowedSchemes: jsonArray<string>(r.allowed_schemes),
      allowedSecurities: jsonArray<string>(r.allowed_securities),
      allowedTransports: jsonArray<string>(r.allowed_transports),
      configCount: r.config_count ?? 0,
      configSource: normaliseConfigSource(r.config_source),
      createdBy: r.created_by ?? null,
      creatorName: r.creator_name ?? null,
      quotaReleased: !!r.quota_released,
      quotaMsgTitle: r.quota_msg_title ?? '',
      quotaMsgBody: r.quota_msg_body ?? '',
      expiryMsgTitle: r.expiry_msg_title ?? '',
      expiryMsgBody: r.expiry_msg_body ?? '',
      deviceLimit: r.device_limit,
      downloadMbps: Number(r.download_mbps ?? 0),
      uploadMbps: Number(r.upload_mbps ?? 0),
      connLimitEnabled: !!r.conn_limit_enabled,
      note: r.note,
      lastActivityAt: r.last_activity_at
    };
  }

  creds(id: number): CredentialSet {
    const r = this.db.prepare('SELECT cred_enc FROM users WHERE id = ?').get(id) as { cred_enc: string } | undefined;
    if (!r) throw new Error('user not found');
    const c = this.credCache.get(id);
    if (c && c.enc === r.cred_enc) return c.creds;
    let creds: CredentialSet;
    try {
      creds = JSON.parse(this.box.decrypt(r.cred_enc)) as CredentialSet;
    } catch {
      // undecryptable/corrupt credentials: this user is skipped by the adapters (see adapterUsers),
      // instead of throwing and stopping the sync of every other user
      this.credentialErrors.set(id, 'cred_enc is not readable (wrong key, or the row was corrupted)');
      throw new Error(`unreadable credentials for user #${id}`);
    }
    if (!creds || typeof creds.uuid !== 'string' || typeof creds.password !== 'string') {
      this.credentialErrors.set(id, 'cred_enc does not contain a uuid/password pair');
      throw new Error(`invalid credentials for user #${id}`);
    }
    this.credCache.set(id, { enc: r.cred_enc, creds });
    return creds;
  }

  subToken(id: number): string {
    const r = this.db.prepare('SELECT sub_token_enc FROM users WHERE id = ?').get(id) as { sub_token_enc: string } | undefined;
    if (!r) throw new Error('user not found');
    return this.box.decrypt(r.sub_token_enc);
  }

  get(id: number): UserRow | null {
    const r = this.db.prepare('SELECT u.*, a.username AS creator_name FROM users u LEFT JOIN admins a ON a.id = u.created_by WHERE u.id = ?').get(id);
    return r ? this.map(r) : null;
  }

  getByUsername(name: string): UserRow | null {
    const r = this.db.prepare('SELECT u.*, a.username AS creator_name FROM users u LEFT JOIN admins a ON a.id = u.created_by WHERE u.username = ? COLLATE NOCASE').get(name);
    return r ? this.map(r) : null;
  }

  byToken(token: string): UserRow | null {
    if (!token || token.length < 16 || token.length > 128) return null;
    const r = this.db.prepare('SELECT * FROM users WHERE sub_token_hash = ?').get(sha256(token));
    return r ? this.map(r) : null;
  }

  all(): UserRow[] {
    return (this.db.prepare('SELECT * FROM users ORDER BY id').all() as any[]).map((r) => this.map(r));
  }

  /**
   * One page of users, filtered and sorted by the database.
   *
   * This used to read every row into memory (with the encrypted tokens) and filter/sort/slice in JS: at a few
   * thousand users every page load paid for the whole table. The WHERE/ORDER BY/LIMIT below is the same rule as
   * `effectiveStatus()` (kept as the single source of truth for display); the tests pin both to the same answers.
   */
  list(opts: { page: number; pageSize: number; search?: string; status?: string; sort?: string; createdBy?: number | null; nodeId?: number; nodeMode?: 'any' | 'multi' | 'none' }): { items: UserRow[]; total: number } {
    const now = Date.now();
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.nodeId !== undefined) {
      where.push('EXISTS (SELECT 1 FROM user_nodes un WHERE un.user_id = u.id AND un.node_id = ?)');
      args.push(opts.nodeId);
    }
    if (opts.nodeMode === 'multi') where.push('(SELECT COUNT(*) FROM user_nodes un WHERE un.user_id = u.id) > 1');
    if (opts.nodeMode === 'none') where.push('NOT EXISTS (SELECT 1 FROM user_nodes un WHERE un.user_id = u.id)');
    if (opts.nodeMode === 'any') where.push('EXISTS (SELECT 1 FROM user_nodes un WHERE un.user_id = u.id)');
    if (opts.createdBy !== undefined) {
      // an operator sees only its own users; 0 = users the owner created directly (created_by is NULL)
      if (opts.createdBy === null) where.push('u.created_by IS NULL');
      else {
        where.push('u.created_by = ?');
        args.push(opts.createdBy);
      }
    }
    if (opts.search) {
      // literal search: % and _ in the input are not wildcards (the old JS check used includes())
      const q = `%${opts.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(u.username LIKE ? ESCAPE '\\' OR u.note LIKE ? ESCAPE '\\')");
      args.push(q, q);
    }
    if (opts.status && opts.status !== 'all') {
      where.push('(CASE WHEN status = \'suspended\' THEN \'suspended\' WHEN expire_at > 0 AND expire_at <= ? THEN \'expired\' WHEN quota_bytes > 0 AND used_up + used_down >= quota_bytes THEN \'limited\' WHEN start_on_first_use = 1 AND activated_at IS NULL THEN \'on_hold\' ELSE \'active\' END) = ?');
      args.push(now, opts.status);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const order: Record<string, string> = {
      newest: 'u.id DESC',
      usage: 'u.used_up + u.used_down DESC, u.id ASC',
      // 0/absent expiry sorts first, like `expireAt ?? Infinity` did (0 is a real number there)
      expiry: 'COALESCE(u.expire_at, 9223372036854775807) ASC, u.id ASC',
      name: 'u.username COLLATE NOCASE ASC, u.id ASC',
      activity: 'u.last_activity_at DESC, u.id ASC'
    };
    const by = order[opts.sort || 'newest'] ?? order.newest;
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM users u ${w}`).get(...args) as { c: number }).c;
    const rows = this.db
      .prepare(`SELECT u.*, a.username AS creator_name FROM users u LEFT JOIN admins a ON a.id = u.created_by ${w} ORDER BY ${by} LIMIT ? OFFSET ?`)
      .all(...args, opts.pageSize, (opts.page - 1) * opts.pageSize) as any[];
    return { items: rows.map((r) => this.map(r)), total };
  }

  /** Narrow rows for the dashboard: counts, protocol distribution and config counts never need the secrets. */
  statRows(): Array<{ id: number; effectiveStatus: EffectiveStatus; allowedProtocols: string[]; allowedSchemes: string[]; allowedSecurities: string[]; allowedTransports: string[] }> {
    const rows = this.db
      .prepare('SELECT id, status, expire_at, quota_bytes, used_up, used_down, start_on_first_use, activated_at, allowed_protocols, allowed_schemes, allowed_securities, allowed_transports FROM users ORDER BY id')
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      effectiveStatus: effectiveStatus(r),
      allowedProtocols: jsonArray<string>(r.allowed_protocols, [...ALL_PROTOCOLS]),
      allowedSchemes: jsonArray<string>(r.allowed_schemes),
      allowedSecurities: jsonArray<string>(r.allowed_securities),
      allowedTransports: jsonArray<string>(r.allowed_transports)
    }));
  }

  /** Status and usage of the users one admin created (operator dashboard and summary). */
  statusRowsFor(createdBy: number): Array<{ effectiveStatus: EffectiveStatus; used: number }> {
    const rows = this.db
      .prepare('SELECT status, expire_at, quota_bytes, used_up, used_down, start_on_first_use, activated_at FROM users WHERE created_by = ?')
      .all(createdBy) as any[];
    return rows.map((r) => ({ effectiveStatus: effectiveStatus(r), used: Number(r.used_up ?? 0) + Number(r.used_down ?? 0) }));
  }

  create(i: UserInput): UserRow {
    const now = Date.now();
    const token = randomToken(24);
    const expireAt = i.expireAt ?? (i.durationDays > 0 && !i.startOnFirstUse ? now + i.durationDays * 86_400_000 : null);
    // Telegram proxy is part of the same user record: it only changes the protocol list and,
    // when a custom secret is given, the MTProto secret inside the credentials blob.
    const protocols = withTelegramProxy(i.allowedProtocols, i.telegramProxy);
    const creds = genCreds(i.telegramProxy?.enabled ? i.telegramProxy.secret : null);
    const info = this.db
      .prepare(
        `INSERT INTO users(username, cred_enc, status, created_at, updated_at, expire_at, duration_days, start_on_first_use, quota_bytes, reset_period, last_reset_at,
          allowed_protocols, allowed_schemes, allowed_securities, allowed_transports, config_count, created_by, device_limit, conn_limit_enabled,
          download_mbps, upload_mbps, note, config_source,
          quota_msg_title, quota_msg_body, expiry_msg_title, expiry_msg_body, sub_token_hash, sub_token_enc)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(i.username, this.box.encrypt(JSON.stringify(creds)), now, now, expireAt, i.durationDays, i.startOnFirstUse ? 1 : 0, i.quotaBytes, i.resetPeriod, now,
        JSON.stringify(protocols), JSON.stringify(i.allowedSchemes ?? []), JSON.stringify(i.allowedSecurities ?? []), JSON.stringify(i.allowedTransports ?? []),
        i.configCount ?? 0, i.createdBy ?? null, i.deviceLimit, i.connLimitEnabled ? 1 : 0, i.downloadMbps ?? 0, i.uploadMbps ?? 0, i.note,
        normaliseConfigSource(i.configSource),
        i.quotaMsgTitle ?? '', i.quotaMsgBody ?? '', i.expiryMsgTitle ?? '', i.expiryMsgBody ?? '', sha256(token), this.box.encrypt(token));
    const id = Number(info.lastInsertRowid);
    this.db.prepare('INSERT INTO subscriptions(user_id, token_hash, created_at) VALUES (?, ?, ?)').run(id, sha256(token), now);
    this.changed();
    return this.get(id)!;
  }

  /** Import path: keeps the given credentials and token (backup restore). */
  importUser(i: UserInput & {
    creds: CredentialSet; subToken: string; status: string; createdAt: number; usedUp: number; usedDown: number; activatedAt: number | null;
    /** restore fidelity: operator ownership, reservation state, lifetime usage and last activity */
    createdBy?: number | null; quotaReleased?: boolean; lifetimeUsed?: number; lastActivityAt?: number | null;
  }, replaceId?: number): number {
    const now = Date.now();
    if (replaceId) {
      // overwrite means "this user becomes the backup's user": the old traffic buckets must go too, otherwise
      // the replaced id stays behind in traffic_logs and every overwrite inflates lifetime/dashboard/analytics
      this.db.prepare('DELETE FROM traffic_logs WHERE user_id = ?').run(replaceId);
      this.db.prepare('DELETE FROM users WHERE id = ?').run(replaceId);
    }
    const lifetime = Math.max(Number(i.lifetimeUsed ?? 0), i.usedUp + i.usedDown);
    const info = this.db
      .prepare(
        `INSERT INTO users(username, cred_enc, status, created_at, updated_at, expire_at, duration_days, start_on_first_use, activated_at, quota_bytes, used_up, used_down, lifetime_used, reset_period, last_reset_at,
          allowed_protocols, allowed_schemes, allowed_securities, allowed_transports, config_count, created_by, quota_released, device_limit, conn_limit_enabled,
          download_mbps, upload_mbps, note, last_activity_at, sub_token_hash, sub_token_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(i.username, this.box.encrypt(JSON.stringify(i.creds)), i.status === 'suspended' ? 'suspended' : 'active', i.createdAt || now, now, i.expireAt, i.durationDays, i.startOnFirstUse ? 1 : 0,
        i.activatedAt, i.quotaBytes, i.usedUp, i.usedDown, lifetime, i.resetPeriod, now, JSON.stringify(i.allowedProtocols),
        JSON.stringify(i.allowedSchemes ?? []), JSON.stringify(i.allowedSecurities ?? []), JSON.stringify(i.allowedTransports ?? []), i.configCount ?? 0,
        i.createdBy ?? null, i.quotaReleased ? 1 : 0, i.deviceLimit, i.connLimitEnabled ? 1 : 0, i.downloadMbps ?? 0, i.uploadMbps ?? 0, i.note, i.lastActivityAt ?? null,
        sha256(i.subToken), this.box.encrypt(i.subToken));
    const id = Number(info.lastInsertRowid);
    this.db.prepare('INSERT INTO subscriptions(user_id, token_hash, created_at) VALUES (?, ?, ?)').run(id, sha256(i.subToken), now);
    return id;
  }

  update(id: number, patch: Partial<UserInput>): UserRow {
    const cur = this.get(id);
    if (!cur) throw new Error('user not found');
    const cols: string[] = [];
    const vals: unknown[] = [];
    const set = (c: string, v: unknown) => {
      cols.push(`${c} = ?`);
      vals.push(v);
    };
    if (patch.username !== undefined) set('username', patch.username);
    if (patch.quotaBytes !== undefined) set('quota_bytes', patch.quotaBytes);
    if (patch.expireAt !== undefined) set('expire_at', patch.expireAt);
    if (patch.durationDays !== undefined) set('duration_days', patch.durationDays);
    if (patch.startOnFirstUse !== undefined) set('start_on_first_use', patch.startOnFirstUse ? 1 : 0);
    if (patch.allowedProtocols !== undefined) set('allowed_protocols', JSON.stringify(patch.allowedProtocols));
    if (patch.telegramProxy !== undefined) {
      // the toggle owns the 'mtproto' membership; a chip selection sent in the same request is the base
      set('allowed_protocols', JSON.stringify(withTelegramProxy(patch.allowedProtocols ?? cur.allowedProtocols, patch.telegramProxy)));
    }
    if (patch.allowedSchemes !== undefined) set('allowed_schemes', JSON.stringify(patch.allowedSchemes));
    if (patch.allowedSecurities !== undefined) set('allowed_securities', JSON.stringify(patch.allowedSecurities));
    if (patch.allowedTransports !== undefined) set('allowed_transports', JSON.stringify(patch.allowedTransports));
    if (patch.configCount !== undefined) set('config_count', patch.configCount);
    if (patch.configSource !== undefined) set('config_source', normaliseConfigSource(patch.configSource));
    if (patch.deviceLimit !== undefined) set('device_limit', patch.deviceLimit);
    if (patch.connLimitEnabled !== undefined) set('conn_limit_enabled', patch.connLimitEnabled ? 1 : 0);
    if (patch.downloadMbps !== undefined) set('download_mbps', patch.downloadMbps);
    if (patch.uploadMbps !== undefined) set('upload_mbps', patch.uploadMbps);
    if (patch.note !== undefined) set('note', patch.note);
    if (patch.quotaMsgTitle !== undefined) set('quota_msg_title', patch.quotaMsgTitle);
    if (patch.quotaMsgBody !== undefined) set('quota_msg_body', patch.quotaMsgBody);
    if (patch.expiryMsgTitle !== undefined) set('expiry_msg_title', patch.expiryMsgTitle);
    if (patch.expiryMsgBody !== undefined) set('expiry_msg_body', patch.expiryMsgBody);
    if (patch.resetPeriod !== undefined) set('reset_period', patch.resetPeriod);
    set('updated_at', Date.now());
    this.db.prepare(`UPDATE users SET ${cols.join(', ')} WHERE id = ?`).run(...vals, id);
    // a custom secret sent with the toggle replaces the stored MTProto secret of this same user
    if (patch.telegramProxy?.enabled && normalizeMtSecret(patch.telegramProxy.secret)) {
      this.setMtprotoSecret(id, patch.telegramProxy.secret, false);
    }
    this.changed();
    return this.get(id)!;
  }

  /** Telegram proxy state of one user: is 'mtproto' allowed, and which secret is stored. */
  telegramProxy(id: number): { enabled: boolean; secret: string } {
    const u = this.get(id);
    if (!u) throw new Error('user not found');
    const enabled = u.allowedProtocols.includes('mtproto');
    let secret = '';
    // a row with unreadable credentials must not break the whole user page: report it without the secret
    try { secret = this.creds(id).mtSecret ?? ''; } catch { /* see credentialErrors */ }
    return { enabled, secret };
  }

  /** Replace the MTProto secret (custom or random), keeping uuid/password so other protocols stay valid. */
  setMtprotoSecret(id: number, secret?: string | null, notify = true): string {
    const cur = this.creds(id);
    const next = normalizeMtSecret(secret) ?? newSecret();
    this.db.prepare('UPDATE users SET cred_enc = ?, updated_at = ? WHERE id = ?').run(this.box.encrypt(JSON.stringify({ ...cur, mtSecret: next })), Date.now(), id);
    this.credCache.delete(id);
    if (notify) this.changed();
    return next;
  }

  /** Enable/disable the Telegram proxy and optionally change its secret, in one user-level call. */
  setTelegramProxy(id: number, input: { enabled?: boolean; secret?: string | null }): { enabled: boolean; secret: string } {
    const cur = this.get(id);
    if (!cur) throw new Error('user not found');
    const given = input.secret !== undefined && input.secret !== null && String(input.secret).trim() !== '';
    if (given && !normalizeMtSecret(input.secret)) {
      throw new Error('secret must be 32 hex characters (16 bytes), optionally prefixed with dd');
    }
    const enabled = input.enabled ?? cur.allowedProtocols.includes('mtproto');
    const list = withTelegramProxy(cur.allowedProtocols, { enabled });
    this.db.prepare('UPDATE users SET allowed_protocols = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(list), Date.now(), id);
    const secret = given ? this.setMtprotoSecret(id, input.secret, false) : this.creds(id).mtSecret;
    this.changed();
    return { enabled: list.includes('mtproto'), secret };
  }

  /**
   * Deletes the user and everything that belongs to it. The FK cascades already cover
   * subscriptions/clients/configurations, but traffic_logs has no FK and an old database may have been
   * created before foreign_keys was enforced — so the rows are removed explicitly and atomically.
   */
  delete(id: number, by?: { id: number | null; username: string }, archive = true): boolean {
    let ok = false;
    this.db.transaction(() => {
      // traffic history is never erased: the used bytes go to the append-only archive, so the operator's
      // consumed credit and the lifetime dashboard totals keep matching after the user row is gone
      const row = this.db.prepare('SELECT id, username, created_by, quota_bytes, used_up, used_down, lifetime_used, quota_released FROM users WHERE id = ?').get(id) as
        | { id: number; username: string; created_by: number | null; quota_bytes: number; used_up: number; used_down: number; lifetime_used: number; quota_released: number }
        | undefined;
      if (row && archive) {
        this.db
          .prepare('INSERT INTO usage_archive(user_id, username, created_by, quota_bytes, used_bytes, lifetime_used, quota_released, deleted_at, deleted_by, deleted_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(row.id, row.username, row.created_by ?? null, Number(row.quota_bytes ?? 0), Number(row.used_up ?? 0) + Number(row.used_down ?? 0), Number(row.lifetime_used ?? 0), row.quota_released ? 1 : 0, Date.now(), by?.id ?? null, by?.username ?? '');
      }
      this.db.prepare('DELETE FROM configurations WHERE user_id = ?').run(id);
      this.db.prepare('DELETE FROM clients WHERE user_id = ?').run(id);
      this.db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(id);
      ok = this.db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
    })();
    this.credCache.delete(id);
    this.credentialErrors.delete(id);
    if (ok) this.changed();
    return ok;
  }

  setStatus(id: number, status: 'active' | 'suspended') {
    this.db.prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
    this.changed();
  }

  /** Extend validity by `days` from max(now, current expiry); optionally also reset usage. */
  renew(id: number, days: number, resetUsage = false) {
    const u = this.get(id);
    if (!u) throw new Error('user not found');
    const now = Date.now();
    const base = u.expireAt && u.expireAt > now ? u.expireAt : now;
    // a renewed user is valid again, so its quota reservation is live again (see OperatorService.reserveRenewal)
    this.db.prepare('UPDATE users SET expire_at = ?, updated_at = ?, activated_at = COALESCE(activated_at, ?) WHERE id = ?').run(base + days * 86_400_000, now, now, id);
    if (resetUsage) this.resetTraffic(id, false);
    this.changed();
  }

  resetTraffic(id: number, notify = true) {
    this.db.prepare('UPDATE users SET used_up = 0, used_down = 0, last_reset_at = ?, updated_at = ? WHERE id = ?').run(Date.now(), Date.now(), id);
    if (notify) this.changed();
  }

  regenerateToken(id: number): string {
    const token = randomToken(24);
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('UPDATE subscriptions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id);
      this.db.prepare('UPDATE users SET sub_token_hash = ?, sub_token_enc = ?, updated_at = ? WHERE id = ?').run(sha256(token), this.box.encrypt(token), now, id);
      this.db.prepare('INSERT INTO subscriptions(user_id, token_hash, created_at) VALUES (?, ?, ?)').run(id, sha256(token), now);
    })();
    return token;
  }

  regenerateCredentials(id: number) {
    this.db.prepare('UPDATE users SET cred_enc = ?, updated_at = ? WHERE id = ?').run(this.box.encrypt(JSON.stringify(genCreds())), Date.now(), id);
    this.credCache.delete(id);
    this.changed();
  }

  noteSubAccess(id: number, tokenHash: string, ua: string) {
    this.db.prepare('UPDATE subscriptions SET last_access_at = ?, last_user_agent = ?, access_count = access_count + 1 WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL').run(Date.now(), ua.slice(0, 200), id, tokenHash);
  }

  /** Users whose stored credentials could not be read (id → reason); they are skipped, never fatal. */
  readonly credentialErrors = new Map<number, string>();

  adapterUsers(): AdapterUser[] {
    const out: AdapterUser[] = [];
    for (const u of this.all()) {
      try {
        out.push({ id: u.id, username: u.username, creds: this.creds(u.id), allowedProtocols: u.allowedProtocols, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold' });
        this.credentialErrors.delete(u.id);
      } catch {
        /* recorded in credentialErrors by creds(); one broken row must not stop the whole sync */
      }
    }
    return out;
  }

  adapterUser(id: number): AdapterUser | null {
    const u = this.get(id);
    if (!u) return null;
    try {
      return { id: u.id, username: u.username, creds: this.creds(u.id), allowedProtocols: u.allowedProtocols, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold' };
    } catch {
      return null;
    }
  }

  /**
   * Records measured traffic. Starts the validity of "start on first use" users on their first real traffic.
   * Returns true when some user's access state changed (expired/limited/activated) so adapters must resync.
   */
  addTraffic(entries: Array<{ userId: number; protocol: string; up: number; down: number }>, now = Date.now()): boolean {
    if (!entries.length) return false;
    const bucket = Math.floor(now / 1_800_000) * 1_800_000;
    // read only the users this batch touches, not the whole table twice per traffic tick
    const ids = [...new Set(entries.map((e) => e.userId))];
    const statuses = (): Map<number, EffectiveStatus> => {
      const m = new Map<number, EffectiveStatus>();
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = this.db
          .prepare(`SELECT id, status, expire_at, quota_bytes, used_up, used_down, start_on_first_use, activated_at FROM users WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as any[];
        for (const r of rows) m.set(r.id, effectiveStatus(r, now));
      }
      return m;
    };
    const before = statuses();
    this.db.transaction(() => {
      const upd = this.db.prepare('UPDATE users SET used_up = used_up + ?, used_down = used_down + ?, lifetime_used = lifetime_used + ?, last_activity_at = ? WHERE id = ?');
      const act = this.db.prepare('UPDATE users SET activated_at = ?, expire_at = CASE WHEN duration_days > 0 THEN ? + duration_days * 86400000 ELSE expire_at END WHERE id = ? AND start_on_first_use = 1 AND activated_at IS NULL');
      const log = this.db.prepare('INSERT INTO traffic_logs(bucket, user_id, protocol, up, down) VALUES (?, ?, ?, ?, ?) ON CONFLICT(bucket, user_id, protocol) DO UPDATE SET up = up + excluded.up, down = down + excluded.down');
      for (const e of entries) {
        if (!before.has(e.userId)) continue;
        upd.run(e.up, e.down, e.up + e.down, now, e.userId);
        act.run(now, now, e.userId);
        log.run(bucket, e.userId, e.protocol, e.up, e.down);
      }
    })();
    const after = statuses();
    for (const [id, b] of before) {
      const a = after.get(id);
      if (a !== undefined && a !== b) return true;
    }
    return false;
  }

  /** Applies periodic quota resets. Returns usernames that were reset. */
  applyPeriodicResets(now = Date.now()): string[] {
    const done: string[] = [];
    // only users with a reset period: the periodic tick no longer reads and maps the whole table
    const rows = this.db.prepare("SELECT id, username, reset_period, last_reset_at, created_at FROM users WHERE reset_period != 'none'").all() as any[];
    for (const u of rows) {
      const start = periodStart(u.reset_period, now);
      if (start === null) continue;
      if ((u.last_reset_at ?? u.created_at) < start) {
        this.resetTraffic(u.id, false);
        done.push(u.username);
      }
    }
    if (done.length) this.changed();
    return done;
  }

  /**
   * Detect status transitions caused by time passing (expiry) — compares with the last known snapshot.
   * Reads only the columns the status needs: this runs on every 30-second tick, so it never materialises
   * whole user rows (with the JSON selection columns) for the whole table.
   */
  private lastStatuses = new Map<number, EffectiveStatus>();
  statusTransitions(): Array<{ user: { id: number; username: string; expireAt: number | null; lastResetAt: number | null }; from: EffectiveStatus | undefined; to: EffectiveStatus }> {
    const out: Array<{ user: { id: number; username: string; expireAt: number | null; lastResetAt: number | null }; from: EffectiveStatus | undefined; to: EffectiveStatus }> = [];
    const seen = new Set<number>();
    const rows = this.db
      .prepare('SELECT id, username, status, expire_at, quota_bytes, used_up, used_down, start_on_first_use, activated_at, last_reset_at FROM users')
      .all() as any[];
    for (const r of rows) {
      const status = effectiveStatus(r);
      seen.add(r.id);
      const prev = this.lastStatuses.get(r.id);
      if (prev !== status) {
        if (prev !== undefined) out.push({ user: { id: r.id, username: r.username, expireAt: r.expire_at, lastResetAt: r.last_reset_at }, from: prev, to: status });
        this.lastStatuses.set(r.id, status);
      }
    }
    for (const id of [...this.lastStatuses.keys()]) if (!seen.has(id)) this.lastStatuses.delete(id);
    return out;
  }

  counts() {
    const c = { total: 0, active: 0, on_hold: 0, suspended: 0, expired: 0, limited: 0 };
    const now = Date.now();
    const rows = this.db
      .prepare(
        `SELECT (CASE WHEN status = 'suspended' THEN 'suspended'
                      WHEN expire_at > 0 AND expire_at <= ? THEN 'expired'
                      WHEN quota_bytes > 0 AND used_up + used_down >= quota_bytes THEN 'limited'
                      WHEN start_on_first_use = 1 AND activated_at IS NULL THEN 'on_hold'
                      ELSE 'active' END) AS s, COUNT(*) n
           FROM users GROUP BY s`
      )
      .all(now) as Array<{ s: string; n: number }>;
    for (const r of rows) {
      c.total += r.n;
      if (Object.prototype.hasOwnProperty.call(c, r.s)) (c as any)[r.s] = r.n;
    }
    return c;
  }
}
