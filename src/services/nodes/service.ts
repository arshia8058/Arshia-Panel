import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import type { LogService } from '../logging.js';
import { randomToken } from '../../security/crypto.js';
import { parseShareLink } from '../../adapters/xray/config.js';
import type { ConfigEntry } from '../../adapters/types.js';
import * as remote from './client.js';
import { NodeError } from './client.js';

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
  status: NodeRow['status'];
  lastError: string | null;
  errorKind: string | null;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  locations: Array<{ id: number; code: string; name: string; enabled: boolean }>;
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
  /** Tests only: allow http and loopback targets. Never on in production. */
  allowPrivate?: boolean;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

const kindOf = (v: string | undefined): string => (v === 'arshia-panel' || !v ? 'arshia-panel' : 'arshia-panel');

export class NodeService {
  private readonly allowPrivate: boolean;
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void;

  constructor(private readonly d: NodeDeps) {
    this.allowPrivate = d.allowPrivate ?? /^(1|true|yes)$/i.test(process.env.ARSHIA_NODES_ALLOW_PRIVATE ?? '');
    this.log = d.log ?? ((lvl, msg) => d.logs.event(lvl, 'nodes', msg));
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
      status: n.status,
      lastError: n.last_error,
      errorKind: n.last_error_kind,
      lastCheckedAt: n.last_checked_at,
      lastOkAt: n.last_ok_at,
      locations: this.locations(n.id).map((l) => ({ id: l.id, code: l.code, name: l.name, enabled: !!l.enabled })),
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

  // ---------- write ----------

  create(input: NodeInput, actor: string, ip?: string | null): NodePublic {
    const now = Date.now();
    const url = String(input.url || '').trim();
    if (this.d.db.prepare('SELECT id FROM nodes WHERE url = ?').get(url)) throw new NodeError('این آدرس قبلاً ثبت شده است / this panel URL is already registered', 'url');
    const enc = this.d.box.encrypt(input.password ?? '');
    const info = this.d.db
      .prepare('INSERT INTO nodes(name, url, username, password_enc, kind, enabled, note, status, created_at, updated_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(String(input.name || '').trim(), url, input.username, enc, kindOf(input.kind), input.enabled === false ? 0 : 1, input.note ?? '', 'unknown', now, now, null);
    const id = Number(info.lastInsertRowid);
    for (const l of input.locations ?? []) this.addLocation(id, l.code, l.name, l.enabled);
    this.op(id, null, 'create', true, input.name ?? '', actor, ip);
    return this.publicView(this.get(id)!);
  }

  update(id: number, patch: Partial<NodeInput>, actor: string, ip?: string | null): NodePublic {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    const sets: string[] = ['updated_at = ?'];
    const args: unknown[] = [Date.now()];
    if (patch.name !== undefined) { sets.push('name = ?'); args.push(patch.name); }
    if (patch.url !== undefined && patch.url !== n.url) {
      if (this.d.db.prepare('SELECT id FROM nodes WHERE url = ? AND id <> ?').get(patch.url, id)) throw new NodeError('این آدرس قبلاً ثبت شده است / this panel URL is already registered', 'url');
      sets.push('url = ?'); args.push(patch.url);
    }
    if (patch.username !== undefined) { sets.push('username = ?'); args.push(patch.username); }
    if (patch.password) { sets.push('password_enc = ?'); args.push(this.d.box.encrypt(patch.password)); }
    if (patch.kind !== undefined) { sets.push('kind = ?'); args.push(kindOf(patch.kind)); }
    if (patch.note !== undefined) { sets.push('note = ?'); args.push(patch.note); }
    if (patch.enabled !== undefined) { sets.push('enabled = ?'); args.push(patch.enabled ? 1 : 0); }
    if (patch.url !== undefined || patch.username !== undefined || patch.password) {
      // Credentials or address changed: the old verdict no longer applies.
      sets.push("status = 'unknown'", 'version = NULL', 'last_error = NULL');
    }
    args.push(id);
    this.d.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    this.op(id, null, 'update', true, '', actor, ip);
    return this.publicView(this.get(id)!);
  }

  /** Removing a node never touches the local users or their traffic: only the link rows go away. */
  remove(id: number, actor: string, ip?: string | null): void {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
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

  // ---------- connectivity ----------

  async testDraft(input: { url: string; username: string; password: string }): Promise<{ ok: true; url: string; version: string | null; instanceName: string | null; role: string | null; permissions: string[] }> {
    const ep: remote.NodeEndpoint = { url: input.url, username: input.username, password: input.password, allowPrivate: this.allowPrivate };
    const r = await remote.testConnection(ep);
    return { ok: true, url: r.url, version: r.version, instanceName: r.instanceName, role: r.role, permissions: r.permissions };
  }

  async test(id: number, actor: string, ip?: string | null): Promise<NodePublic> {
    const n = this.get(id);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    const now = Date.now();
    try {
      const r = await remote.testConnection(this.endpoint(n));
      this.d.db.prepare("UPDATE nodes SET status = 'ok', version = ?, instance_name = ?, last_error = NULL, last_error_kind = NULL, last_checked_at = ?, last_ok_at = ?, updated_at = ? WHERE id = ?").run(r.version, r.instanceName, now, now, now, id);
      this.op(id, null, 'test', true, `${r.instanceName ?? n.name} ${r.version ?? ''}`.trim(), actor, ip);
      this.log('info', `node #${id} reachable: ${r.instanceName ?? 'unnamed'} ${r.version ?? ''}`.trim());
    } catch (e) {
      const msg = (e as Error).message;
      const kind = e instanceof NodeError ? e.kind : 'api';
      this.d.db.prepare("UPDATE nodes SET status = 'error', last_error = ?, last_error_kind = ?, last_checked_at = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 400), kind, now, now, id);
      this.op(id, null, 'test', false, `[${kind}] ${msg}`, actor, ip);
      this.log('warn', `node #${id} unreachable (${kind}): ${msg}`);
    }
    return this.publicView(this.get(id)!);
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
      return this.result(a.node, a.location, false, 'نود غیرفعال است / the node is disabled');
    }
    try {
      const secret = a.secret_enc ? this.d.box.decrypt(a.secret_enc) : randomToken(18);
      const session = await remote.login(this.endpoint(a.node));
      let remoteId = a.remote_user_id;
      const up = await remote.upsertUser(session, { username: user.username, password: secret, allowedProtocols: user.allowedProtocols, quotaBytes: user.quotaBytes, expireAt: user.expireAt }, remoteId);
      if (!up.id) {
        // The remote no longer knows the account: recreate once, with the same stored secret.
        const again = await remote.upsertUser(session, { username: user.username, password: secret, allowedProtocols: user.allowedProtocols, quotaBytes: user.quotaBytes, expireAt: user.expireAt }, null);
        remoteId = again.id;
      } else remoteId = up.id;
      const configs = remoteId ? await remote.fetchConfigs(session, remoteId) : [];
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

  /** Remote configs of every assignment whose last sync succeeded. Never throws for one node. */
  async configsFor(userId: number): Promise<Array<{ nodeId: number; nodeName: string; location: string | null; country: string | null; configs: remote.RemoteConfig[] }>> {
    const assigned = this.assignments(userId).filter((a) => a.node && a.remote_user_id && a.status === 'ok');
    // Parallel for the same reason as syncUser: the detail view must not wait for a slow node N times.
    const groups = await Promise.all(
      assigned.map(async (a) => {
        try {
          const session = await remote.login(this.endpoint(a.node!));
          const configs = await remote.fetchConfigs(session, a.remote_user_id!);
          return { nodeId: a.node!.id, nodeName: a.node!.name, location: a.location?.code ?? null, country: a.location?.code ?? null, configs };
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
    const assigned = this.assignments(userId).filter((a) => a.node && a.node.enabled && a.remote_user_id && a.status === 'ok' && (!opts.nodeId || a.node!.id === opts.nodeId));
    if (!assigned.length) return [];
    const groups = await Promise.all(
      assigned.map(async (a) => {
        try {
          const session = await remote.login(this.endpoint(a.node!));
          const configs = await remote.fetchConfigs(session, a.remote_user_id!);
          const label = [a.location?.code, a.node!.name].filter(Boolean).join(' · ');
          const out: ConfigEntry[] = [];
          for (const c of configs) {
            const e = this.toEntry(c, a, label);
            if (e) out.push(e);
          }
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

  /** One remote config → a ConfigEntry. Xray links are parsed so Clash / sing-box / Xray-JSON work unchanged. */
  private toEntry(c: remote.RemoteConfig, a: AssignmentRow & { node: NodeRow | null; location: LocationRow | null }, label: string): ConfigEntry | null {
    if (!c.link || !a.node) return null;
    const source = { nodeId: a.node.id, nodeName: a.node.name, location: a.location?.code ?? null };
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
  async remoteUsers(nodeId: number, opts: { page?: number; pageSize?: number; search?: string } = {}): Promise<{ node: { id: number; name: string; instanceName: string | null }; items: Array<remote.RemoteUserRow & { localUserId: number | null; linked: boolean }>; total: number }> {
    const n = this.get(nodeId);
    if (!n) throw new NodeError('نود پیدا نشد / node not found');
    const session = await remote.login(this.endpoint(n));
    const r = await remote.fetchUsers(session, opts);
    const names = r.items.map((u) => u.username).filter(Boolean);
    const linked = new Map<string, number>();
    if (names.length) {
      const marks = names.map(() => '?').join(',');
      for (const row of this.d.db.prepare(`SELECT id, username FROM users WHERE username IN (${marks})`).all(...names) as Array<{ id: number; username: string }>) linked.set(row.username, row.id);
    }
    return {
      node: { id: n.id, name: n.name, instanceName: n.instance_name },
      items: r.items.map((u) => ({ ...u, localUserId: linked.get(u.username) ?? null, linked: linked.has(u.username) })),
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
        await remote.removeUser(await remote.login(this.endpoint(n)), a.remote_user_id);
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
  nodeSummaryForUsers(userIds: number[]): Map<number, Array<{ id: number; name: string; location: string | null; status: string; enabled: boolean }>> {
    const out = new Map<number, Array<{ id: number; name: string; location: string | null; status: string; enabled: boolean }>>();
    if (!userIds.length) return out;
    const marks = userIds.map(() => '?').join(',');
    const rows = this.d.db
      .prepare(`SELECT un.user_id, n.id, n.name, n.enabled, un.status, nl.code
                FROM user_nodes un
                JOIN nodes n ON n.id = un.node_id
                LEFT JOIN node_locations nl ON nl.id = un.location_id
                WHERE un.user_id IN (${marks}) ORDER BY un.id`)
      .all(...userIds) as Array<{ user_id: number; id: number; name: string; enabled: number; status: string; code: string | null }>;
    for (const r of rows) {
      const arr = out.get(r.user_id) ?? [];
      arr.push({ id: r.id, name: r.name, location: r.code ?? null, status: r.status, enabled: !!r.enabled });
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
