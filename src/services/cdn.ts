import type { DB } from '../db/database.js';
import type { SecretBox } from '../security/crypto.js';
import {
  getProvider,
  PROVIDER_IDS,
  type CdnProvider,
  type ProviderRecord,
  type ProviderZone,
  type ProviderId,
  type RecordInput
} from '../modules/cdn/providers/index.js';
import { checkNameservers, type NsCheckResult, type NsResolver } from '../modules/cdn/ns.js';

export class CdnError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'CdnError';
  }
}

export interface CdnAccountRow {
  id: number;
  name: string;
  provider: string;
  token_enc: string;
  enabled: number;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  last_checked_at: number | null;
  last_status: string;
  last_error: string | null;
}

export interface CdnDomainRow {
  id: number;
  account_id: number;
  name: string;
  provider_zone_id: string;
  status: string;
  enabled: number;
  ssl_mode: string | null;
  ssl_status: string;
  ns_expected: string;
  ns_actual: string;
  ns_propagation: string;
  ns_checked_at: number | null;
  proxy_mode: string;
  origin_ip: string | null;
  origin_port: number | null;
  origin_proto: string;
  created_at: number;
  updated_at: number;
}

export interface CdnOriginRow {
  id: number;
  domain_id: number;
  host: string;
  ip: string;
  port: number;
  proto: string;
  proxy: number;
  created_at: number;
}

export interface CdnServiceOptions {
  db: DB;
  box: SecretBox;
  /** Injected by tests; production uses the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected by tests; production resolves through the system resolver + 1.1.1.1 + 8.8.8.8. */
  resolvers?: NsResolver[];
  timeoutMs?: number;
}

