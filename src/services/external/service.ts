import crypto from 'node:crypto';
import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import type { ConfigEntry } from '../../adapters/types.js';
import { paramsFor, parseShareLink } from '../../adapters/xray/config.js';
import { checkPanelUrl, ExternalPanelClient, ExternalPanelError, type ExternalConfig } from './client.js';

export type PanelStatus = 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'AUTH_ERROR' | 'SYNC_ERROR' | 'UNKNOWN';

export interface PanelRow {
  id: number;
  name: string;
  url: string;
  enabled: boolean;
  connectionType: string;
  status: PanelStatus;
  lastOkAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  lastSyncAt: number | null;
  lastSyncOkAt: number | null;
  createdAt: number;
  updatedAt: number;
  username: string | null;
}

/** Snapshot older than this is still served (marked stale) instead of dropping the source. */
export const SNAPSHOT_TTL_MS = 6 * 3600_000;
export const SNAPSHOT_MAX_AGE_MS = 14 * 86_400_000;

interface SyncResult {
  jobId: number;
  status: 'ok' | 'error' | 'skipped';
  users: number;
  changed: number;
  removed: number;
  configs: number;
  error?: string;
}

const now = () => Date.now();

export class ExternalPanelService {
  private readonly inflight = new Map<number, Promise<SyncResult>>();
  private readonly clients = new Map<number, { client: ExternalPanelClient; key: string }>();

  constructor(
    private readonly db: DB,
    private readonly box: SecretBox,
    private readonly log: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void = () => {},
    private readonly fetchImpl?: typeof fetch,
    private readonly allowPrivate = false
  ) {}

