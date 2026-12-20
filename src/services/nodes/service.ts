import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import type { LogService } from '../logging.js';
import { randomToken } from '../../security/crypto.js';
import { parseShareLink } from '../../adapters/xray/config.js';
import type { ConfigEntry } from '../../adapters/types.js';
import * as remote from './client.js';
import { NodeError } from './client.js';
import { emojiFlag, countryName } from '../geo.js';

/**
 * Multi-node registry. This panel keeps the accounts; a node is another Arshia-Panel it drives through its
 * real admin API. Nothing here fabricates a config: a node's configs are whatever that node answered.
 *
 * Invariants:
 *  - node passwords and per-user remote secrets are encrypted with the panel's SecretBox and never leave
 *    this service in a plaintext field, a log line or an API response;
 *  - user ↔ node is many-to-many through `user_nodes`, and a row keeps the remote id so a retry updates the
 *    remote account instead of creating a second one;
 *  - one failing node never fails the others and never deletes a successful assignment.
 */

export interface NodeRow {
  id: number;
  name: string;
  url: string;
  username: string;
  password_enc: string;
  kind: string;
  enabled: number;
  note: string;
  version: string | null;
  instance_name: string | null;
  /** Address the destination really lives on (resolved from the URL or reported by the remote). */
  ip: string | null;
  /** ISO 3166-1 alpha-2 of the *destination*, from real geolocation; null = not determined. */
  country_code: string | null;
  country_name: string | null;
  geo_state: 'ok' | 'unknown' | 'pending';
  geo_at: number | null;
  /** Origin the remote says it serves configs with. */
  public_url: string | null;
  location_source: string;
  status: 'unknown' | 'ok' | 'error';
  last_error: string | null;
  last_error_kind: string | null;
  last_checked_at: number | null;
  last_ok_at: number | null;
  created_at: number;
  updated_at: number;
  created_by: number | null;
}

export interface LocationRow {
  id: number;
  node_id: number;
  code: string;
  name: string;
  enabled: number;
  created_at: number;
}

export interface AssignmentRow {
  id: number;
  user_id: number;
  node_id: number;
  location_id: number | null;
  remote_user_id: number | null;
  remote_username: string | null;
  secret_enc: string | null;
  status: 'pending' | 'ok' | 'error';
  last_error: string | null;
  last_synced_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface NodePublic {
  id: number;
  name: string;
  url: string;
  username: string;
  kind: string;
  enabled: boolean;
  note: string;
  version: string | null;
  instanceName: string | null;
  /** Real location of the destination. `code`/`name` are null when it could not be determined — never guessed. */
  country: { code: string | null; name: string | null; flag: string };
  ip: string | null;
  geoState: 'ok' | 'unknown' | 'pending';
  geoAt: number | null;
  publicUrl: string | null;
  status: NodeRow['status'];
  lastError: string | null;
  errorKind: string | null;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  locations: Array<{ id: number; code: string; name: string; enabled: boolean; matchesCountry: boolean | null }>;
  /** True when every declared location code disagrees with the detected country (a label, not a fact). */
  locationMismatch: boolean;
  users: number;
}

export interface NodeInput {
  name: string;
  url: string;
  username: string;
  password?: string;
  kind?: string;
  note?: string;
  enabled?: boolean;
  locations?: Array<{ code: string; name?: string; enabled?: boolean }>;
}

export interface NodeDeps {
  db: DB;
  box: SecretBox;
  logs: LogService;
  /** Country lookup of the destination address (the panel's GeoService). */
  geo?: GeoLookup;
  /** Tests only: allow http and loopback targets. Never on in production. */
  allowPrivate?: boolean;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

/**
 * What the node service needs from the country lookup. `lookupHost` resolves a host/IP and asks the GeoIP
 * providers; it returns state 'unknown' when no provider could answer, which is stored as-is (Unknown in the
 * UI) instead of inventing a country.
 */
export interface GeoLookup {
  lookupHost(host: string): Promise<{ code: string | null; name: string | null; ip: string | null; state: 'ok' | 'unknown' | 'pending' }>;
  peek?(host: string): { code: string | null; name: string | null; ip: string | null; state: 'ok' | 'unknown' | 'pending' };
}

const kindOf = (v: string | undefined): string => (v === 'arshia-panel' || !v ? 'arshia-panel' : 'arshia-panel');

export class NodeService {
  private readonly allowPrivate: boolean;
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  private geo: GeoLookup | null;
  /** True when a resolver was injected (tests): the network-opt-out switch does not apply to a local fake. */
  private geoInjected = false;

  constructor(private readonly d: NodeDeps) {
    this.allowPrivate = d.allowPrivate ?? /^(1|true|yes)$/i.test(process.env.ARSHIA_NODES_ALLOW_PRIVATE ?? '');
    this.log = d.log ?? ((lvl, msg) => d.logs.event(lvl, 'nodes', msg));
    this.geo = d.geo ?? null;
  }

  /** Tests inject a deterministic lookup here; production wires the panel's GeoService in createContext(). */
  setGeo(geo: GeoLookup | null): void {
    this.geo = geo;
    this.geoInjected = !!geo;
  }

  // ---------- read ----------

  list(): NodeRow[] {
    return this.d.db.prepare('SELECT * FROM nodes ORDER BY id').all() as NodeRow[];
  }

  get(id: number): NodeRow | null {
    return (this.d.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined) ?? null;
  }

  locations(nodeId: number): LocationRow[] {
    return this.d.db.prepare('SELECT * FROM node_locations WHERE node_id = ? ORDER BY code').all(nodeId) as LocationRow[];
  }

