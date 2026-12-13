import crypto from 'node:crypto';
import type { DB } from '../db/database.js';
import type { UserRow } from '../modules/users/service.js';
import { parseEmail } from '../adapters/xray/config.js';
import type { IpInfo, IpInfoService } from './ipinfo.js';

/**
 * Connection tracking and the simultaneous-connection limit.
 *
 * What a "connection" is here:
 *  - Xray side: one real TCP connection relayed by the panel gateway to an Xray inbound. Its identity is a random
 *    UUID created when the gateway accepts the connection — never the source IP. The core is asked (StatsService)
 *    which email is online from which IPs; that answer only *names* the user of a tunnel, it does not create one.
 *  - MTProto side: one obfuscated2 handshake; the proxy secret names the user, exactly.
 *
 * Why the IP is not the identity: Iranian mobile carriers hand out a new public IP after airplane mode. The TCP
 * connection either survives (same session, no new record) or dies (its tunnel closes and its record ends). Only a
 * *new accepted connection* creates a new session, so an IP change alone can neither add a session nor cut the user.
 *
 * Attribution is deliberately conservative: a tunnel is assigned to a user only when the core reports exactly one
 * user on that IP for that protocol/inbound. When several users share one public IP (CGNAT), those tunnels are
 * marked `shared` and stay unattributed — the panel never guesses, and the limit never kills an ambiguous tunnel.
 */

export interface TunnelSessionLike {
  id: string;
  ip: string;
  protocol: string;
  inboundTag: string;
  startedAt: number;
  close(): void;
}

export interface GatewayLike {
  listTunnels(): TunnelSessionLike[];
  closeTunnel(id: string): boolean;
}

export interface XraySource {
  state: string;
  onlineDetails(): Promise<Array<{ email: string; ips: Array<{ ip: string; lastSeen: number }> }>>;
}

export interface MtprotoSessionLike {
  id: string;
  userId: number;
  ip: string;
  startedAt: number;
  close(): void;
}

export interface MtprotoSource {
  activeSessions(): MtprotoSessionLike[];
}

export interface ConnDeps {
  db: DB;
  gateway(): GatewayLike | null;
  xray: XraySource;
  mtproto: MtprotoSource;
  users(): { get(id: number): UserRow | null; all(): UserRow[] };
  inbounds(): Array<{ tag: string; protocol: string }>;
  geo: IpInfoService;
  geoEnabled(): boolean;
  historyDays(): number;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
}

export type CloseReason = 'normal' | 'connection_limit' | 'user_disabled' | 'expired' | 'server_restart' | 'network' | 'unknown';

export interface LiveSession {
  id: string;
  source: 'xray' | 'mtproto';
  userId: number | null;
  username: string | null;
  protocol: string;
  inboundTag: string;
  ip: string;
  startedAt: number;
  lastSeenAt: number;
  country: string | null;
  isp: string | null;
  org: string | null;
  asn: string | null;
  /** The core named exactly one user for this tunnel. */
  attributable: boolean;
  /** Several users share this source IP: the tunnel is real, its owner is unknown. */
  shared: boolean;
  close: () => void;
}

export interface ConnectionRow {
  id: string;
  /** Which adapter accepted this session: the gateway relay (Xray) or the MTProto handshake. */
  source: 'xray' | 'mtproto';
  userId: number | null;
  username: string | null;
  protocol: string;
  inboundTag: string;
  sourceIp: string | null;
  isp: string | null;
  org: string | null;
  asn: string | null;
  country: string | null;
  startedAt: number;
  lastSeenAt: number;
  durationMs: number;
  status: 'active' | 'closed';
  closeReason: CloseReason | null;
  attributable: boolean;
  shared: boolean;
}

export interface ListOptions {
  search?: string;
  /** Exact user id (the UI's user filter). */
  userId?: number;
  /** Exact source IP (the UI's IP filter); a prefix/partial match stays in `search`. */
  ip?: string;
  isp?: string;
  country?: string;
  protocol?: string;
  sort?: 'newest' | 'oldest' | 'user' | 'duration';
}

const DAY = 86_400_000;