  /** Production: full DNS + SSRF check. Tests: shape only, so no resolver is involved. */
  private async checkUrl(raw: string) {
    if (!this.allowPrivate) return checkPanelUrl(raw);
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false as const, reason: 'the panel URL must use https' };
      return { ok: true as const, base: u.origin, host: u.hostname };
    } catch {
      return { ok: false as const, reason: 'invalid URL' };
    }
  }

  // ------------------------------------------------------------------ reads
  list(): PanelRow[] {
    const rows = this.db.prepare('SELECT * FROM external_panels ORDER BY id').all() as any[];
    const creds = new Map(
      (this.db.prepare('SELECT panel_id, username FROM external_panel_credentials').all() as any[]).map((r) => [r.panel_id, r.username])
    );
    return rows.map((r) => this.mapRow(r, creds.get(r.id) ?? null));
  }

  get(id: number): PanelRow | null {
    const r = this.db.prepare('SELECT * FROM external_panels WHERE id = ?').get(id) as any;
    if (!r) return null;
    const c = this.db.prepare('SELECT username FROM external_panel_credentials WHERE panel_id = ?').get(id) as any;
    return this.mapRow(r, c?.username ?? null);
  }

  private mapRow(r: any, username: string | null): PanelRow {
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      enabled: !!r.enabled,
      connectionType: r.connection_type,
      status: r.status as PanelStatus,
      lastOkAt: r.last_ok_at ?? null,
      lastError: r.last_error ?? null,
      lastErrorAt: r.last_error_at ?? null,
      lastSyncAt: r.last_sync_at ?? null,
      lastSyncOkAt: r.last_sync_ok_at ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      username
    };
  }

  usersOf(panelId: number) {
    const rows = this.db
      .prepare(
        `SELECT eu.*, m.user_id AS mapped_user_id, u.username AS mapped_username,
                (SELECT COUNT(*) FROM external_config_snapshots s WHERE s.panel_id = eu.panel_id AND s.external_user_id = eu.external_id) AS snapshot_count
           FROM external_users eu
           LEFT JOIN user_panel_mappings m ON m.panel_id = eu.panel_id AND m.external_user_id = eu.external_id
           LEFT JOIN users u ON u.id = m.user_id
          WHERE eu.panel_id = ?
          ORDER BY eu.username`
      )
      .all(panelId) as any[];
    return rows.map((r) => ({
      id: r.id,
      externalId: r.external_id,
      username: r.username,
      status: r.status,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      removedAt: r.removed_at ?? null,
      snapshotCount: r.snapshot_count ?? 0,
      mappedUserId: r.mapped_user_id ?? null,
      mappedUsername: r.mapped_username ?? null
    }));
  }

  health(panelId: number, limit = 50) {
    return this.db
      .prepare('SELECT ts, status, latency_ms, users, error FROM external_panel_health WHERE panel_id = ? ORDER BY ts DESC LIMIT ?')
      .all(panelId, Math.min(Math.max(limit, 1), 200)) as any[];
  }

  logs(panelId: number, limit = 100) {
    return this.db
      .prepare('SELECT ts, level, message, job_id FROM external_sync_logs WHERE panel_id = ? ORDER BY id DESC LIMIT ?')
      .all(panelId, Math.min(Math.max(limit, 1), 500)) as any[];
  }

  jobs(panelId: number, limit = 20) {
    return this.db
      .prepare('SELECT * FROM external_sync_jobs WHERE panel_id = ? ORDER BY id DESC LIMIT ?')
      .all(panelId, Math.min(Math.max(limit, 1), 100)) as any[];
  }

  summary() {
    const panels = this.list();
    const counts = this.db
      .prepare(
        `SELECT panel_id,
                (SELECT COUNT(*) FROM external_users eu WHERE eu.panel_id = p.id AND eu.removed_at IS NULL) AS users,
                (SELECT COUNT(*) FROM external_config_snapshots s WHERE s.panel_id = p.id) AS snapshots
           FROM external_panels p`
      )
      .all() as any[];
    const byId = new Map(counts.map((c) => [c.panel_id, c]));
    return panels.map((p) => ({ ...p, users: byId.get(p.id)?.users ?? 0, snapshots: byId.get(p.id)?.snapshots ?? 0 }));
  }

  // ------------------------------------------------------------------ writes
  async add(input: { name: string; url: string; username: string; password: string; connectionType?: string }): Promise<PanelRow> {
    const check = await this.checkUrl(input.url);
    if (!check.ok) throw new Error(check.reason || 'invalid panel URL');
    const t = now();
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare('INSERT INTO external_panels(name, url, enabled, connection_type, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(input.name.trim(), check.base!, 1, input.connectionType || 'arshia-panel', 'UNKNOWN', t, t);
      const id = Number(info.lastInsertRowid);
      this.db
        .prepare('INSERT INTO external_panel_credentials(panel_id, username, password_enc, updated_at) VALUES (?,?,?,?)')
        .run(id, input.username.trim(), this.box.encrypt(input.password), t);
      return id;
    });
    const id = tx();
    this.log('info', `external panel added: ${input.name}`, { panelId: id });
    return this.get(id)!;
  }

  async update(id: number, patch: { name?: string; url?: string; username?: string; password?: string; enabled?: boolean }): Promise<PanelRow> {
    const cur = this.get(id);
    if (!cur) throw new Error('panel not found');
    let url = cur.url;
    if (patch.url && patch.url !== cur.url) {
      const check = await this.checkUrl(patch.url);
      if (!check.ok) throw new Error(check.reason || 'invalid panel URL');
      url = check.base!;
    }
    const t = now();
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE external_panels SET name = ?, url = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run((patch.name ?? cur.name).trim(), url, (patch.enabled ?? cur.enabled) ? 1 : 0, t, id);
      if (patch.username || patch.password) {
        const row = this.db.prepare('SELECT username, password_enc FROM external_panel_credentials WHERE panel_id = ?').get(id) as any;
        const username = (patch.username ?? row?.username ?? '').trim();
        const enc = patch.password ? this.box.encrypt(patch.password) : (row?.password_enc ?? '');
        this.db
          .prepare('INSERT INTO external_panel_credentials(panel_id, username, password_enc, updated_at) VALUES (?,?,?,?) ON CONFLICT(panel_id) DO UPDATE SET username=excluded.username, password_enc=excluded.password_enc, updated_at=excluded.updated_at')
          .run(id, username, enc, t);
      }
    })();
    this.clients.delete(id); // a changed URL or credential must not reuse the old session
    return this.get(id)!;
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM external_panels WHERE id = ?').run(id);
    this.clients.delete(id);
    this.log('warn', 'external panel removed', { panelId: id });
  }

  // ------------------------------------------------------------------ connections
  private clientFor(id: number): ExternalPanelClient {
    const cred = this.db.prepare('SELECT username, password_enc FROM external_panel_credentials WHERE panel_id = ?').get(id) as any;
    const panel = this.db.prepare('SELECT url FROM external_panels WHERE id = ?').get(id) as any;
    if (!cred || !panel) throw new ExternalPanelError('panel or credentials missing', 'auth');
    const key = crypto.createHash('sha256').update(`${panel.url}|${cred.username}|${cred.password_enc}`).digest('hex').slice(0, 16);
    const hit = this.clients.get(id);
    if (hit && hit.key === key) return hit.client;
    const client = new ExternalPanelClient({
      baseUrl: panel.url,
      username: cred.username,
      password: this.box.decrypt(cred.password_enc),
      fetchImpl: this.fetchImpl,
      allowPrivate: this.allowPrivate
    });
    this.clients.set(id, { client, key });
    return client;
  }

  private setStatus(id: number, status: PanelStatus, error: string | null): void {
    this.db
      .prepare('UPDATE external_panels SET status = ?, last_error = ?, last_error_at = ?, last_ok_at = CASE WHEN ? = \'ONLINE\' THEN ? ELSE last_ok_at END, updated_at = ? WHERE id = ?')
      .run(status, error, error ? now() : null, status, now(), now(), id);
  }

  /** Test Connection: real login + real user fetch. Never returns credentials. */
  async test(id: number): Promise<{ ok: boolean; status: PanelStatus; users?: number; latencyMs?: number; error?: string }> {
    const panel = this.get(id);
    if (!panel) throw new Error('panel not found');
    if (!panel.enabled) return { ok: false, status: 'OFFLINE', error: 'the panel is disabled' };
    const t0 = Date.now();
    try {
      const probe = await this.clientFor(id).probe();
      const latencyMs = Date.now() - t0;
      this.db.prepare('INSERT INTO external_panel_health(panel_id, ts, status, latency_ms, users, error) VALUES (?,?,?,?,?,NULL)').run(id, now(), 'ONLINE', latencyMs, probe.users);
      this.setStatus(id, 'ONLINE', null);
      this.logS(id, null, 'info', `connection ok: ${probe.users} users in ${latencyMs}ms`);
      return { ok: true, status: 'ONLINE', users: probe.users, latencyMs };
    } catch (e) {
      const err = e as ExternalPanelError;
      const status: PanelStatus = err.code === 'auth' || err.code === 'totp' ? 'AUTH_ERROR' : err.code === 'timeout' || err.code === 'network' ? 'OFFLINE' : 'DEGRADED';
      this.db.prepare('INSERT INTO external_panel_health(panel_id, ts, status, latency_ms, users, error) VALUES (?,?,?,?,NULL,?)').run(id, now(), status, Date.now() - t0, err.message);
      this.setStatus(id, status, err.message);
      this.logS(id, null, 'error', `connection failed (${err.code}): ${err.message}`);
      return { ok: false, status, error: err.message };
    }
  }

  // ------------------------------------------------------------------ sync
  async sync(id: number, trigger: 'manual' | 'schedule' = 'manual'): Promise<SyncResult> {
    const running = this.inflight.get(id);
    if (running) return { jobId: 0, status: 'skipped', users: 0, changed: 0, removed: 0, configs: 0, error: 'a sync is already running for this panel' };
    const p = this.runSync(id, trigger).finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
    return p;
  }

  private async runSync(id: number, trigger: 'manual' | 'schedule'): Promise<SyncResult> {
    const panel = this.get(id);
    if (!panel) throw new Error('panel not found');
    if (!panel.enabled) return { jobId: 0, status: 'skipped', users: 0, changed: 0, removed: 0, configs: 0, error: 'panel disabled' };
    const startedAt = now();
    const jobId = Number(
      this.db.prepare('INSERT INTO external_sync_jobs(panel_id, trigger, started_at, status) VALUES (?,?,?,?)').run(id, trigger, startedAt, 'running').lastInsertRowid
    );
    this.db.prepare('UPDATE external_panels SET last_sync_at = ? WHERE id = ?').run(startedAt, id);
    try {
      const client = this.clientFor(id);
      const users = await client.users(); // an incomplete answer throws before anything is written
      let changed = 0;
      let removed = 0;
      let configs = 0;
      const seen = new Set<number>();
      for (const u of users) {
        seen.add(u.id);
        const existing = this.db.prepare('SELECT id, username, status FROM external_users WHERE panel_id = ? AND external_id = ?').get(id, u.id) as any;
        if (!existing) {
          this.db
            .prepare('INSERT INTO external_users(panel_id, external_id, username, status, first_seen_at, last_seen_at, raw_json) VALUES (?,?,?,?,?,?,?)')
            .run(id, u.id, u.username, u.status, startedAt, startedAt, JSON.stringify(u.raw).slice(0, 4000));
          changed++;
        } else {
          this.db.prepare('UPDATE external_users SET username = ?, status = ?, last_seen_at = ?, removed_at = NULL WHERE id = ?').run(u.username, u.status, startedAt, existing.id);
          if (existing.username !== u.username || existing.status !== u.status) changed++;
        }
        let list: ExternalConfig[];
        try {
          list = await client.configs(u.id);
        } catch (e) {
          this.logS(id, jobId, 'warn', `configs for ${u.username} failed: ${(e as Error).message}`);
          continue; // keep the previous snapshot for this user
        }
        configs += list.length;
        const hash = crypto.createHash('sha256').update(JSON.stringify(list.map((c) => c.link).sort())).digest('hex');
        const last = this.db
          .prepare('SELECT hash FROM external_config_snapshots WHERE panel_id = ? AND external_user_id = ? ORDER BY fetched_at DESC LIMIT 1')
          .get(id, u.id) as any;
        if (!last || last.hash !== hash) {
          this.db
            .prepare('INSERT OR IGNORE INTO external_config_snapshots(panel_id, external_user_id, fetched_at, hash, configs_json) VALUES (?,?,?,?,?)')
            .run(id, u.id, startedAt, hash, JSON.stringify(list));
        }
      }
      // Users that disappeared are only marked once the panel answered completely.
      const rows = this.db.prepare('SELECT id, external_id, username FROM external_users WHERE panel_id = ? AND removed_at IS NULL').all(id) as any[];
      for (const r of rows) {
        if (!seen.has(r.external_id)) {
          this.db.prepare('UPDATE external_users SET removed_at = ? WHERE id = ?').run(startedAt, r.id);
          removed++;
          this.logS(id, jobId, 'warn', `user ${r.username} is no longer on the external panel`);
        }
      }
      this.db
        .prepare('UPDATE external_sync_jobs SET finished_at = ?, status = ?, users_seen = ?, users_changed = ?, users_removed = ?, configs = ? WHERE id = ?')
        .run(now(), 'ok', users.length, changed, removed, configs, jobId);
      this.db.prepare('UPDATE external_panels SET last_sync_ok_at = ?, status = ?, last_error = NULL WHERE id = ?').run(now(), 'ONLINE', id);
      this.logS(id, jobId, 'info', `sync ok: ${users.length} users, ${changed} changed, ${removed} removed, ${configs} configs`);
      return { jobId, status: 'ok', users: users.length, changed, removed, configs };
    } catch (e) {
      const err = e as ExternalPanelError;
      const status: PanelStatus = err.code === 'auth' || err.code === 'totp' ? 'AUTH_ERROR' : 'SYNC_ERROR';
      this.db.prepare('UPDATE external_sync_jobs SET finished_at = ?, status = ?, error = ? WHERE id = ?').run(now(), 'error', err.message, jobId);
      this.setStatus(id, status, err.message);
      this.logS(id, jobId, 'error', `sync failed (${err.code}): ${err.message}`);
      return { jobId, status: 'error', users: 0, changed: 0, removed: 0, configs: 0, error: err.message };
    }
  }

  private logS(panelId: number, jobId: number | null, level: 'info' | 'warn' | 'error', message: string): void {
    this.db.prepare('INSERT INTO external_sync_logs(panel_id, job_id, ts, level, message) VALUES (?,?,?,?,?)').run(panelId, jobId, now(), level, message.slice(0, 500));
    this.log(level, `[panel ${panelId}] ${message}`);
  }

  /** Periodic sync for every enabled panel. Overlapping runs are refused by inflight. */
  startScheduler(minutesBetweenRuns = 15): () => void {
    const every = Math.max(minutesBetweenRuns, 1) * 60_000;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      for (const p of this.list()) {
        if (!p.enabled) continue;
        if (p.lastSyncAt && now() - p.lastSyncAt < every - 5_000) continue;
        try { await this.sync(p.id, 'schedule'); } catch (e) { this.log('error', `scheduled sync failed for panel ${p.id}: ${(e as Error).message}`); }
      }
    };
    const timer = setInterval(() => { void tick(); }, Math.min(every, 60_000));
    timer.unref?.();
    void tick();
    return () => { stopped = true; clearInterval(timer); };
  }

  // ------------------------------------------------------------------ mapping
  map(panelId: number, externalId: number, userId: number, linkedBy = 'admin'): void {
    const u = this.db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!u) throw new Error('user not found');
    this.db
      .prepare('INSERT INTO user_panel_mappings(user_id, panel_id, external_user_id, linked_by, created_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id, panel_id) DO UPDATE SET external_user_id = excluded.external_user_id, linked_by = excluded.linked_by')
      .run(userId, panelId, externalId, linkedBy, now());
  }

  unmap(userId: number, panelId: number): void {
    this.db.prepare('DELETE FROM user_panel_mappings WHERE user_id = ? AND panel_id = ?').run(userId, panelId);
  }

  /** Maps every local user whose username matches exactly one external user (explicit, admin-triggered). */
  autoMap(panelId: number): { mapped: number; ambiguous: number } {
    const ext = this.db.prepare('SELECT external_id, username FROM external_users WHERE panel_id = ? AND removed_at IS NULL').all(panelId) as any[];
    const local = this.db.prepare('SELECT id, username FROM users').all() as any[];
    const byName = new Map<string, any[]>();
    for (const e of ext) byName.set(e.username, [...(byName.get(e.username) ?? []), e]);
    let mapped = 0;
    let ambiguous = 0;
    for (const l of local) {
      const hits = byName.get(l.username) ?? [];
      if (hits.length === 1) {
        this.map(panelId, hits[0].external_id, l.id, 'username');
        mapped++;
      } else if (hits.length > 1) ambiguous++;
    }
    return { mapped, ambiguous };
  }

  // ------------------------------------------------------------------ aggregation
  /** Latest snapshot for one external user, or null. Stale-but-valid snapshots are served within the max age. */
  latestSnapshot(panelId: number, externalId: number): { fetchedAt: number; configs: ExternalConfig[]; stale: boolean } | null {
    const r = this.db
      .prepare('SELECT fetched_at, configs_json FROM external_config_snapshots WHERE panel_id = ? AND external_user_id = ? ORDER BY fetched_at DESC LIMIT 1')
      .get(panelId, externalId) as any;
    if (!r) return null;
    if (now() - r.fetched_at > SNAPSHOT_MAX_AGE_MS) return null;
    try {
      return { fetchedAt: r.fetched_at, configs: JSON.parse(r.configs_json), stale: now() - r.fetched_at > SNAPSHOT_TTL_MS };
    } catch {
      return null;
    }
  }

  /** Raw external links allowed for this local user, deduplicated — used by the unified subscription. */
  linksFor(userId: number): Array<{ panelId: number; fetchedAt: number; stale: boolean; configs: ExternalConfig[] }> {
    const rows = this.db
      .prepare(
        `SELECT m.panel_id, m.external_user_id, p.enabled
           FROM user_panel_mappings m JOIN external_panels p ON p.id = m.panel_id
          WHERE m.user_id = ?`
      )
      .all(userId) as any[];
    const out = [];
    for (const r of rows) {
      if (!r.enabled) continue;
      const snap = this.latestSnapshot(r.panel_id, r.external_user_id);
      if (!snap) continue; // no verified data: never invent configs
      out.push({ panelId: r.panel_id, fetchedAt: snap.fetchedAt, stale: snap.stale, configs: snap.configs });
    }
    return out;
  }

  /** Turns external links into the same ConfigEntry shape the local pipeline uses, dropping what cannot be parsed. */
  entriesFor(userId: number): ConfigEntry[] {
    const seen = new Set<string>();
    const out: ConfigEntry[] = [];
    for (const source of this.linksFor(userId)) {
      for (const c of source.configs) {
        const key = crypto.createHash('sha256').update(c.link).digest('hex');
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = entryFromLink(c.link, c.remark);
        if (!entry) {
          this.log('warn', `external config dropped (unsupported): ${c.protocol}`);
          continue;
        }
        out.push(entry);
      }
    }
    return out;
  }
}