  private location(id: number | null | undefined): LocationRow | null {
    if (!id) return null;
    return (this.d.db.prepare('SELECT * FROM node_locations WHERE id = ?').get(id) as LocationRow | undefined) ?? null;
  }

  /** Public shape: never carries password_enc. */
  publicView(n: NodeRow): NodePublic {
    const users = (this.d.db.prepare("SELECT COUNT(*) c FROM user_nodes WHERE node_id = ? AND status <> 'removed'").get(n.id) as { c: number }).c;
    // The detected country is the destination's; the location rows are operator labels. They are shown side by
    // side so a wrong label is visible instead of silently becoming the node's country.
    const locs = this.locations(n.id).map((l) => ({ id: l.id, code: l.code, name: l.name, enabled: !!l.enabled, matchesCountry: n.country_code ? l.code.toLowerCase() === n.country_code : null }));
    const mismatch = !!n.country_code && locs.length > 0 && locs.every((l) => l.matchesCountry === false);
    return {
      id: n.id,
      name: n.name,
      url: n.url,
      username: n.username,
      kind: n.kind,
      enabled: !!n.enabled,
      note: n.note,
      version: n.version,
      instanceName: n.instance_name,
      country: { code: n.country_code, name: n.country_name, flag: emojiFlag(n.country_code) },
      ip: n.ip,
      geoState: n.geo_state,
      geoAt: n.geo_at,
      publicUrl: n.public_url,
      status: n.status,
      lastError: n.last_error,
      errorKind: n.last_error_kind,
      lastCheckedAt: n.last_checked_at,
      lastOkAt: n.last_ok_at,
      locations: locs,
      locationMismatch: mismatch,
      users
    };
  }

  listPublic(): NodePublic[] {
    return this.list().map((n) => this.publicView(n));
  }

  private endpoint(n: NodeRow, password?: string): remote.NodeEndpoint {
    return {
      url: n.url,
      username: n.username,
      password: password ?? this.d.box.decrypt(n.password_enc),
      allowPrivate: this.allowPrivate
    };
  }

  /**
   * Remote sessions are cached for a few minutes. Logging in per request looked harmless but every config fetch,
   * every sync and every user-list read hit the remote's own login endpoint: the remote rightly rate-limits that
   * (it is a login, not an API call), so the fourth consecutive operation started failing with 429 and a node's
   * configs silently disappeared. One session per node is also simply faster.
   */
  private readonly sessions = new Map<number, { base: string; cookie: string; at: number }>();
  /** Logins already in flight, so concurrent callers share one login instead of stampeding the remote. */
  private readonly loginsInFlight = new Map<number, Promise<remote.RemoteSession>>();
  private static readonly SESSION_TTL = 5 * 60_000;

  private async sessionWithMeta(n: NodeRow, password?: string): Promise<{ session: remote.RemoteSession; fromCache: boolean }> {
    if (!password) {
      const c = this.sessions.get(n.id);
      if (c && Date.now() - c.at < NodeService.SESSION_TTL) return { session: { base: c.base, cookie: c.cookie }, fromCache: true };
      const pending = this.loginsInFlight.get(n.id);
      if (pending) return { session: await pending, fromCache: false };
      const login = (async () => {
        const s = await remote.login(this.endpoint(n));
        this.sessions.set(n.id, { base: s.base, cookie: s.cookie, at: Date.now() });
        return s;
      })();
      this.loginsInFlight.set(n.id, login);
      try {
        return { session: await login, fromCache: false };
      } finally {
        // Only clear our own entry; a newer login may already have replaced it.
        if (this.loginsInFlight.get(n.id) === login) this.loginsInFlight.delete(n.id);
      }
    }
    // An explicit password (create/update discovery) bypasses the cache and the dedupe, but its session is
    // still stored: it is the freshest proof those credentials work.
    const s = await remote.login(this.endpoint(n, password));
    this.sessions.set(n.id, { base: s.base, cookie: s.cookie, at: Date.now() });
    return { session: s, fromCache: false };
  }

  private async session(n: NodeRow, password?: string): Promise<remote.RemoteSession> {
    return (await this.sessionWithMeta(n, password)).session;
  }

  private forgetSession(id: number): void {
    this.sessions.delete(id);
  }

  /** Forget only if the cache still holds the cookie that just failed (a concurrent caller may have renewed it). */
  private forgetSessionIf(id: number, cookie: string): void {
    if (this.sessions.get(id)?.cookie === cookie) this.sessions.delete(id);
  }

  /**
   * Run one remote call. A *cached* session the remote rejects is re-established and retried exactly once
   * (the remote restarted, or the cookie expired). A session logged in fresh for this call that is rejected
   * is not retried: the credentials or permission are the problem, and a second login only feeds the remote's
   * rate limit. Either way the bad cookie leaves the cache so the next call logs in again.
   */
  private async withSession<T>(n: NodeRow, fn: (s: remote.RemoteSession) => Promise<T>): Promise<T> {
    const first = await this.sessionWithMeta(n);
    try {
      return await fn(first.session);
    } catch (e) {
      if (!(e instanceof NodeError) || e.kind !== 'auth') throw e;
      this.forgetSessionIf(n.id, first.session.cookie);
      if (!first.fromCache) throw e;
      const fresh = await this.sessionWithMeta(n);
      try {
        return await fn(fresh.session);
      } catch (e2) {
        if (e2 instanceof NodeError && e2.kind === 'auth') this.forgetSessionIf(n.id, fresh.session.cookie);
        throw e2;
      }
    }
  }

  // ---------- write ----------