const parseList = (raw: string): string[] => {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/**
 * CDN management: provider accounts (tokens encrypted at rest), the zones imported from them,
 * the origins behind those zones, and the live checks that tell the admin whether NS, SSL and
 * the proxy are actually in place.
 *
 * Nothing here invents state: every status field is either the provider's own answer or the
 * result of a real DNS lookup, and only the last successful check is cached.
 */
export class CdnService {
  private readonly db: DB;
  private readonly box: SecretBox;
  private readonly fetchImpl: typeof fetch;
  private readonly resolvers?: NsResolver[];
  private readonly timeoutMs: number;

  constructor(opts: CdnServiceOptions) {
    this.db = opts.db;
    this.box = opts.box;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
    this.resolvers = opts.resolvers;
    this.timeoutMs = opts.timeoutMs ?? 12_000;
  }

  // ---------------------------------------------------------------- accounts

  private row(id: number): CdnAccountRow {
    const r = this.db.prepare('SELECT * FROM cdn_accounts WHERE id = ?').get(id) as CdnAccountRow | undefined;
    if (!r) throw new CdnError(404, 'حساب CDN پیدا نشد');
    return r;
  }

  /** The provider client for an account. The token is decrypted here and nowhere else. */
  private client(account: CdnAccountRow): { provider: CdnProvider; ctx: { token: string; fetchImpl: typeof fetch; timeoutMs: number } } {
    const provider = getProvider(account.provider);
    let token: string;
    try {
      token = this.box.decrypt(account.token_enc);
    } catch {
      throw new CdnError(409, 'کلید API این حساب قابل خواندن نیست؛ کلید رمزنگاری پنل تغییر کرده است. توکن را دوباره وارد کنید.');
    }
    return { provider, ctx: { token, fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs } };
  }

  /** Never returns token_enc: the API surface has no field a token could leak through. */
  publicAccount(a: CdnAccountRow) {
    const domains = this.db.prepare('SELECT COUNT(*) AS n FROM cdn_domains WHERE account_id = ?').get(a.id) as { n: number };
    return {
      id: a.id,
      name: a.name,
      provider: a.provider,
      providerLabel: getProvider(a.provider).label,
      enabled: !!a.enabled,
      tokenSet: Boolean(a.token_enc),
      createdAt: a.created_at,
      updatedAt: a.updated_at,
      lastCheckedAt: a.last_checked_at,
      lastStatus: a.last_status,
      lastError: a.last_error,
      domainCount: Number(domains?.n ?? 0)
    };
  }

  listAccounts() {
    const rows = this.db.prepare('SELECT * FROM cdn_accounts ORDER BY id').all() as CdnAccountRow[];
    return rows.map((r) => this.publicAccount(r));
  }

  async createAccount(input: { name: string; provider: ProviderId; token: string; createdBy?: number | null }) {
    if (!PROVIDER_IDS.includes(input.provider)) throw new CdnError(400, 'سرویس‌دهنده پشتیبانی نمی‌شود');
    const dup = this.db.prepare('SELECT id FROM cdn_accounts WHERE name = ?').get(input.name);
    if (dup) throw new CdnError(409, 'حسابی با این نام از قبل وجود دارد');
    const provider = getProvider(input.provider);
    // A token that does not authenticate is rejected before anything is stored.
    const probe = await provider.verifyToken({ token: input.token, fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs });
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO cdn_accounts (name, provider, token_enc, enabled, created_by, created_at, updated_at, last_checked_at, last_status, last_error)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'ok', NULL)`
      )
      .run(input.name, input.provider, this.box.encrypt(input.token), input.createdBy ?? null, now, now, now);
    const row = this.row(Number(info.lastInsertRowid));
    return { account: this.publicAccount(row), verified: probe.ok };
  }

  updateAccount(id: number, patch: { name?: string; token?: string; enabled?: boolean }) {
    const cur = this.row(id);
    const sets: string[] = ['updated_at = ?'];
    const args: unknown[] = [Date.now()];
    if (patch.name !== undefined) {
      const dup = this.db.prepare('SELECT id FROM cdn_accounts WHERE name = ? AND id <> ?').get(patch.name, id);
      if (dup) throw new CdnError(409, 'نام حساب تکراری است');
      sets.push('name = ?');
      args.push(patch.name);
    }
    if (patch.token !== undefined && patch.token !== '') {
      sets.push('token_enc = ?', "last_status = 'unknown'", 'last_error = NULL');
      args.push(this.box.encrypt(patch.token));
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      args.push(patch.enabled ? 1 : 0);
    }
    args.push(id);
    this.db.prepare(`UPDATE cdn_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return this.publicAccount(this.row(id));
  }

  deleteAccount(id: number) {
    this.row(id);
    // Explicit child delete: the driver does not enable SQLite foreign keys by default.
    const domains = this.db.prepare('SELECT id FROM cdn_domains WHERE account_id = ?').all(id) as Array<{ id: number }>;
    for (const d of domains) this.db.prepare('DELETE FROM cdn_origins WHERE domain_id = ?').run(d.id);
    this.db.prepare('DELETE FROM cdn_domains WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM cdn_accounts WHERE id = ?').run(id);
    return { ok: true };
  }

  /** Live token check; records the outcome so the list can show a real status dot. */
  async testAccount(id: number) {
    const acc = this.row(id);
    const { provider, ctx } = this.client(acc);
    const now = Date.now();
    try {
      const r = await provider.verifyToken(ctx);
      this.db.prepare("UPDATE cdn_accounts SET last_checked_at = ?, last_status = 'ok', last_error = NULL, updated_at = ? WHERE id = ?").run(now, now, id);
      return { ok: true, account: r.account ?? null, checkedAt: now };
    } catch (e) {
      const err = e as Error;
      this.db.prepare("UPDATE cdn_accounts SET last_checked_at = ?, last_status = 'error', last_error = ?, updated_at = ? WHERE id = ?").run(now, err.message.slice(0, 300), now, id);
      throw e;
    }
  }

  async providerZones(accountId: number): Promise<ProviderZone[]> {
    const acc = this.row(accountId);
    const { provider, ctx } = this.client(acc);
    return provider.listZones(ctx);
  }

  // ----------------------------------------------------------------- domains

  private domainRow(id: number): CdnDomainRow {
    const r = this.db.prepare('SELECT * FROM cdn_domains WHERE id = ?').get(id) as CdnDomainRow | undefined;
    if (!r) throw new CdnError(404, 'دامنه پیدا نشد');
    return r;
  }

  publicDomain(d: CdnDomainRow) {
    const account = this.db.prepare('SELECT id, name, provider FROM cdn_accounts WHERE id = ?').get(d.account_id) as
      | { id: number; name: string; provider: string }
      | undefined;
    const origins = this.db.prepare('SELECT * FROM cdn_origins WHERE domain_id = ? ORDER BY id').all(d.id) as CdnOriginRow[];
    return {
      id: d.id,
      accountId: d.account_id,
      accountName: account?.name ?? null,
      provider: account?.provider ?? null,
      name: d.name,
      zoneId: d.provider_zone_id,
      status: d.status,
      enabled: !!d.enabled,
      sslMode: d.ssl_mode,
      sslStatus: d.ssl_status,
      nameservers: {
        expected: parseList(d.ns_expected),
        actual: parseList(d.ns_actual),
        propagation: d.ns_propagation,
        checkedAt: d.ns_checked_at
      },
      proxyMode: d.proxy_mode,
      origin: { ip: d.origin_ip, port: d.origin_port, proto: d.origin_proto },
      origins: origins.map((o) => this.publicOrigin(o)),
      createdAt: d.created_at,
      updatedAt: d.updated_at
    };
  }

  publicOrigin(o: CdnOriginRow) {
    return { id: o.id, host: o.host, ip: o.ip, port: o.port, proto: o.proto, proxy: !!o.proxy, createdAt: o.created_at };
  }

  listDomains(accountId?: number) {
    const rows = (
      accountId
        ? this.db.prepare('SELECT * FROM cdn_domains WHERE account_id = ? ORDER BY name').all(accountId)
        : this.db.prepare('SELECT * FROM cdn_domains ORDER BY name').all()
    ) as CdnDomainRow[];
    return rows.map((d) => this.publicDomain(d));
  }

  /** Imports a provider zone as a managed domain, carrying its real NS/SSL state. */
  async importZone(accountId: number, zoneId: string) {
    const acc = this.row(accountId);
    const { provider, ctx } = this.client(acc);
    const zone = await provider.getZone(ctx, zoneId);
    const dup = this.db.prepare('SELECT id FROM cdn_domains WHERE account_id = ? AND provider_zone_id = ?').get(accountId, zone.id);
    if (dup) throw new CdnError(409, 'این دامنه قبلاً به پنل اضافه شده است');
    const now = Date.now();
    const ssl = this.sslStatusOf(zone);
    const info = this.db
      .prepare(
        `INSERT INTO cdn_domains
           (account_id, name, provider_zone_id, status, enabled, ssl_mode, ssl_status, ns_expected, ns_actual, ns_propagation, ns_checked_at, proxy_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, '[]', 'unknown', NULL, ?, ?, ?)`
      )
      .run(accountId, zone.name, zone.id, zone.status, zone.sslMode, ssl, JSON.stringify(zone.nameservers), zone.paused ? 'dns_only' : 'proxied', now, now);
    return this.publicDomain(this.domainRow(Number(info.lastInsertRowid)));
  }

  private sslStatusOf(zone: ProviderZone): string {
    if (!zone.sslMode) return 'unknown';
    const m = zone.sslMode.toLowerCase();
    if (m === 'off') return 'off';
    if (m === 'flexible') return 'flexible';
    if (m === 'full' || m === 'strict' || m === 'full_strict') return 'active';
    return m;
  }

  updateDomain(id: number, patch: Partial<{ enabled: boolean; proxyMode: string; originIp: string | null; originPort: number | null; originProto: string }>) {
    const cur = this.domainRow(id);
    const sets: string[] = ['updated_at = ?'];
    const args: unknown[] = [Date.now()];
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      args.push(patch.enabled ? 1 : 0);
    }
    if (patch.proxyMode !== undefined) {
      sets.push('proxy_mode = ?');
      args.push(patch.proxyMode);
    }
    if (patch.originIp !== undefined) {
      sets.push('origin_ip = ?');
      args.push(patch.originIp);
    }
    if (patch.originPort !== undefined) {
      sets.push('origin_port = ?');
      args.push(patch.originPort);
    }
    if (patch.originProto !== undefined) {
      sets.push('origin_proto = ?');
      args.push(patch.originProto);
    }
    args.push(cur.id);
    this.db.prepare(`UPDATE cdn_domains SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return this.publicDomain(this.domainRow(cur.id));
  }

  deleteDomain(id: number) {
    this.domainRow(id);
    this.db.prepare('DELETE FROM cdn_origins WHERE domain_id = ?').run(id);
    this.db.prepare('DELETE FROM cdn_domains WHERE id = ?').run(id);
    return { ok: true };
  }

  /**
   * Re-reads the zone from the provider and resolves its NS from three viewpoints.
   * This is the "refresh / last checked" action; it is the only thing that writes status fields.
   */
  async refreshDomain(id: number) {
    const d = this.domainRow(id);
    const acc = this.row(d.account_id);
    const { provider, ctx } = this.client(acc);
    const zone = await provider.getZone(ctx, d.provider_zone_id);
    const ns = await this.checkNs(d.name, zone.nameservers);
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE cdn_domains SET status = ?, ssl_mode = ?, ssl_status = ?, ns_expected = ?, ns_actual = ?, ns_propagation = ?, ns_checked_at = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        zone.status,
        zone.sslMode,
        this.sslStatusOf(zone),
        JSON.stringify(zone.nameservers),
        JSON.stringify(ns.actual),
        ns.propagation,
        ns.checkedAt,
        now,
        id
      );
    return { domain: this.publicDomain(this.domainRow(id)), check: ns };
  }

  /** NS-only check (no provider call), used by the NS panel and the "verify again" button. */
  async checkDomainNs(id: number) {
    const d = this.domainRow(id);
    const expected = parseList(d.ns_expected);
    const ns = await this.checkNs(d.name, expected);
    this.db
      .prepare('UPDATE cdn_domains SET ns_actual = ?, ns_propagation = ?, ns_checked_at = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(ns.actual), ns.propagation, ns.checkedAt, Date.now(), id);
    return { domain: this.publicDomain(this.domainRow(id)), check: ns };
  }

  private async checkNs(zone: string, expected: string[]): Promise<NsCheckResult> {
    return checkNameservers(zone, { expected, resolvers: this.resolvers, timeoutMs: 5000 });
  }

  // --------------------------------------------------------------- dns records

  private async withDomain<T>(id: number, fn: (provider: CdnProvider, ctx: { token: string; fetchImpl: typeof fetch; timeoutMs: number }, d: CdnDomainRow) => Promise<T>): Promise<T> {
    const d = this.domainRow(id);
    const acc = this.row(d.account_id);
    if (!acc.enabled) throw new CdnError(409, 'این حساب CDN غیرفعال است');
    const { provider, ctx } = this.client(acc);
    return fn(provider, ctx, d);
  }

  async listRecords(id: number): Promise<ProviderRecord[]> {
    return this.withDomain(id, (p, ctx, d) => p.listRecords(ctx, d.provider_zone_id));
  }

  async createRecord(id: number, input: RecordInput): Promise<ProviderRecord> {
    return this.withDomain(id, (p, ctx, d) => p.createRecord(ctx, d.provider_zone_id, input));
  }

  async updateRecord(id: number, recordId: string, input: RecordInput): Promise<ProviderRecord> {
    return this.withDomain(id, (p, ctx, d) => p.updateRecord(ctx, d.provider_zone_id, recordId, input));
  }

  async deleteRecord(id: number, recordId: string) {
    await this.withDomain(id, (p, ctx, d) => p.deleteRecord(ctx, d.provider_zone_id, recordId));
    return { ok: true };
  }

  async setProxy(id: number, recordId: string, proxied: boolean): Promise<ProviderRecord> {
    return this.withDomain(id, (p, ctx, d) => p.setProxy(ctx, d.provider_zone_id, recordId, proxied));
  }

  /**
   * The records the admin would have to create for the configured origins to be reachable.
   * Computed, not invented: one A (or AAAA) per origin host, proxied per the domain's mode.
   */
  recommendedRecords(id: number) {
    const d = this.domainRow(id);
    const origins = this.db.prepare('SELECT * FROM cdn_origins WHERE domain_id = ? ORDER BY id').all(d.id) as CdnOriginRow[];
    const list: Array<{ host: string; ip: string; port: number; proto: string; proxy: boolean }> = origins.length
      ? origins.map((o) => ({ host: o.host, ip: o.ip, port: o.port, proto: o.proto, proxy: !!o.proxy }))
      : d.origin_ip
        ? [{ host: d.name, ip: d.origin_ip, port: d.origin_port ?? 443, proto: d.origin_proto, proxy: d.proxy_mode === 'proxied' }]
        : [];
    return list.map((o) => ({
      type: /:/.test(o.ip) ? 'AAAA' : 'A',
      name: o.host,
      content: o.ip,
      ttl: 1,
      proxied: o.proxy,
      priority: null
    }));
  }

  // ----------------------------------------------------------------- origins

  addOrigin(domainId: number, input: { host: string; ip: string; port: number; proto: string; proxy: boolean }) {
    this.domainRow(domainId);
    const info = this.db
      .prepare('INSERT INTO cdn_origins (domain_id, host, ip, port, proto, proxy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(domainId, input.host.toLowerCase(), input.ip, input.port, input.proto, input.proxy ? 1 : 0, Date.now());
    const row = this.db.prepare('SELECT * FROM cdn_origins WHERE id = ?').get(Number(info.lastInsertRowid)) as CdnOriginRow;
    return this.publicOrigin(row);
  }

  updateOrigin(domainId: number, originId: number, patch: Partial<{ host: string; ip: string; port: number; proto: string; proxy: boolean }>) {
    this.domainRow(domainId);
    const cur = this.db.prepare('SELECT * FROM cdn_origins WHERE id = ? AND domain_id = ?').get(originId, domainId) as CdnOriginRow | undefined;
    if (!cur) throw new CdnError(404, 'Origin پیدا نشد');
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.host !== undefined) {
      sets.push('host = ?');
      args.push(patch.host.toLowerCase());
    }
    if (patch.ip !== undefined) {
      sets.push('ip = ?');
      args.push(patch.ip);
    }
    if (patch.port !== undefined) {
      sets.push('port = ?');
      args.push(patch.port);
    }
    if (patch.proto !== undefined) {
      sets.push('proto = ?');
      args.push(patch.proto);
    }
    if (patch.proxy !== undefined) {
      sets.push('proxy = ?');
      args.push(patch.proxy ? 1 : 0);
    }
    if (sets.length) {
      args.push(originId);
      this.db.prepare(`UPDATE cdn_origins SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    }
    return this.publicOrigin(this.db.prepare('SELECT * FROM cdn_origins WHERE id = ?').get(originId) as CdnOriginRow);
  }

  deleteOrigin(domainId: number, originId: number) {
    this.domainRow(domainId);
    this.db.prepare('DELETE FROM cdn_origins WHERE id = ? AND domain_id = ?').run(originId, domainId);
    return { ok: true };
  }

  // ----------------------------------------------------------------- summary

  /** The overview counters — every one derived from stored state, never a placeholder. */
  summary() {
    const accounts = this.listAccounts();
    const domains = this.listDomains();
    const active = accounts.filter((a) => a.enabled && a.lastStatus === 'ok').length;
    const errors = accounts.filter((a) => a.lastStatus === 'error').length;
    return {
      accounts: accounts.length,
      domains: domains.length,
      activeAccounts: active,
      errorAccounts: errors,
      ssl: {
        active: domains.filter((d) => d.sslStatus === 'active').length,
        other: domains.filter((d) => d.sslStatus !== 'active').length
      },
      ns: {
        match: domains.filter((d) => d.nameservers.propagation === 'match').length,
        partial: domains.filter((d) => d.nameservers.propagation === 'partial').length,
        mismatch: domains.filter((d) => d.nameservers.propagation === 'mismatch').length,
        unknown: domains.filter((d) => d.nameservers.propagation === 'unknown').length
      },
      providers: PROVIDER_IDS.map((id) => ({
        id,
        label: getProvider(id).label,
        accounts: accounts.filter((a) => a.provider === id).length
      }))
    };
  }
}