/** Builds a ConfigEntry from a real share link, never rewriting the address/port/credentials. */
export function entryFromLink(link: string, remark = ''): ConfigEntry | null {
  const scheme = link.split('://')[0]?.toLowerCase();
  if (scheme === 'sudoku') {
    return { protocol: 'sudoku', transport: 'raw', variant: 'Sudoku', remark: remark || 'Sudoku', link, params: {}, inboundTag: 'external-sudoku' } as unknown as ConfigEntry;
  }
  try {
    if (scheme === 'vless' || scheme === 'vmess' || scheme === 'trojan' || scheme === 'ss') {
      const p = parseShareLink(link);
      const ep = {
        serverId: null,
        name: 'external',
        address: p.address,
        port: p.port,
        tls: !!p.tls,
        sni: p.sni || '',
        hostHeader: p.host || '',
        fingerprint: p.fingerprint || 'chrome',
        pathPrefix: p.path || ''
      };
      return {
        protocol: p.protocol,
        transport: p.transport,
        variant: p.variant ?? 'External',
        remark: remark || `External · ${p.address}`,
        link,
        params: p as unknown as Record<string, any>,
        inboundTag: 'external',
        endpoint: ep
      } as ConfigEntry;
    }
  } catch {
    return null;
  }
  // Not an Xray-family link (hysteria2/tuic/...): keep it for plain/base64 exports only.
  return { protocol: scheme || 'unknown', transport: 'raw', variant: 'External', remark: remark || 'External', link, params: {}, inboundTag: 'external' } as unknown as ConfigEntry;
}

export { paramsFor };