  async create(input: NodeInput, actor: string, ip?: string | null): Promise<NodePublic> {
    const now = Date.now();
    // Normalise first, and store/check the normalised form: https://host/ and https://host are one node,
    // and a raw spelling stored as-is would dodge the duplicate check (and the unique index).
    const url = await remote.normaliseNodeUrl(String(input.url || ''), this.allowPrivate);
    if (this.d.db.prepare('SELECT id FROM nodes WHERE url = ?').get(url)) throw new NodeError('این آدرس قبلاً ثبت شده است / this panel URL is already registered', 'url');
    for (const l of input.locations ?? []) {
      if (!/^[A-Za-z]{2}$/.test(String(l.code || '').trim())) throw new NodeError('کد کشور باید دو حرف باشد (مثلاً NL) / the location code must be two letters', 'url');
    }
    const enc = this.d.box.encrypt(input.password ?? '');
    let id = 0;
    this.d.db.transaction(() => {
      const info = this.d.db
        .prepare('INSERT INTO nodes(name, url, username, password_enc, kind, enabled, note, status, created_at, updated_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(String(input.name || '').trim(), url, input.username, enc, kindOf(input.kind), input.enabled === false ? 0 : 1, input.note ?? '', 'unknown', now, now, null);
      id = Number(info.lastInsertRowid);
      for (const l of input.locations ?? []) this.addLocation(id, l.code, l.name, l.enabled);
    })();
    this.op(id, null, 'create', true, input.name ?? '', actor, ip);
    // Discovery runs now, not on the operator's first click: a node that was just added must already report its
    // real country, its remote identity and whether it answers. A failure is stored, never thrown at the caller.
    await this.discover(id, actor, ip, input.password);
    return this.publicView(this.get(id)!);
  }

  async update(id: number, patch: Partial<NodeInput>, actor: string, ip?: string | null): Promise<NodePublic> {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    // Compare normalised-to-stored and value-to-value: the edit form resends url/username on every save, and
    // treating an unchanged resend as a credential change wiped status/version and re-ran discovery (a login)
    // for a note edit.
    const normalisedUrl = patch.url !== undefined ? await remote.normaliseNodeUrl(patch.url, this.allowPrivate) : undefined;
    const urlChanged = normalisedUrl !== undefined && normalisedUrl !== n.url;
    const usernameChanged = patch.username !== undefined && patch.username !== n.username;
    const credsChanged = urlChanged || usernameChanged || !!patch.password;
    if (urlChanged && this.d.db.prepare('SELECT id FROM nodes WHERE url = ? AND id <> ?').get(normalisedUrl, id)) {
      throw new NodeError('این آدرس قبلاً ثبت شده است / this panel URL is already registered', 'url');
    }
    // Validate locations before anything is written.
    const wantedLocations = patch.locations === undefined ? undefined : new Map<string, { code: string; name?: string; enabled?: boolean }>();
    if (wantedLocations) {
      for (const l of patch.locations!) {
        const code = String(l.code || '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(code)) throw new NodeError('کد کشور باید دو حرف باشد (مثلاً NL) / the location code must be two letters', 'url');
        wantedLocations.set(code, { code, name: l.name, enabled: l.enabled });
      }
    }
    const sets: string[] = ['updated_at = ?'];
    const args: unknown[] = [Date.now()];
    if (patch.name !== undefined) { sets.push('name = ?'); args.push(patch.name); }
    if (urlChanged) { sets.push('url = ?'); args.push(normalisedUrl); }
    if (patch.username !== undefined) { sets.push('username = ?'); args.push(patch.username); }
    if (patch.password) { sets.push('password_enc = ?'); args.push(this.d.box.encrypt(patch.password)); }
    if (patch.kind !== undefined) { sets.push('kind = ?'); args.push(kindOf(patch.kind)); }
    if (patch.note !== undefined) { sets.push('note = ?'); args.push(patch.note); }
    if (patch.enabled !== undefined) { sets.push('enabled = ?'); args.push(patch.enabled ? 1 : 0); }
    if (credsChanged) {
      // Credentials or address really changed: the old verdict no longer applies. So does the old country — it
      // belongs to the address, not to the row — so it is cleared and re-discovered instead of being shown for
      // a new host. Geo is only cleared when the address itself changed.
      sets.push("status = 'unknown'", 'version = NULL', 'last_error = NULL', 'last_error_kind = NULL');
      if (urlChanged) sets.push('ip = NULL', 'country_code = NULL', 'country_name = NULL', "geo_state = 'pending'", 'geo_at = NULL', 'public_url = NULL');
    }
    args.push(id);
    this.d.db.transaction(() => {
      this.d.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...args);
      if (wantedLocations) this.replaceLocations(id, wantedLocations);
    })();
    this.op(id, null, 'update', true, '', actor, ip);
    // A new address or new credentials are only useful once they were really tried; otherwise the row would keep
    // saying "unknown" until someone remembers to press Test.
    if (credsChanged) {
      this.forgetSession(id);
      await this.discover(id, actor, ip, patch.password);
    }
    return this.publicView(this.get(id)!);
  }

  /**
   * Replace a node's location set by diffing on code, inside the caller's transaction. Kept codes keep their
   * row id, so `user_nodes.location_id` assignments survive an edit (that column has no FK, so deleting and
   * re-inserting every row would silently orphan assignments); removed codes are deleted and their assignments
   * unlinked explicitly.
   */
  private replaceLocations(nodeId: number, wanted: Map<string, { code: string; name?: string; enabled?: boolean }>): void {
    const existing = this.locations(nodeId);
    const byCode = new Map(existing.map((l) => [l.code.toUpperCase(), l]));
    for (const l of existing) {
      if (!wanted.has(l.code.toUpperCase())) {
        this.d.db.prepare('UPDATE user_nodes SET location_id = NULL, updated_at = ? WHERE location_id = ?').run(Date.now(), l.id);
        this.d.db.prepare('DELETE FROM node_locations WHERE id = ?').run(l.id);
      }
    }
    for (const w of wanted.values()) {
      const cur = byCode.get(w.code);
      if (cur) {
        this.d.db.prepare('UPDATE node_locations SET name = ?, enabled = ? WHERE id = ?')
          .run(w.name ?? cur.name, w.enabled === undefined ? cur.enabled : w.enabled ? 1 : 0, cur.id);
      } else {
        this.d.db.prepare('INSERT INTO node_locations(node_id, code, name, enabled, created_at) VALUES (?,?,?,?,?)')
          .run(nodeId, w.code, w.name ?? '', w.enabled === false ? 0 : 1, Date.now());
      }
    }
  }

  /** Removing a node never touches the local users or their traffic: only the link rows go away. */
  remove(id: number, actor: string, ip?: string | null): void {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    this.forgetSession(id);
    this.d.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    this.op(id, null, 'delete', true, n.name, actor, ip);
  }

  addLocation(nodeId: number, code: string, name?: string, enabled?: boolean): void {
    const c = String(code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) throw new NodeError('کد کشور باید دو حرف باشد (مثلاً NL) / the location code must be two letters', 'url');
    this.d.db
      .prepare('INSERT OR IGNORE INTO node_locations(node_id, code, name, enabled, created_at) VALUES (?,?,?,?,?)')
      .run(nodeId, c, name ?? '', enabled === false ? 0 : 1, Date.now());
  }

  removeLocation(locationId: number): void {
    this.d.db.prepare('DELETE FROM node_locations WHERE id = ?').run(locationId);
  }

  // ---------- connectivity & discovery ----------

  /**
   * Test unsaved credentials. With `nodeId` (the edit form) any field left empty falls back to the stored
   * node — above all the password, which the form never receives back and so cannot resend.
   */
  async testDraft(input: { url?: string; username?: string; password?: string; nodeId?: number }): Promise<{ ok: true; url: string; version: string | null; instanceName: string | null; role: string | null; permissions: string[]; country: NodePublic['country']; ip: string | null; geoState: NodePublic['geoState'] }> {
    let { url, username, password } = input;
    if (input.nodeId !== undefined) {
      const n = this.get(input.nodeId);
      if (!n) throw new NodeError('نود پیدا نشد / node not found');
      url = url?.trim() ? url : n.url;
      username = username?.trim() ? username : n.username;
      password = password ? password : this.d.box.decrypt(n.password_enc);
    }
    if (!url?.trim() || !username?.trim() || !password) throw new NodeError('آدرس، نام کاربری و رمز برای تست لازم است / url, username and password are required to test', 'url');
    const ep: remote.NodeEndpoint = { url, username, password, allowPrivate: this.allowPrivate };
    const r = await remote.testConnection(ep);
    // A draft has no row yet: look the destination up directly so the form can show the country before saving.
    const loc = await this.locate(r.url, null, r.info);
    return { ok: true, url: r.url, version: r.version, instanceName: r.instanceName, role: r.role, permissions: r.permissions, country: { code: loc.code, name: loc.name, flag: emojiFlag(loc.code) }, ip: loc.ip, geoState: loc.state };
  }

  /**
   * Login → identity → self-description → country, stored on the row. One function for "add", "test" and any
   * later refresh, so a node's status, identity and country can never be written by three different rules.
   */
  private async discover(id: number, actor: string, ip?: string | null, password?: string): Promise<void> {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    const now = Date.now();
    try {
      const session = await this.session(n, password);
      const ident = await remote.identity(session);
      if (!ident.authenticated) throw new NodeError('پنل مقصد نشست را قبول نکرد / the remote did not accept the session', 'auth');
      // Discovery is best-effort: an older remote without the endpoint still yields identity + URL geolocation.
      let info: remote.RemoteNodeInfo | null = null;
      try {
        info = await remote.nodeInfo(session);
      } catch (e) {
        this.log('warn', `node #${id} self-description failed: ${(e as Error).message}`);
      }
      const loc = await this.locate(this.endpoint(n, password).url, n.public_url, info);
      this.d.db
        .prepare(
          "UPDATE nodes SET status = 'ok', version = ?, instance_name = ?, public_url = ?, ip = ?, country_code = ?, country_name = ?, geo_state = ?, geo_at = ?, location_source = ?, last_error = NULL, last_error_kind = NULL, last_checked_at = ?, last_ok_at = ?, updated_at = ? WHERE id = ?"
        )
        .run(info?.version ?? ident.version, info?.instanceName ?? ident.instanceName, loc.publicUrl, loc.ip, loc.code, loc.name, loc.state, loc.at, loc.source, now, now, now, id);
      this.op(id, null, 'test', true, `${info?.instanceName ?? ident.instanceName ?? n.name} ${info?.version ?? ident.version ?? ''}`.trim(), actor, ip);
      this.log('info', `node #${id} reachable: ${info?.instanceName ?? 'unnamed'} ${info?.version ?? ''} · ${loc.code ?? 'unknown'}${loc.ip ? ` (${loc.ip})` : ''}`.trim());
    } catch (e) {
      const msg = (e as Error).message;
      const kind = e instanceof NodeError ? e.kind : 'api';
      // A rejected session must not stay cached, or every later test reuses the same dead cookie.
      if (kind === 'auth') this.forgetSession(id);
      this.d.db.prepare("UPDATE nodes SET status = 'error', last_error = ?, last_error_kind = ?, last_checked_at = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 400), kind, now, now, id);
      this.op(id, null, 'test', false, `[${kind}] ${msg}`, actor, ip);
      this.log('warn', `node #${id} unreachable (${kind}): ${msg}`);
    }
  }

  async test(id: number, actor: string, ip?: string | null): Promise<NodePublic> {
    if (!this.get(id)) throw new NodeError('نود پیدا نشد / node not found');
    await this.discover(id, actor, ip);
    return this.publicView(this.get(id)!);
  }

  /**
   * The country of a node is the country of *that destination*:
   *  1. what the remote detected for its own public address (it knows its own network best),
   *  2. otherwise geolocation of the address the remote serves configs with,
   *  3. otherwise geolocation of the address we dial.
   * No other source: an operator's label is not a country, and a failed lookup stays `unknown`.
   */
  private async locate(url: string, previousPublicUrl: string | null, info: remote.RemoteNodeInfo | null): Promise<{ code: string | null; name: string | null; ip: string | null; state: 'ok' | 'unknown' | 'pending'; at: number; source: string; publicUrl: string | null }> {
    const at = Date.now();
    const publicUrl = info?.publicUrl ?? previousPublicUrl ?? null;
    const hosts: string[] = [];
    for (const raw of [publicUrl, url, ...(info?.hosts ?? [])]) {
      if (!raw) continue;
      try {
        const h = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.replace(/^\[|\]$/g, '');
        if (h && !hosts.includes(h)) hosts.push(h);
      } catch {
        /* not a URL: nothing to look up */
      }
    }
    // 1. the remote's own answer, already validated by the client
    if (info?.country.state === 'ok' && info.country.code) {
      return { code: info.country.code, name: info.country.name ?? countryName(info.country.code), ip: info.country.ip, state: 'ok', at, source: 'remote', publicUrl };
    }
    // 2/3. resolve + geolocate, first answer wins. ARSHIA_NO_GEOIP=1 disables the providers entirely (the same
    // switch the local servers honour): the node then reports "unknown" instead of sending its address anywhere.
    if (this.geo && (this.geoInjected || process.env.ARSHIA_NO_GEOIP !== '1')) {
      for (const h of hosts) {
        try {
          const g = await this.geo.lookupHost(h);
          if (g.code) return { code: g.code, name: g.name ?? countryName(g.code), ip: g.ip, state: 'ok', at, source: publicUrl ? 'public-url' : 'url', publicUrl };
          if (g.ip) return { code: null, name: null, ip: g.ip, state: 'unknown', at, source: publicUrl ? 'public-url' : 'url', publicUrl };
        } catch (e) {
          this.log('warn', `node country lookup failed for ${h}: ${(e as Error).message}`);
        }
      }
    }
    return { code: null, name: null, ip: info?.country.ip ?? null, state: 'unknown', at, source: 'none', publicUrl };
  }

  // ---------- assignments ----------

  assignments(userId: number): Array<AssignmentRow & { node: NodeRow | null; location: LocationRow | null }> {
    const rows = this.d.db.prepare('SELECT * FROM user_nodes WHERE user_id = ? ORDER BY id').all(userId) as AssignmentRow[];
    return rows.map((r) => ({ ...r, node: this.get(r.node_id), location: this.location(r.location_id) }));
  }

  /** Replace the node set of a user. Rows that stay keep their remote id and status. */
  setAssignments(userId: number, wanted: Array<{ nodeId: number; locationId?: number | null }>, actor: string, ip?: string | null): void {
    const now = Date.now();
    const keep = new Set(wanted.map((w) => w.nodeId));
    const tx = this.d.db.transaction(() => {
      for (const a of this.d.db.prepare('SELECT id, node_id FROM user_nodes WHERE user_id = ?').all(userId) as Array<{ id: number; node_id: number }>) {
        if (!keep.has(a.node_id)) this.d.db.prepare('DELETE FROM user_nodes WHERE id = ?').run(a.id);
      }
      for (const w of wanted) {
        if (!this.get(w.nodeId)) throw new NodeError(`نود ${w.nodeId} پیدا نشد`);
        const loc = w.locationId ? this.location(w.locationId) : null;
        if (w.locationId && (!loc || loc.node_id !== w.nodeId)) throw new NodeError('لوکیشن انتخاب‌شده به این نود تعلق ندارد / the location does not belong to this node');
        const cur = this.d.db.prepare('SELECT id FROM user_nodes WHERE user_id = ? AND node_id = ?').get(userId, w.nodeId) as { id: number } | undefined;
        if (cur) this.d.db.prepare('UPDATE user_nodes SET location_id = ?, updated_at = ? WHERE id = ?').run(w.locationId ?? null, now, cur.id);
        else this.d.db.prepare('INSERT INTO user_nodes(user_id, node_id, location_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(userId, w.nodeId, w.locationId ?? null, 'pending', now, now);
      }
    });
    tx();
    this.op(null, userId, 'assign', true, wanted.map((w) => w.nodeId).join(','), actor, ip);
  }

  /**
   * Make every assigned node match this user: create the remote account when it does not exist yet (the
   * generated password is stored encrypted so a retry reuses it instead of creating a second account),
   * update it otherwise, and record each node's verdict separately.
   */
  async syncUser(user: { id: number; username: string; password?: string; allowedProtocols: string[]; quotaBytes: number; expireAt: number | null }, actor: string, ip?: string | null): Promise<NodeSyncResult[]> {
    const assignments = this.assignments(user.id);
    // Nodes are independent, so they are contacted in parallel: one dead node costs the caller one timeout,
    // not one timeout per node. The result keeps the assignment order.
    const tasks = assignments.map((a) => this.syncOne(user, a, actor, ip));
    return Promise.all(tasks);
  }

  private async syncOne(user: { id: number; username: string; allowedProtocols: string[]; quotaBytes: number; expireAt: number | null }, a: AssignmentRow & { node: NodeRow | null; location: LocationRow | null }, actor: string, ip?: string | null): Promise<NodeSyncResult> {
    if (!a.node) return { nodeId: a.node_id, nodeName: '', location: null, ok: false, detail: 'نود حذف شده است / the node no longer exists' };
    if (!a.node.enabled) {
      // Record the verdict on the assignment too: returning early left a stale 'ok' in the UI forever.
      const detail = 'نود غیرفعال است / the node is disabled';
      this.d.db.prepare("UPDATE user_nodes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?").run(detail, Date.now(), a.id);
      this.op(a.node_id, user.id, 'sync', false, detail, actor, ip);
      return this.result(a.node, a.location, false, detail);
    }
    try {
      const secret = a.secret_enc ? this.d.box.decrypt(a.secret_enc) : randomToken(18);
      if (!a.secret_enc) {
        // Persist a freshly generated secret *before* the first upsert: if the remote creates the account and
        // the answer is lost, the retry must reuse this password, not invent a new one for an account whose
        // password nobody knows.
        this.d.db.prepare('UPDATE user_nodes SET secret_enc = ?, updated_at = ? WHERE id = ?').run(this.d.box.encrypt(secret), Date.now(), a.id);
      }
      const input = { username: user.username, password: secret, allowedProtocols: user.allowedProtocols, quotaBytes: user.quotaBytes, expireAt: user.expireAt };
      // Survives a withSession retry: an id learned in the first attempt is the id the retry updates.
      let knownRemoteId: number | null = a.remote_user_id;
      // One remote session for the whole operation, re-established once if the remote rejected the cached one.
      const { remoteId, configs } = await this.withSession(a.node, async (session) => {
        let id = knownRemoteId;
        let up = await remote.upsertUser(session, input, id);
        if (up.conflictUsername) {
          // The account already exists on that node under an id this panel never recorded (the node was linked
          // after the account was made, or an earlier sync died before storing the id). Adopt it and make it match
          // — retrying the same create could only ever fail again.
          const existing = await remote.findUserByUsername(session, user.username);
          if (!existing) throw new NodeError('پنل مقصد گفت نام کاربری تکراری است اما آن کاربر پیدا نشد / the remote reported a duplicate it cannot return', 'api');
          up = await remote.upsertUser(session, input, existing.id);
          this.op(a.node_id, user.id, 'adopt', true, `remote user #${existing.id}`, actor, ip);
        }
        if (!up.id) {
          // The remote no longer knows the recorded id (deleted there): recreate once, with the same stored secret.
          const again = await remote.upsertUser(session, input, null);
          up = again.conflictUsername ? await this.adoptByName(session, user.username, input) : again;
        }
        id = up.id;
        if (id) {
          // Persist the remote identity the moment it is known, before fetchConfigs: a failure there used to
          // throw away the id, and the next sync created (or conflicted with) a second account.
          knownRemoteId = id;
          this.d.db.prepare('UPDATE user_nodes SET remote_user_id = ?, remote_username = ?, secret_enc = ?, updated_at = ? WHERE id = ?')
            .run(id, user.username, this.d.box.encrypt(secret), Date.now(), a.id);
        }
        const list = id ? await remote.fetchConfigs(session, id) : [];
        return { remoteId: id, configs: list };
      });
      this.d.db.prepare("UPDATE user_nodes SET remote_user_id = ?, remote_username = ?, secret_enc = ?, status = 'ok', last_error = NULL, last_synced_at = ?, updated_at = ? WHERE id = ?")
        .run(remoteId, user.username, this.d.box.encrypt(secret), Date.now(), Date.now(), a.id);
      this.op(a.node_id, user.id, 'sync', true, `${configs.length} config(s)`, actor, ip);
      return { ...this.result(a.node, a.location, true, `${configs.length} کانفیگ از پنل مقصد دریافت شد`), remoteUserId: remoteId, configs };
    } catch (e) {
      const msg = (e as Error).message;
      this.d.db.prepare("UPDATE user_nodes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 400), Date.now(), a.id);
      this.op(a.node_id, user.id, 'sync', false, msg, actor, ip);
      return this.result(a.node, a.location, false, msg);
    }
  }

  /** Resolve a duplicate-name answer into the real remote id and make that account match. */
  private async adoptByName(session: remote.RemoteSession, username: string, input: remote.RemoteUserInput): Promise<remote.UpsertResult> {
    const existing = await remote.findUserByUsername(session, username);
    if (!existing) throw new NodeError(`پنل مقصد کاربر «${username}» را پیدا نکرد / the remote has no user with this name`, 'api');
    return remote.upsertUser(session, input, existing.id);
  }

  /** Remote configs of every assignment whose last sync succeeded. Never throws for one node. */
  async configsFor(userId: number): Promise<Array<{ nodeId: number; nodeName: string; location: string | null; country: string | null; configs: remote.RemoteConfig[] }>> {
    const assigned = this.assignments(userId).filter((a) => a.node && a.node.enabled && a.remote_user_id);
    // Parallel for the same reason as syncUser: the detail view must not wait for a slow node N times.
    const groups = await Promise.all(
      assigned.map(async (a) => {
        try {
          const configs = await this.withSession(a.node!, (session) => remote.fetchConfigs(session, a.remote_user_id!));
          const country = a.node!.country_code ? a.node!.country_code.toUpperCase() : null;
          return { nodeId: a.node!.id, nodeName: a.node!.name, location: country ?? a.location?.code ?? null, country, configs };
        } catch (e) {
          this.d.db.prepare("UPDATE user_nodes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?").run((e as Error).message.slice(0, 400), Date.now(), a.id);
          this.log('warn', `node #${a.node!.id} configs unavailable: ${(e as Error).message}`);
          return null;
        }
      })
    );
    return groups.filter((g): g is { nodeId: number; nodeName: string; location: string | null; country: string | null; configs: remote.RemoteConfig[] } => g !== null);
  }

  /**
   * The real configs of this user's nodes, as ConfigEntry objects so the subscription and the panel use them
   * exactly like local ones. Each entry keeps `source` = the node it belongs to; a node failure only removes
   * its own entries. This is the path that makes a config come from the node the admin selected.
   */
  async configEntriesFor(userId: number, opts: { nodeId?: number } = {}): Promise<ConfigEntry[]> {
    // A stored `status` is a record of the last attempt, not permission to serve: when the remote id is known the
    // configs are fetched anyway, and a node that really is down removes only its own entries.
    const assigned = this.assignments(userId).filter((a) => a.node && a.node.enabled && a.remote_user_id && (!opts.nodeId || a.node!.id === opts.nodeId));
    if (!assigned.length) return [];
    const groups = await Promise.all(
      assigned.map(async (a) => {
        try {
          const configs = await this.withSession(a.node!, (session) => remote.fetchConfigs(session, a.remote_user_id!));
          const label = this.entryLabel(a);
          const out: ConfigEntry[] = [];
          for (const c of configs) {
            const e = this.toEntry(c, a, label);
            if (e) out.push(e);
          }
          // The fetch is evidence the node answers: record it so the UI stops showing a stale error.
          this.d.db.prepare("UPDATE user_nodes SET status = 'ok', last_error = NULL, updated_at = ? WHERE id = ? AND status <> 'ok'").run(Date.now(), a.id);
          return out;
        } catch (e) {
          const msg = (e as Error).message;
          this.d.db.prepare("UPDATE user_nodes SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 400), Date.now(), a.id);
          this.log('warn', `node #${a.node!.id} configs unavailable: ${msg}`);
          return [] as ConfigEntry[];
        }
      })
    );
    const seen = new Set<string>();
    const out: ConfigEntry[] = [];
    for (const e of groups.flat()) {
      if (seen.has(e.link)) continue; // the same link twice (two assignments) is one config
      seen.add(e.link);
      out.push(e);
    }
    return out;
  }

  /**
   * Label of a node's entries: the destination's *detected* country first (that is the country of the server the
   * config points at), then the declared location code, then the node's name. Never the operator's label alone
   * when real geolocation exists.
   */
  private entryLabel(a: AssignmentRow & { node: NodeRow | null; location: LocationRow | null }): string {
    const country = a.node?.country_code ? a.node.country_code.toUpperCase() : null;
    return [country ?? a.location?.code ?? null, a.node?.name].filter(Boolean).join(' · ');
  }

  /** One remote config → a ConfigEntry. Xray links are parsed so Clash / sing-box / Xray-JSON work unchanged. */
  private toEntry(c: remote.RemoteConfig, a: AssignmentRow & { node: NodeRow | null; location: LocationRow | null }, label: string): ConfigEntry | null {
    if (!c.link || !a.node) return null;
    const country = a.node.country_code ? a.node.country_code.toUpperCase() : null;
    const source = { nodeId: a.node.id, nodeName: a.node.name, location: country ?? a.location?.code ?? null };
    if (/^(vless|vmess|trojan|ss):\/\//i.test(c.link)) {
      try {
        const p = parseShareLink(c.link);
        return {
          protocol: p.protocol,
          transport: p.transport,
          variant: c.variant ?? p.variant,
          profileId: undefined,
          inboundTag: `node:${a.node.id}`,
          remark: `${label} · ${p.remark || c.remark || a.node.name}`,
          link: c.link,
          endpoint: {
            serverId: null,
            name: label,
            address: p.address,
            port: p.port,
            tls: p.tls,
            sni: p.sni,
            hostHeader: p.host,
            fingerprint: p.fingerprint,
            pathPrefix: ''
          },
          params: p,
          source
        };
      } catch {
        // Unknown shape from a newer remote: keep the link usable instead of dropping the whole node.
      }
    }
    return {
      protocol: c.protocol || 'link',
      transport: c.transport || 'raw',
      variant: c.variant ?? undefined,
      inboundTag: `node:${a.node.id}`,
      remark: `${label}${c.remark ? ` · ${c.remark}` : ''}`,
      link: c.link,
      endpoint: { serverId: null, name: label, address: '', port: 0, tls: false, sni: '', hostHeader: '', fingerprint: '', pathPrefix: '' },
      params: {},
      source
    };
  }

  /** The remote's own users, with the local account they map to (if any). Read-only. */
  async remoteUsers(nodeId: number, opts: { page?: number; pageSize?: number; search?: string } = {}): Promise<{ node: { id: number; name: string; instanceName: string | null; country: NodePublic['country'] }; items: Array<remote.RemoteUserRow & { localUserId: number | null; localUsername: string | null; linked: boolean; linkedBy: 'remote-id' | 'username' | null }>; total: number }> {
    const n = this.get(nodeId);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    const r = await this.withSession(n, (session) => remote.fetchUsers(session, opts));
    // Mapping: this panel's own assignment row records the remote id, which is the identity that cannot drift
    // (a remote username can be renamed there). The name is only a fallback for accounts created before the id
    // was recorded — and it is labelled as such instead of being presented as a certain match.
    const ids = r.items.map((u) => u.id);
    const names = r.items.map((u) => u.username).filter(Boolean);
    const byId = new Map<number, { userId: number; username: string }>();
    const byName = new Map<string, { userId: number; username: string }>();
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      for (const row of this.d.db.prepare(`SELECT un.remote_user_id, u.id, u.username FROM user_nodes un JOIN users u ON u.id = un.user_id WHERE un.node_id = ? AND un.remote_user_id IN (${marks})`).all(nodeId, ...ids) as Array<{ remote_user_id: number; id: number; username: string }>) {
        byId.set(row.remote_user_id, { userId: row.id, username: row.username });
      }
    }
    if (names.length) {
      const marks = names.map(() => '?').join(',');
      for (const row of this.d.db.prepare(`SELECT id, username FROM users WHERE username IN (${marks})`).all(...names) as Array<{ id: number; username: string }>) byName.set(row.username.toLowerCase(), { userId: row.id, username: row.username });
    }
    return {
      node: { id: n.id, name: n.name, instanceName: n.instance_name, country: { code: n.country_code, name: n.country_name, flag: emojiFlag(n.country_code) } },
      items: r.items.map((u) => {
        const byRemote = byId.get(u.id);
        const byUsername = byRemote ? undefined : byName.get(u.username.toLowerCase());
        const hit = byRemote ?? byUsername ?? null;
        return { ...u, localUserId: hit?.userId ?? null, localUsername: hit?.username ?? null, linked: !!hit, linkedBy: byRemote ? 'remote-id' : byUsername ? 'username' : null };
      }),
      total: r.total
    };
  }

  /** Remove the assignment and, best effort, the account it created on the remote. */
  async unassign(userId: number, nodeId: number, actor: string, ip?: string | null): Promise<void> {
    const a = this.d.db.prepare('SELECT * FROM user_nodes WHERE user_id = ? AND node_id = ?').get(userId, nodeId) as AssignmentRow | undefined;
    if (!a) return;
    const n = this.get(nodeId);
    if (n && a.remote_user_id) {
      try {
        await this.withSession(n, (session) => remote.removeUser(session, a.remote_user_id!));
      } catch (e) {
        this.log('warn', `node #${nodeId}: remote delete failed: ${(e as Error).message}`);
      }
    }
    this.d.db.prepare('DELETE FROM user_nodes WHERE id = ?').run(a.id);
    this.op(nodeId, userId, 'unassign', true, '', actor, ip);
  }

  /** Node ids a user is assigned to, for the users-list filter. */
  nodeIdsForUsers(userIds: number[]): Map<number, number[]> {
    const out = new Map<number, number[]>();
    if (!userIds.length) return out;
    const marks = userIds.map(() => '?').join(',');
    for (const r of this.d.db.prepare(`SELECT user_id, node_id FROM user_nodes WHERE user_id IN (${marks}) AND status <> 'removed'`).all(...userIds) as Array<{ user_id: number; node_id: number }>) {
      const arr = out.get(r.user_id) ?? [];
      arr.push(r.node_id);
      out.set(r.user_id, arr);
    }
    return out;
  }

  /** Compact per-user node summary for the users table: one query for the whole page. */
  nodeSummaryForUsers(userIds: number[]): Map<number, Array<{ id: number; name: string; location: string | null; country: string | null; status: string; enabled: boolean }>> {
    const out = new Map<number, Array<{ id: number; name: string; location: string | null; country: string | null; status: string; enabled: boolean }>>();
    if (!userIds.length) return out;
    const marks = userIds.map(() => '?').join(',');
    const rows = this.d.db
      .prepare(`SELECT un.user_id, n.id, n.name, n.enabled, n.country_code, un.status, nl.code
                FROM user_nodes un
                JOIN nodes n ON n.id = un.node_id
                LEFT JOIN node_locations nl ON nl.id = un.location_id
                WHERE un.user_id IN (${marks}) ORDER BY un.id`)
      .all(...userIds) as Array<{ user_id: number; id: number; name: string; enabled: number; country_code: string | null; status: string; code: string | null }>;
    for (const r of rows) {
      const arr = out.get(r.user_id) ?? [];
      const country = r.country_code ? r.country_code.toUpperCase() : null;
      arr.push({ id: r.id, name: r.name, location: country ?? r.code ?? null, country, status: r.status, enabled: !!r.enabled });
      out.set(r.user_id, arr);
    }
    return out;
  }

  private result(node: NodeRow, location: LocationRow | null, ok: boolean, detail: string): NodeSyncResult {
    return { nodeId: node.id, nodeName: node.name, location: location ? { id: location.id, code: location.code, name: location.name } : null, ok, detail };
  }

  private op(nodeId: number | null, userId: number | null, action: string, ok: boolean, detail: string, actor: string, ip?: string | null): void {
    // The detail never carries a password: callers pass messages, not credentials.
    try {
      this.d.db.prepare('INSERT INTO node_ops(node_id, user_id, action, ok, detail, actor, ip, at) VALUES (?,?,?,?,?,?,?,?)').run(nodeId, userId, action, ok ? 1 : 0, String(detail).slice(0, 400), actor, ip ?? null, Date.now());
    } catch { /* the audit row must never break the operation */ }
  }
}

export interface NodeSyncResult {
  nodeId: number;
  nodeName: string;
  location: { id: number; code: string; name: string } | null;
  ok: boolean;
  detail: string;
  remoteUserId?: number | null;
  configs?: remote.RemoteConfig[];
}