export class ConnectionService {
  private live = new Map<string, LiveSession>();
  private polling = false;
  private lastPollAt = 0;
  private lastPollError: string | null = null;
  /** session ids waiting for a geo answer, per IP (the answer can arrive after the session ended) */
  private pendingGeo = new Map<string, Set<string>>();
  /** Incremented when a connection is refused (new tunnels closed) because a user's limit was full. */
  private rejectedSinceBoot = 0;

  constructor(private readonly d: ConnDeps) {
    this.recover();
  }

  /** Open rows from the previous process cannot still be live: close them honestly instead of showing stale data. */
  private recover() {
    try {
      const n = this.d.db
        .prepare("UPDATE connection_sessions SET ended_at = MAX(started_at, last_seen_at), close_reason = 'server_restart' WHERE ended_at IS NULL")
        .run().changes;
      if (n) this.d.log('info', `[conn] closed ${n} session row(s) left open by the previous process (server restart)`);
    } catch {
      /* database not migrated yet (first boot of an old snapshot) */
    }
  }

  // ------------------------------------------------------------------ polling

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.doPoll();
      this.lastPollAt = Date.now();
      this.lastPollError = null;
    } catch (e) {
      this.lastPollError = (e as Error).message;
      this.d.log('warn', `[conn] poll failed: ${this.lastPollError}`);
    } finally {
      this.polling = false;
    }
  }

  private async doPoll() {
    const now = Date.now();
    const gw = this.d.gateway();
    const tunnels = gw?.listTunnels() ?? [];
    const inboundProtocol = new Map(this.d.inbounds().map((i) => [i.tag, i.protocol]));
    const users = new Map(this.d.users().all().map((u) => [u.id, u]));

    // What the core says is online: email → userId/tag, per source IP. It names tunnels, it never counts them.
    const online: Array<{ userId: number; ip: string; protocol: string; tag: string }> = [];
    let statsOk = true;
    if (this.d.xray.state === 'running') {
      try {
        for (const e of await this.d.xray.onlineDetails()) {
          const p = parseEmail(e.email);
          if (!p || p.probe || !p.userId) continue;
          const protocol = inboundProtocol.get(p.tag) ?? '';
          for (const it of e.ips) if (it.ip) online.push({ userId: p.userId, ip: it.ip, protocol, tag: p.tag });
        }
      } catch (e) {
        // A core hiccup must not close real tunnels (their sockets are still open). The poll continues with an empty
        // online name list: no tunnel is newly attributed this round, and the header reports the failure honestly.
        statsOk = false;
        this.lastPollError = `xray online stats: ${(e as Error).message}`;
        this.d.log('warn', `[conn] ${this.lastPollError}`);
      }
    }

    // group tunnels by (IP, protocol, inbound) and name each group only when the core is unambiguous
    const groups = new Map<string, TunnelSessionLike[]>();
    for (const t of tunnels) {
      const k = `${t.ip}|${t.protocol}|${t.inboundTag}`;
      const g = groups.get(k) ?? [];
      g.push(t);
      groups.set(k, g);
    }
    const owner = new Map<string, { userId: number | null; shared: boolean }>();
    for (const [k, list] of groups) {
      const t = list[0];
      const candidates = online.filter(
        (o) => o.ip === t.ip && (!t.protocol || o.protocol === t.protocol) && (!t.inboundTag || o.tag === t.inboundTag)
      );
      const ids = [...new Set(candidates.map((c) => c.userId))];
      owner.set(k, { userId: ids.length === 1 ? ids[0] : null, shared: ids.length > 1 });
    }

    const seenTunnels = new Set<string>();
    for (const t of tunnels) {
      seenTunnels.add(t.id);
      const info = owner.get(`${t.ip}|${t.protocol}|${t.inboundTag}`);
      const u = info?.userId != null ? users.get(info.userId) ?? null : null;
      const prev = this.live.get(t.id);
      if (prev) {
        prev.lastSeenAt = now;
        if (prev.userId == null && u) this.name(prev, u);
        // the core may become unambiguous later: a shared flag set once must not stick for the whole session
        if (statsOk && info) prev.shared = info.shared;
        this.enrich(prev);
        continue;
      }
      const s: LiveSession = {
        id: t.id,
        source: 'xray',
        userId: u?.id ?? null,
        username: u?.username ?? null,
        protocol: t.protocol || (info?.userId != null ? online.find((o) => o.userId === info.userId && o.ip === t.ip)?.protocol ?? '' : ''),
        inboundTag: t.inboundTag,
        ip: t.ip,
        startedAt: t.startedAt,
        lastSeenAt: now,
        country: null,
        isp: null,
        org: null,
        asn: null,
        attributable: !!u,
        shared: info?.shared ?? false,
        close: () => gw?.closeTunnel(t.id)
      };
      this.enrich(s);
      this.live.set(s.id, s);
      this.insert(s);
    }

    // a tunnel the gateway no longer relays is really gone
    for (const [id, s] of [...this.live]) {
      if (s.source === 'xray' && !seenTunnels.has(id)) this.end(id, 'normal');
    }

    // MTProto: exact sessions from the handshake
    const mtSeen = new Set<string>();
    for (const m of this.d.mtproto.activeSessions()) {
      mtSeen.add(m.id);
      const prev = this.live.get(m.id);
      if (prev) {
        prev.lastSeenAt = now;
        this.enrich(prev);
        continue;
      }
      const u = users.get(m.userId) ?? null;
      const s: LiveSession = {
        id: m.id,
        source: 'mtproto',
        userId: m.userId,
        username: u?.username ?? null,
        protocol: 'mtproto',
        inboundTag: 'mtproto',
        ip: m.ip,
        startedAt: m.startedAt,
        lastSeenAt: now,
        country: null,
        isp: null,
        org: null,
        asn: null,
        attributable: true,
        shared: false,
        close: m.close
      };
      this.enrich(s);
      this.live.set(s.id, s);
      this.insert(s);
    }
    for (const [id, s] of [...this.live]) {
      if (s.source === 'mtproto' && !mtSeen.has(id)) this.end(id, 'normal');
    }

    // a user who is no longer allowed to connect cannot keep sessions alive
    for (const [id, s] of [...this.live]) {
      if (s.userId == null) continue;
      const u = users.get(s.userId);
      if (!u) {
        this.end(id, 'user_disabled');
        continue;
      }
      if (u.effectiveStatus === 'suspended') this.end(id, 'user_disabled');
      else if (u.effectiveStatus === 'expired' || u.effectiveStatus === 'limited') this.end(id, 'expired');
    }

    this.enforce(users);
    this.persistTouch();
  }

  /** Fills the operator/country of a session from the local cache (a background lookup starts on miss). */
  private enrich(s: LiveSession) {
    if (!this.d.geoEnabled() || !s.ip) return;
    const info = this.d.geo.peek(s.ip);
    this.applyGeo(s, info);
    if (info.state === 'pending') this.awaitGeo(s);
  }

  /** Copies geo data onto a session. A pending or failed answer never erases a value that is already known. */
  private applyGeo(s: LiveSession, info: IpInfo) {
    if (!info.country && !info.isp && !info.org && !info.asn) return;
    s.country = info.country;
    s.isp = info.isp;
    s.org = info.org;
    s.asn = info.asn;
  }

  /**
   * The provider answer usually comes after the poll that saw the IP. Remember the session id and write the answer
   * into its row when it arrives — even when the session ended meanwhile, so history keeps the IP data.
   */
  private awaitGeo(s: LiveSession) {
    const waiting = this.pendingGeo.get(s.ip);
    if (waiting) {
      waiting.add(s.id); // a lookup for this IP is already running; it writes for every id in the set
      return;
    }
    const ids = new Set([s.id]);
    this.pendingGeo.set(s.ip, ids);
    const lookup = (this.d.geo as { lookup?: (ip: string) => Promise<IpInfo> }).lookup;
    if (typeof lookup !== 'function') {
      this.pendingGeo.delete(s.ip);
      return;
    }
    void lookup
      .call(this.d.geo, s.ip)
      .then((info) => {
        if (info.state !== 'ok') return;
        for (const live of this.live.values()) if (live.ip === s.ip) this.applyGeo(live, info);
        try {
          const upd = this.d.db.prepare('UPDATE connection_sessions SET country = ?, isp = ?, org = ?, asn = ? WHERE id = ? AND country IS NULL');
          this.d.db.transaction(() => {
            for (const id of ids) upd.run(info.country, info.isp, info.org, info.asn, id);
          })();
        } catch {
          /* best effort: the live map is already updated */
        }
      })
      .catch(() => undefined)
      .finally(() => this.pendingGeo.delete(s.ip));
  }

  private name(s: LiveSession, u: UserRow) {
    s.userId = u.id;
    s.username = u.username;
    s.attributable = true;
    try {
      this.d.db.prepare('UPDATE connection_sessions SET user_id = ?, username = ? WHERE id = ?').run(u.id, u.username, s.id);
    } catch {
      /* best effort */
    }
  }

  // ------------------------------------------------------------------ limit

  /**
   * DISCONNECT policy: when a user has more live sessions than the limit, the newest extra ones are closed.
   * Allowed sessions are untouched. Ambiguous (shared-IP) sessions are never closed here.
   */
  private enforce(users: Map<number, UserRow>) {
    const byUser = new Map<number, LiveSession[]>();
    for (const s of this.live.values()) {
      if (s.userId == null) continue;
      const arr = byUser.get(s.userId) ?? [];
      arr.push(s);
      byUser.set(s.userId, arr);
    }
    for (const [userId, list] of byUser) {
      const u = users.get(userId);
      if (!u || !u.connLimitEnabled || u.deviceLimit <= 0) continue;
      if (list.length <= u.deviceLimit) continue;
      list.sort((a, b) => a.startedAt - b.startedAt);
      const extra = list.slice(u.deviceLimit);
      for (const s of extra) {
        this.d.log('warn', `[conn] user ${u.username}: connection limit ${u.deviceLimit} reached; closing the newest session (${s.protocol || 'xray'} from ${s.ip})`);
        this.reject(userId, u.username, s.ip, s.protocol, 'connection_limit');
        this.end(s.id, 'connection_limit');
      }
    }
  }

  private reject(userId: number, username: string, ip: string | null, protocol: string, reason: string) {
    this.rejectedSinceBoot++;
    try {
      this.d.db.prepare('INSERT INTO connection_rejections(ts, user_id, username, source_ip, protocol, reason) VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), userId, username, ip, protocol, reason);
    } catch {
      /* history is best-effort */
    }
  }

  // ------------------------------------------------------------------ persistence

  private insert(s: LiveSession) {
    try {
      this.d.db
        .prepare(
          `INSERT OR IGNORE INTO connection_sessions(id, user_id, username, protocol, inbound_tag, source_ip, country, isp, org, asn, started_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(s.id, s.userId, s.username ?? '', s.protocol, s.inboundTag, s.ip, s.country, s.isp, s.org, s.asn, s.startedAt, s.lastSeenAt);
    } catch {
      /* the live map is still correct; the database row is best-effort */
    }
  }

  private persistTouch() {
    try {
      const upd = this.d.db.prepare('UPDATE connection_sessions SET last_seen_at = ?, country = ?, isp = ?, org = ?, asn = ? WHERE id = ? AND ended_at IS NULL');
      this.d.db.transaction(() => {
        for (const s of this.live.values()) upd.run(s.lastSeenAt, s.country, s.isp, s.org, s.asn, s.id);
      })();
    } catch {
      /* ignore */
    }
  }

  private end(id: string, reason: CloseReason) {
    const s = this.live.get(id);
    if (!s) return;
    this.live.delete(id);
    try {
      s.close();
    } catch {
      /* already closed */
    }
    try {
      this.d.db
        .prepare('UPDATE connection_sessions SET ended_at = ?, close_reason = ?, last_seen_at = ?, country = ?, isp = ?, org = ?, asn = ? WHERE id = ?')
        .run(Date.now(), reason, s.lastSeenAt, s.country, s.isp, s.org, s.asn, id);
    } catch {
      /* ignore */
    }
  }

  /** Admin action: close one live connection. */
  disconnect(id: string): boolean {
    if (!this.live.has(id)) return false;
    this.end(id, 'normal');
    return true;
  }

  /** Admin action: close every live connection of one user. Other users are not touched. */
  disconnectUser(userId: number): number {
    let n = 0;
    for (const [id, s] of [...this.live]) {
      if (s.userId === userId) {
        this.end(id, 'normal');
        n++;
      }
    }
    return n;
  }

  /** Called when a user is deleted/suspended: release capacity at once, do not wait for the next poll. */
  revokeUser(userId: number, reason: CloseReason = 'user_disabled') {
    for (const [id, s] of [...this.live]) if (s.userId === userId) this.end(id, reason);
  }

  /** Retention. Returns the number of removed rows. */
  prune(): number {
    const days = this.d.historyDays();
    const cutoff = Date.now() - days * DAY;
    let n = 0;
    try {
      n += this.d.db.prepare('DELETE FROM connection_sessions WHERE ended_at IS NOT NULL AND ended_at < ?').run(cutoff).changes;
      n += this.d.db.prepare('DELETE FROM connection_rejections WHERE ts < ?').run(cutoff).changes;
    } catch {
      /* ignore */
    }
    return n;
  }

  // ------------------------------------------------------------------ read API

  private row(s: LiveSession): ConnectionRow {
    return {
      id: s.id,
      source: s.source,
      userId: s.userId,
      username: s.username,
      protocol: s.protocol,
      inboundTag: s.inboundTag,
      sourceIp: s.ip || null,
      isp: s.isp,
      org: s.org,
      asn: s.asn,
      country: s.country,
      startedAt: s.startedAt,
      lastSeenAt: s.lastSeenAt,
      durationMs: Math.max(0, Date.now() - s.startedAt),
      status: 'active',
      closeReason: null,
      attributable: s.attributable,
      shared: s.shared
    };
  }

  list(opts: ListOptions = {}): { items: ConnectionRow[]; total: number; unattributed: number; shared: number; measuredAt: number | null } {
    let rows = [...this.live.values()].map((s) => this.row(s));
    const unattributed = rows.filter((r) => r.userId == null).length;
    const shared = rows.filter((r) => r.shared).length;
    if (opts.search) {
      const q = opts.search.toLowerCase();
      rows = rows.filter((r) => (r.username ?? '').toLowerCase().includes(q) || (r.sourceIp ?? '').toLowerCase().includes(q) || (r.isp ?? '').toLowerCase().includes(q) || (r.asn ?? '').toLowerCase().includes(q));
    }
    if (opts.userId != null) rows = rows.filter((r) => r.userId === opts.userId);
    if (opts.ip) rows = rows.filter((r) => (r.sourceIp ?? '') === opts.ip);
    if (opts.isp) rows = rows.filter((r) => (r.isp ?? '') === opts.isp);
    if (opts.country) rows = rows.filter((r) => (r.country ?? '') === opts.country);
    if (opts.protocol) rows = rows.filter((r) => r.protocol === opts.protocol);
    const sort = opts.sort ?? 'newest';
    rows.sort(
      sort === 'oldest'
        ? (a, b) => a.startedAt - b.startedAt
        : sort === 'user'
          ? (a, b) => (a.username ?? '\uffff').localeCompare(b.username ?? '\uffff')
          : sort === 'duration'
            ? (a, b) => b.durationMs - a.durationMs
            : (a, b) => b.startedAt - a.startedAt
    );
    return { items: rows, total: rows.length, unattributed, shared, measuredAt: this.lastPollAt || null };
  }

  /** Real filters built from the current sessions' own values (never a fixed country list). */
  facets() {
    const isps = new Map<string, number>();
    const countries = new Map<string, number>();
    const protocols = new Map<string, number>();
    for (const s of this.live.values()) {
      if (s.isp) isps.set(s.isp, (isps.get(s.isp) ?? 0) + 1);
      if (s.country) countries.set(s.country, (countries.get(s.country) ?? 0) + 1);
      if (s.protocol) protocols.set(s.protocol, (protocols.get(s.protocol) ?? 0) + 1);
    }
    return {
      isps: [...isps].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count),
      countries: [...countries].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count),
      protocols: [...protocols].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count)
    };
  }

  /**
   * Live count and limit state of many users in one pass over the live sessions: the users list used to scan
   * every session (and re-read every user row) once per user.
   */
  summaries(users: Array<{ id: number; deviceLimit: number; connLimitEnabled: boolean }>): Map<number, { active: number; enabled: boolean; limit: number; remaining: number | null; status: string }> {
    const counts = new Map<number, number>();
    for (const s of this.live.values()) {
      if (s.userId == null) continue;
      counts.set(s.userId, (counts.get(s.userId) ?? 0) + 1);
    }
    const out = new Map<number, { active: number; enabled: boolean; limit: number; remaining: number | null; status: string }>();
    for (const u of users) {
      const n = counts.get(u.id) ?? 0;
      const limit = u.deviceLimit || 0;
      const enabled = !!u.connLimitEnabled && limit > 0;
      out.set(u.id, {
        active: n,
        enabled,
        limit,
        remaining: enabled ? Math.max(0, limit - n) : null,
        status: !enabled ? 'off' : n > limit ? 'over' : n === limit ? 'at_limit' : 'ok'
      });
    }
    return out;
  }

  /** Live count and limit state of one user. */
  userSummary(userId: number) {
    const u = this.d.users().get(userId);
    const active = [...this.live.values()].filter((s) => s.userId === userId);
    const limit = u?.deviceLimit ?? 0;
    const enabled = !!u?.connLimitEnabled && limit > 0;
    return {
      active: active.length,
      enabled,
      limit,
      remaining: enabled ? Math.max(0, limit - active.length) : null,
      status: !enabled ? 'off' : active.length > limit ? 'over' : active.length === limit ? 'at_limit' : 'ok',
      ips: [...new Set(active.map((s) => s.ip).filter(Boolean))]
    };
  }

  /** Durable history (survives a panel or Xray restart). */
  history(opts: { userId?: number; page?: number; pageSize?: number; search?: string; ip?: string }): { items: any[]; total: number } {
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, opts.pageSize ?? 25));
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.userId != null) {
      where.push('user_id = ?');
      args.push(opts.userId);
    }
    if (opts.ip) {
      where.push('source_ip = ?');
      args.push(opts.ip);
    }
    if (opts.search) {
      where.push('(username LIKE ? OR source_ip LIKE ? OR isp LIKE ?)');
      const q = `%${opts.search}%`;
      args.push(q, q, q);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    let total = 0;
    let items: any[] = [];
    try {
      total = (this.d.db.prepare(`SELECT COUNT(*) c FROM connection_sessions ${w}`).get(...args) as { c: number }).c;
      items = this.d.db
        .prepare(`SELECT * FROM connection_sessions ${w} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
        .all(...args, pageSize, (page - 1) * pageSize) as any[];
      // The table has no source column: mtproto is the only non-gateway writer (it stores protocol 'mtproto'),
      // so any other protocol was relayed by the Xray gateway. Exposed so both tabs read the same field.
      items = items.map((r) => ({ ...r, source: r.protocol === 'mtproto' ? 'mtproto' : 'xray' }));
    } catch {
      /* not migrated */
    }
    return { items, total };
  }

  /** Numbers for the dashboard and the Online page header. */
  stats() {
    let rejected24h = 0;
    try {
      rejected24h = (this.d.db.prepare('SELECT COUNT(*) c FROM connection_rejections WHERE ts > ?').get(Date.now() - DAY) as { c: number }).c;
    } catch {
      /* ignore */
    }
    const users = new Set<number>();
    const ips = new Set<string>();
    for (const s of this.live.values()) {
      if (s.userId != null) users.add(s.userId);
      if (s.ip) ips.add(s.ip);
    }
    return {
      activeSessions: this.live.size,
      activeUsers: users.size,
      uniqueIps: ips.size,
      rejected24h,
      rejectedSinceBoot: this.rejectedSinceBoot,
      unattributed: [...this.live.values()].filter((s) => s.userId == null).length,
      shared: [...this.live.values()].filter((s) => s.shared).length,
      measuredAt: this.lastPollAt || null,
      error: this.lastPollError
    };
  }

  /** Session ids that are live right now (used by tests and diagnostics). */
  liveIds(): string[] {
    return [...this.live.keys()];
  }
}

/** Stable key for the unique index of an observed session (no IP inside: identity is the connection id). */
export function sessionKey(source: string, id: string): string {
  return `${source}:${id}`;
}

export function randomSessionId(): string {
  return crypto.randomUUID();
}
