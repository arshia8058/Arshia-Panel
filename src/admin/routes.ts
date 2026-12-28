import { linkEndpoint, linkOrigin } from '../services/publicurl.js';
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns/promises';
import net from 'node:net';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { qrSvgOrNull } from '../utils/qr.js';
import type { AppContext } from '../context.js';
import { HttpError, idParam, parseBody, patchOf, perm, requireSession } from './common.js';
import { ALL_PROTOCOLS, GiB, RESET_PERIODS, TZ_OFFSET_MS, type UserInput } from '../modules/users/service.js';
import { generalSettingsSchema, mtprotoSettingsSchema, networkSettingsSchema } from '../services/settings.js';
import { ROLES } from '../security/rbac.js';
import { applyUsersImport, exportUsers, previewUsersImport } from '../services/backup.js';
import { buildHealth } from '../services/health.js';
import { availability, getProfile, PROFILES, validateCombo } from '../profiles/registry.js';
import { outboundFromParams, parseShareLink, paramsFor, shareLink, SS_METHODS, XHTTP_MODES, XRAY_PROTOCOLS, XRAY_TRANSPORTS, type XrayParams } from '../adapters/xray/config.js';
import { singboxOutbound } from '../adapters/singbox/format.js';
import { schemaVersion } from '../db/database.js';
import { SCHEME_VALUES, SECURITY_VALUES, TRANSPORT_VALUES, normalizeSelection, selectionOf, entryProfile } from '../services/catalog.js';
import { httpGet } from '../utils/net.js';
import { WS_CHECK_PATH } from '../services/gateway.js';

import { diagnoseSudoku } from '../services/sudoku-doctor.js';
const usernameRe = /^[A-Za-z0-9_.@-]{2,32}$/;
const userBody = z.object({
  username: z.string().trim().regex(usernameRe, 'username: 2-32 chars, letters/digits/_ . @ -'),
  quotaGb: z.number().min(0).max(1_000_000).default(0),
  days: z.number().int().min(0).max(36500).default(0),
  expireAt: z.number().int().positive().nullable().optional(),
  startOnFirstUse: z.boolean().default(false),
  allowedProtocols: z.array(z.enum(ALL_PROTOCOLS)).min(1).default([...ALL_PROTOCOLS]),
  // independent selection dimensions (never mixed with each other or with the Shadowsocks cipher)
  allowedSchemes: z.array(z.enum(SCHEME_VALUES)).min(1).default([...SCHEME_VALUES]),
  allowedSecurities: z.array(z.enum(SECURITY_VALUES)).min(1).default([...SECURITY_VALUES]),
  allowedTransports: z.array(z.enum(TRANSPORT_VALUES)).min(1).default([...TRANSPORT_VALUES]),
  /** Maximum simultaneous connections (0 = unlimited). */
  deviceLimit: z.number().int().min(0).max(1000).default(0),
  /** Per-user switch for the connection limit (absent on create = the panel default from Settings). */
  connLimitEnabled: z.boolean().optional(),
  /** Bandwidth caps for the whole user in Mbps (0 = unlimited); the Sudoku core enforces them per account. */
  downloadMbps: z.number().int().min(0).max(100_000).default(0),
  uploadMbps: z.number().int().min(0).max(100_000).default(0),
  note: z.string().max(1000).default(''),
  resetPeriod: z.enum(RESET_PERIODS).default('none'),
  // the two end-of-service texts; an empty value means "use the owner default"
  quotaMsgTitle: z.string().max(200).optional(),
  quotaMsgBody: z.string().max(2000).optional(),
  expiryMsgTitle: z.string().max(200).optional(),
  expiryMsgBody: z.string().max(2000).optional(),
  /** Optional Telegram (MTProto) proxy block of the normal create/edit form. */
  telegramProxy: z.boolean().optional(),
  /** 16-byte secret as 32 hex chars, with or without the "dd" prefix; empty = generate one. */
  telegramProxySecret: z.union([z.string().trim().regex(/^(dd)?[0-9a-fA-F]{32}$/, 'secret: 32 hex chars (16 bytes), optional dd prefix'), z.literal('')]).optional(),
  /**
   * Where the user's configs come from: `local` (this panel), `nodes` (its assigned nodes only) or `both`.
   * `nodes` is the node-only mode: the local selection is stored but never served.
   */
  configSource: z.enum(['local', 'nodes', 'both']).optional()
});

function actor(req: FastifyRequest) {
  return req.session!.admin.username;
}

function toInput(b: Partial<z.infer<typeof userBody>>): Partial<UserInput> {
  const out: Partial<UserInput> = {};
  if (b.username !== undefined) out.username = b.username;
  if (b.quotaGb !== undefined) out.quotaBytes = Math.round(b.quotaGb * GiB);
  if (b.days !== undefined) out.durationDays = b.days;
  if (b.expireAt !== undefined) out.expireAt = b.expireAt;
  if (b.startOnFirstUse !== undefined) out.startOnFirstUse = b.startOnFirstUse;
  if (b.allowedProtocols !== undefined) out.allowedProtocols = b.allowedProtocols;
  if (b.allowedSchemes !== undefined) out.allowedSchemes = b.allowedSchemes;
  if (b.allowedSecurities !== undefined) out.allowedSecurities = b.allowedSecurities;
  if (b.allowedTransports !== undefined) out.allowedTransports = b.allowedTransports;
  if (b.deviceLimit !== undefined) out.deviceLimit = b.deviceLimit;
  if (b.connLimitEnabled !== undefined) out.connLimitEnabled = b.connLimitEnabled;
  if (b.downloadMbps !== undefined) out.downloadMbps = b.downloadMbps;
  if (b.uploadMbps !== undefined) out.uploadMbps = b.uploadMbps;
  if (b.note !== undefined) out.note = b.note;
  if (b.resetPeriod !== undefined) out.resetPeriod = b.resetPeriod;
  if (b.quotaMsgTitle !== undefined) out.quotaMsgTitle = b.quotaMsgTitle;
  if (b.quotaMsgBody !== undefined) out.quotaMsgBody = b.quotaMsgBody;
  if (b.expiryMsgTitle !== undefined) out.expiryMsgTitle = b.expiryMsgTitle;
  if (b.expiryMsgBody !== undefined) out.expiryMsgBody = b.expiryMsgBody;
  // The Telegram proxy block travels with the user: the toggle decides 'mtproto' membership and the
  // optional secret replaces the generated one. Absent = leave the user's current state alone.
  if (b.telegramProxy !== undefined) out.telegramProxy = { enabled: b.telegramProxy, secret: b.telegramProxySecret ?? null };
  if (b.configSource !== undefined) out.configSource = b.configSource;
  return out;
}

export function subUrls(ctx: AppContext, token: string) {
  const base = ctx.config.basePath;
  const out: Array<{ name: string; url: string }> = [];
  const pub = ctx.publicUrl.value;
  const ln = ctx.settings.network;
  // Same address as the configs: direct public IP:port (or FORCE_HOST / link host). Never 0.0.0.0, never a fallback.
  // HTTPS name first (client apps and filtered networks need https), then the direct address
  const h = ctx.core.httpsName();
  if (h) out.push({ name: 'HTTPS', url: `https://${h.name}${base}/sub/${token}` });
  const direct = ctx.core.directName();
  if (direct) {
    out.push({ name: 'Direct', url: `http://${direct}:${Number(process.env.LINK_PORT) || ln.linkPort || ctx.core.publicPort}${base}/sub/${token}` });
    return out;
  }
  const e = linkEndpoint({ linkHost: ln.linkHost, linkPort: ln.linkPort, linkTls: ln.linkTls, publicUrl: pub, listenPort: ctx.core.publicPort, env: {} });
  if (!e) return out;
  if (ln.linkHost) out.push({ name: 'Direct', url: `${linkOrigin(e)}${base}/sub/${token}` });
  else if (pub) out.push({ name: 'Direct', url: `${pub.panelUrl.replace(/\/+$/, '')}/sub/${token}` });
  return out;
}

const dayKey = (t: number) => new Date(t + TZ_OFFSET_MS).toISOString().slice(0, 10);

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext) {
  const { core, activity, db } = ctx;
  const users = core.users;

  const me = (req: FastifyRequest) => req.session!.admin;
  const isOperator = (req: FastifyRequest) => me(req).role === 'operator';
  /**
   * Loads a user the caller may touch. An operator reaches only the users it created; any other id is a
   * plain 404, so it cannot learn that the user exists (or belongs to another operator / the owner).
   */
  const ownedUser = (req: FastifyRequest, id: number) => {
    const u = users.get(id);
    if (!u) throw new HttpError(404, 'کاربر یافت نشد / user not found');
    if (isOperator(req) && u.createdBy !== me(req).id) throw new HttpError(404, 'کاربر یافت نشد / user not found');
    return u;
  };

  /**
   * Config quota of an operator (PART 4). Usage is the sum of the *real* config counts of the users this
   * admin created, so deleting a user frees exactly the capacity it consumed. Owners are never limited.
   * The check and the write that follows it run in one synchronous block (SQLite driver is serialized),
   * so two simultaneous requests cannot both slip under a limit that only fits one of them.
   */
  const quotaState = (adminId: number) => {
    const a = ctx.auth.getAdmin(adminId);
    return a ? { admin: a, limit: a.configLimit, used: a.configUsed } : null;
  };
  const assertQuota = (adminId: number, delta: number) => {
    if (!delta || delta < 0) return;
    const q = quotaState(adminId);
    if (!q || q.admin.role === 'owner' || q.limit < 0) return;
    if (q.used + delta > q.limit) {
      throw new HttpError(
        409,
        `سهمیهٔ کانفیگ این اپراتور کافی نیست — سقف ${q.limit}، مصرف‌شده ${q.used}، این کاربر ${delta} کانفیگ می‌سازد (باقی‌مانده ${Math.max(0, q.limit - q.used)}) / config quota exceeded: limit ${q.limit}, used ${q.used}, requested ${delta}`
      );
    }
  };

  app.register(async (s) => {
    s.addHook('preHandler', requireSession(ctx));
    // An operator may use exactly the user APIs below. Hiding the menu is not enough; this gate closes every
    // other admin route even if a future route forgets its own permission check.
    s.addHook('preHandler', async (req) => {
      if (req.session!.admin.role !== 'operator') return;
      const url = req.url.split('?')[0];
      // the raw Sudoku core users API is owner/admin only: an operator has users.write and would otherwise be able
      // to create, edit or delete Sudoku core accounts directly, bypassing ownership and credit rules
      const allowed = ['/api/admin/users', '/api/admin/config-catalog', '/api/admin/config-preview', '/api/admin/subscriptions', '/api/admin/qr', '/api/admin/my/'];
      if (!allowed.some((p) => url === p || url.startsWith(p))) throw new HttpError(403, 'دسترسی کافی ندارید / permission denied');
    });

    // ------------------------------------------------------------ dashboard
    s.get('/api/admin/dashboard', { preHandler: perm('dashboard.read') }, async () => {
      const mem = process.memoryUsage();
      return {
        ...core.dashboard(),
        protocols: core.protocolStatus(),
        services: {
          xray: { state: core.xray.state, version: core.xray.binary?.version ?? null, error: core.xray.lastError, startedAt: core.xray.startedAt },
          mtproto: { ...core.mtproto.health(), dcReachable: core.mtproto.dcReachable, stats: core.mtproto.stats() },
          publicAddress: { url: core.panelUrl(), source: core.httpsName()?.source ?? ctx.publicUrl.value?.source ?? null, port: core.publicPort, httpsName: core.httpsName()?.name ?? null, directName: core.directName() || null },
          bot: { enabled: ctx.bot.config().enabled, lastError: ctx.bot.config().lastError }
        },
        specs: core.serverSpecs(),
        location: core.panelCountry(),
        system: (() => { const m = core.sys.memory(); const c = core.sys.cpu(); return { uptimeSec: Math.round(process.uptime()), hostUptimeSec: Math.round(os.uptime()), rss: mem.rss, heapUsed: mem.heapUsed, memTotal: m.total, memFree: m.free, memUsed: m.used, memScope: m.scope, load: os.loadavg(), cpus: c.effective, cpuScope: c.scope }; })(),
        health: db.prepare('SELECT ts, cpu_pct, rss_bytes, conns FROM system_health WHERE ts > ? ORDER BY ts').all(Date.now() - 6 * 3600_000),
        recentActivity: db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 8').all(),
        notifications: ctx.notifications.list({ limit: 8 }),
        version: ctx.config.version
      };
    });

    // ------------------------------------------------------------ users
    s.get('/api/admin/users', { preHandler: perm('users.read') }, async (req) => {
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25), search: z.string().max(64).optional(), status: z.string().max(20).optional(), sort: z.string().max(20).optional(), createdBy: z.string().max(20).optional(), nodeId: z.coerce.number().int().positive().optional(), nodeMode: z.enum(['any', 'multi', 'none']).optional() }), req.query);
      // an operator is always pinned to its own users; the owner may filter by creator ('owner' = NULL)
      let by: number | null | undefined;
      if (isOperator(req)) by = me(req).id;
      else if (q.createdBy === 'owner') by = null;
      else if (q.createdBy !== undefined) {
        if (!/^\d+$/.test(q.createdBy)) throw new HttpError(400, 'سازندهٔ نامعتبر / invalid creator filter');
        by = Number(q.createdBy);
      }
      const r = users.list({ ...q, createdBy: by });
      // one pass over the live sessions for the whole page (was two scans plus a user-row read per user)
      const summaries = core.conns.summaries(r.items);
      const nodeMap = ctx.nodes.nodeIdsForUsers(r.items.map((u) => u.id));
      const nodeInfo = ctx.nodes.nodeSummaryForUsers(r.items.map((u) => u.id));
      return {
        ...r,
        items: r.items.map((u) => {
          const s = summaries.get(u.id);
          return {
            ...u,
            online: core.online.has(u.id),
            activeConnections: s?.active ?? 0,
            connectionStatus: s?.status ?? 'off',
            nodeIds: nodeMap.get(u.id) ?? [],
            nodes: nodeInfo.get(u.id) ?? []
          };
        }),
        page: q.page,
        pageSize: q.pageSize
      };
    });

    // What the four selection sections can offer on THIS server right now (with real config counts).
    s.get('/api/admin/config-catalog', { preHandler: perm('users.read') }, async () => core.catalogOptions());

    // Preview of a Create-user form selection: the exact configs, their count, incompatible combinations, duplicates.
    const selectionBody = z.object({
      username: z.string().trim().max(32).default('preview'),
      userId: z.number().int().positive().optional(),
      protocols: z.array(z.enum(ALL_PROTOCOLS)).default([...ALL_PROTOCOLS]),
      schemes: z.array(z.enum(SCHEME_VALUES)).default([...SCHEME_VALUES]),
      securities: z.array(z.enum(SECURITY_VALUES)).default([...SECURITY_VALUES]),
      transports: z.array(z.enum(TRANSPORT_VALUES)).default([...TRANSPORT_VALUES]),
      /** Node selections the form currently has; `configSource: 'nodes'` means only those supply the configs. */
      nodes: z.array(z.number().int().positive()).max(50).optional(),
      configSource: z.enum(['local', 'nodes', 'both']).optional()
    });
    s.post('/api/admin/config-preview', { preHandler: perm('users.read') }, async (req) => {
      const b = parseBody(selectionBody, req.body);
      const sel = normalizeSelection(b);
      const r = core.previewSelection(sel, { username: b.username, userId: b.userId });
      const actorId = req.session!.admin.id;
      const q = quotaState(actorId);
      const nodeCount = b.nodes?.length ?? 0;
      // Node-only: the local selection is not what this user receives, so it must not be reported as the count
      // (a "0 configs" preview would be a lie in the other direction). The real number comes from the nodes at
      // create time and is returned in the create answer.
      const nodeOnly = b.configSource === 'nodes';
      const count = nodeOnly ? 0 : r.count;
      return {
        ...r,
        count,
        items: nodeOnly ? [] : r.items,
        configSource: b.configSource ?? 'both',
        nodeCount,
        nodeOnly,
        quota: q && q.admin.role !== 'owner' ? { limit: q.limit, used: q.used, remaining: q.limit < 0 ? -1 : Math.max(0, q.limit - q.used), fits: q.limit < 0 || q.used + count <= q.limit } : { limit: -1, used: q?.used ?? 0, remaining: -1, fits: true }
      };
    });

    // Recompute stored config counts after a server/network change (owner; keeps quotas honest).
    s.post('/api/admin/config-recount', { preHandler: perm('admins.manage') }, async (req) => {
      let n = 0;
      const rows = users.all();
      // A node-only user's count belongs to the nodes (it is written after each sync); recomputing it from this
      // panel's catalog would inflate it with configs the user never receives.
      const counts = new Map(rows.filter((u) => u.configSource !== 'nodes').map((u) => [u.id, core.previewSelection(selectionOf(u), { username: u.username, userId: u.id }).count]));
      db.transaction(() => {
        for (const [id, c] of counts) {
          db.prepare('UPDATE users SET config_count = ? WHERE id = ?').run(c, id);
          n += c;
        }
      })();
      users.changed();
      activity.log('admin', actor(req), 'users.recount', `${rows.length} users`, { configs: n }, req.ip);
      return { ok: true, users: rows.length, configs: n, admins: ctx.auth.listAdmins() };
    });

    s.post('/api/admin/users', { preHandler: perm('users.write') }, async (req) => {
      const b = parseBody(userBody, req.body);
      // Optional multi-node selection: a list of nodes (each with an optional location on that node).
      const nodeSel = parseBody(
        z.object({ nodes: z.array(z.object({ nodeId: z.number().int().positive(), locationId: z.number().int().positive().nullable().optional() })).max(50).optional() }),
        { nodes: (req.body as any)?.nodes }
      );
      // Node-only mode: the user is served exclusively by its nodes. The local selection is still stored (it is
      // the shape of the account, and it takes over if the admin switches back), but nothing local is delivered.
      const configSource: 'local' | 'nodes' | 'both' = b.configSource ?? 'both';
      if (configSource === 'nodes' && !nodeSel.nodes?.length) {
        throw new HttpError(400, 'برای «کانفیگ فقط از نود» باید حداقل یک نود انتخاب شود / node-only configs need at least one node');
      }
      if (users.getByUsername(b.username)) throw new HttpError(409, 'نام کاربری تکراری است / username already exists');
      // The Telegram proxy toggle is one more protocol on the same user record: add it before the
      // preview so its config is counted and charged like any other selection.
      const protocolSel = b.telegramProxy ? Array.from(new Set([...(b.allowedProtocols ?? []), 'mtproto'])) : (b.allowedProtocols ?? []);
      const requested = normalizeSelection({ protocols: protocolSel, schemes: b.allowedSchemes, securities: b.allowedSecurities, transports: b.allowedTransports });
      const hasSudoku = protocolSel.includes('sudoku');
      const sudokuOnly = hasSudoku && protocolSel.every((p) => p === 'sudoku');
      const nodeOnly = configSource === 'nodes';
      let pv: any = null;
      if (!sudokuOnly && !nodeOnly) {
        // backend-side validation of the address scheme: https is only kept when an HTTPS name really exists,
        // whatever the client sent (hiding the option in the UI is not enough)
        pv = core.previewSelection(requested, { username: b.username });
        if (!pv.effectiveSchemes.length) {
          const a = core.schemeAvailability();
          throw new HttpError(
            400,
            a.https
              ? 'فقط https انتخاب شده اما آدرس مستقیم در دسترس نیست / only https was selected but the direct address is not available'
              : 'HTTPS روی این پنل پیکربندی نشده است (Settings → Network)؛ از آدرس مستقیم استفاده کنید / HTTPS is not configured on this panel (Settings → Network); use the direct address'
          );
        }
      }
      // the selection is stored as requested (a filter, not a promise): when an HTTPS name is added later the
      // existing user gains the https links without an edit, and today only the links that really exist are served
      let configCount = nodeOnly ? 0 : sudokuOnly ? 1 : (pv?.count ?? 0);
      if (configCount === 0 && !hasSudoku && !nodeOnly) throw new HttpError(400, 'این ترکیب هیچ کانفیگ معتبری تولید نمی‌کند — انتخاب‌ها را اصلاح کنید / this selection produces no valid config');
      if (configCount === 0 && hasSudoku && !nodeOnly) configCount = 1;
      const adminId = me(req).id;
      const input = toInput(b) as UserInput;
      if (isOperator(req) && (input.quotaBytes ?? 0) <= 0) {
        throw new HttpError(400, 'حجم کاربر باید بیشتر از صفر باشد / the user quota must be more than zero');
      }
      if (input.connLimitEnabled === undefined) {
        input.connLimitEnabled = ctx.settings.general.connectionLimitDefaultEnabled;
        if (input.deviceLimit === 0) input.deviceLimit = ctx.settings.general.connectionLimitDefault;
      }
      // The credit check and the insert run in one transaction: two concurrent requests cannot spend the same
      // free credit, and a rejected request leaves no user row behind.
      const create = () => {
        assertQuota(adminId, configCount);
        // users the owner creates directly have no creator: they belong to the panel, not to an operator
        return users.create({ ...input, createdBy: isOperator(req) ? adminId : null, configCount } as UserInput);
      };
      const u = isOperator(req) ? ctx.operators.withReservation(adminId, input.quotaBytes ?? 0, create) : create();
      // Everything after the insert runs inside one guard: `users.create` already put the row in memory, so if
      // any later step (the activity row, the operator ledger entry, the disk flush) throws, the request must
      // not leave a user behind that the client was told was never created.
      try {
        if (u.allowedProtocols.includes('sudoku')) {
          try { await core.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold', bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
        }
        if (isOperator(req)) ctx.operators.record(adminId, adminId, actor(req), 'user.create', 0, input.quotaBytes ?? 0, u.username);
        activity.log('admin', actor(req), 'users.create', u.username, { quotaGb: b.quotaGb, days: b.days, protocols: b.allowedProtocols, schemes: b.allowedSchemes, securities: b.allowedSecurities, transports: b.allowedTransports, configs: configCount }, req.ip);
        db.flush();
      } catch (e) {
        // roll the row back out of memory and persist that rollback; the operator's reservation is derived from
        // the user rows (SUM over created_by), so removing the user frees the credit as well. No archive row:
        // this user never existed for the admin, so it must not appear as a deleted user in reports.
        try { users.delete(u.id, undefined, false); db.flush(); } catch { /* report the original failure, not the cleanup */ }
        throw e;
      }
      // Multi-node fan-out is deliberately outside the rollback guard: one unreachable node must never undo a
      // user that exists locally. Each node's verdict is returned so the admin sees exactly what happened.
      let nodeResults: Awaited<ReturnType<typeof ctx.nodes.syncUser>> = [];
      if (nodeSel.nodes?.length) {
        try {
          ctx.nodes.setAssignments(u.id, nodeSel.nodes, actor(req), req.ip);
          db.flush();
          nodeResults = await ctx.nodes.syncUser({ id: u.id, username: u.username, allowedProtocols: u.allowedProtocols, quotaBytes: u.quotaBytes, expireAt: u.expireAt }, actor(req), req.ip);
        } catch (e) {
          nodeResults = [{ nodeId: 0, nodeName: '', location: null, ok: false, detail: `انتساب نود انجام نشد: ${(e as Error).message}` }];
        }
      }
      if (nodeOnly) {
        // A node-only user's configs are exactly what the nodes returned. Count that (not the local selection) and
        // refuse a user that would have nothing to connect with — a stored account with zero configs is not a user.
        const real = nodeResults.reduce((sum, r) => sum + (r.ok ? (r.configs?.length ?? 0) : 0), 0);
        if (real === 0) {
          try { users.delete(u.id, undefined, false); db.flush(); } catch { /* report the reason below */ }
          const why = nodeResults.map((r) => `${r.nodeName || `#${r.nodeId}`}: ${r.detail}`).join(' | ');
          throw new HttpError(400, `هیچ نودی کانفیگ نداد؛ کاربر ساخته نشد — ${why || 'no node answered'}`);
        }
        try {
          if (isOperator(req)) assertQuota(adminId, real);
          users.update(u.id, { configCount: real });
          configCount = real;
          db.flush();
        } catch (e) {
          try { users.delete(u.id, undefined, false); db.flush(); } catch { /* report the original failure */ }
          throw e;
        }
      }
      return { ...users.get(u.id)!, configCount, nodes: nodeResults };
    });

    s.get('/api/admin/users/:id', { preHandler: perm('users.read') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const token = users.subToken(u.id);
      const subs = db.prepare('SELECT id, created_at, revoked_at, last_access_at, last_user_agent, access_count FROM subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT 10').all(u.id);
      const mt = core.mtproto.activeByUser().get(u.id);
      const connections = core.conns.userSummary(u.id);
      return {
        ...u,
        online: core.online.has(u.id),
        subscription: { urls: subUrls(ctx, token), history: subs },
        mtprotoConnections: mt ? { conns: mt.conns, ips: mt.ips.size } : null,
        telegramProxy: users.telegramProxy(u.id),
        connections,
        connectionHistory: core.conns.history({ userId: u.id, page: 1, pageSize: 10 })
      };
    });

    s.put('/api/admin/users/:id', { preHandler: perm('users.write') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(patchOf(userBody), req.body);
      if (b.username) {
        const ex = users.getByUsername(b.username);
        if (ex && ex.id !== id) throw new HttpError(409, 'نام کاربری تکراری است / username already exists');
      }
      const cur = ownedUser(req, id);
      const patch = toInput(b) as Partial<UserInput>;
      // `nodes` means "served only by assigned nodes": a user with no assignment would have no config at all, so
      // that combination is refused here instead of being saved as an empty account.
      if (patch.configSource === 'nodes' && !ctx.nodes.assignments(id).length) {
        throw new HttpError(400, 'این کاربر به هیچ نودی متصل نیست؛ اول یک نود اضافه کنید / this user has no node assignment');
      }
      const effectiveSource = patch.configSource ?? cur.configSource;
      // quota 0 means unlimited in this panel: an operator may not turn a user into an unlimited one this way
      if (isOperator(req) && patch.quotaBytes !== undefined && patch.quotaBytes <= 0) {
        throw new HttpError(400, 'حجم کاربر باید بیشتر از صفر باشد / the user quota must be more than zero');
      }
      const selectionChanged = b.allowedProtocols !== undefined || b.allowedSchemes !== undefined || b.allowedSecurities !== undefined || b.allowedTransports !== undefined || b.telegramProxy !== undefined;
      // A node-only user's stored count is the number of node configs, not the local selection: recomputing it
      // from the local catalog would charge the creator for links this user never receives.
      if (selectionChanged && effectiveSource !== 'nodes') {
        const baseProtocols = b.allowedProtocols ?? cur.allowedProtocols;
        const merged = {
          protocols: b.telegramProxy === undefined ? baseProtocols : (b.telegramProxy ? Array.from(new Set([...baseProtocols, 'mtproto'])) : baseProtocols.filter((p) => p !== 'mtproto')),
          schemes: b.allowedSchemes ?? cur.allowedSchemes,
          securities: b.allowedSecurities ?? cur.allowedSecurities,
          transports: b.allowedTransports ?? cur.allowedTransports
        };
        const hasSudokuSel = merged.protocols.includes('sudoku');
        const sudokuOnlySel = hasSudokuSel && merged.protocols.every((p) => p === 'sudoku');
        let next = 0;
        if (!sudokuOnlySel) {
          const pv = core.previewSelection(normalizeSelection(merged), { username: b.username ?? cur.username, userId: id });
          if (!pv.effectiveSchemes.length) throw new HttpError(400, 'HTTPS روی این پنل پیکربندی نشده است / HTTPS is not configured on this panel');
          next = pv.count;
        }
        if (next === 0 && !hasSudokuSel) throw new HttpError(400, 'این ترکیب هیچ کانفیگ معتبری تولید نمی‌کند / this selection produces no valid config');
        patch.configCount = next === 0 && hasSudokuSel ? 1 : next;
        // the creator's quota absorbs only the difference; deleting/freeing configs returns capacity
        if (cur.createdBy != null) assertQuota(cur.createdBy, (next === 0 && hasSudokuSel ? 1 : next) - cur.configCount);
        patch.configCount = next === 0 && hasSudokuSel ? 1 : next;
      }
      // A quota change moves free credit by the difference only. A released (expired) reservation is not
      // reserved again by an edit; renewal does that. The check and the write stay in one transaction.
      const nextQuota = patch.quotaBytes;
      const delta = nextQuota !== undefined && cur.createdBy != null && !cur.quotaReleased ? nextQuota - cur.quotaBytes : 0;
      const update = () => users.update(id, patch);
      const u = cur.createdBy != null && delta > 0 ? ctx.operators.withReservation(cur.createdBy, delta, update) : update();
      const hadSudoku = cur.allowedProtocols.includes('sudoku');
      const hasSudoku = u.allowedProtocols.includes('sudoku');
      if (hadSudoku && patch.username !== undefined && cur.username !== u.username) {
        try { await core.sudoku.syncUser({ username: cur.username, quotaBytes: cur.quotaBytes, expireAt: cur.expireAt, allowed: false, canConnect: false }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
      }
      if (hadSudoku || hasSudoku) {
        try { await core.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: hasSudoku, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold', bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
      }
      if (cur.createdBy != null && nextQuota !== undefined && nextQuota !== cur.quotaBytes && !cur.quotaReleased) {
        ctx.operators.record(cur.createdBy, me(req).id, actor(req), nextQuota > cur.quotaBytes ? 'user.quota_add' : 'user.quota_cut', cur.quotaBytes, nextQuota, u.username);
      }
      db.flush();
      activity.log('admin', actor(req), 'users.update', u.username, b, req.ip);
      return u;
    });

    s.delete('/api/admin/users/:id', { preHandler: perm('users.write') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      await core.removeSudokuUser(u.username);
      core.conns.revokeUser(u.id, 'user_disabled');
      users.delete(u.id, { id: me(req).id, username: actor(req) });
      if (u.createdBy != null) ctx.operators.record(u.createdBy, me(req).id, actor(req), 'user.delete', u.quotaReleased ? 0 : u.quotaBytes, 0, `${u.username} used ${u.used} bytes`);
      db.flush();
      activity.log('admin', actor(req), 'users.delete', u.username, null, req.ip);
      return { ok: true };
    });

    const userAction = (name: string, fn: (id: number, body: any) => unknown, bodySchema: z.ZodTypeAny = z.object({})) =>
      s.post(`/api/admin/users/:id/${name}`, { preHandler: perm('users.write') }, async (req) => {
        const u = ownedUser(req, idParam(req));
        const body = parseBody(bodySchema, req.body);
        const result = await fn(u.id, body);
        activity.log('admin', actor(req), `users.${name.replace(/-/g, '_')}`, u.username, Object.keys(body as object).length ? body : null, req.ip);
        return { ok: true, user: users.get(u.id), ...(result && typeof result === 'object' ? result : {}) };
      });
    userAction('suspend', async (id) => {
      users.setStatus(id, 'suspended');
      core.conns.revokeUser(id, 'user_disabled');
      const u = users.get(id);
      if (u?.allowedProtocols.includes('sudoku')) {
        try { await core.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: false }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
      }
    });
    userAction('reactivate', async (id) => {
      users.setStatus(id, 'active');
      const u = users.get(id);
      if (u?.allowedProtocols.includes('sudoku')) {
        try { await core.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: true, bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
      }
    });
    userAction('renew', async (id, b) => {
      const u = users.get(id)!;
      db.transaction(() => {
        if (u.createdBy != null) ctx.operators.reserveRenewal(id);
        users.renew(id, b.days, b.resetUsage);
      })();
      db.flush();
      const nu = users.get(id)!;
      if (nu.allowedProtocols.includes('sudoku')) {
        try { await core.sudoku.syncUser({ username: nu.username, quotaBytes: nu.quotaBytes, expireAt: nu.expireAt, allowed: true, canConnect: nu.effectiveStatus === 'active' || nu.effectiveStatus === 'on_hold', bandwidthUp: nu.uploadMbps, bandwidthDown: nu.downloadMbps }); } catch (e) { ctx.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`); }
      }
    }, z.object({ days: z.number().int().min(1).max(36500), resetUsage: z.boolean().default(false) }));
    userAction('reset-traffic', async (id) => {
      users.resetTraffic(id);
      const u = users.get(id);
      if (u?.allowedProtocols.includes('sudoku')) {
        await core.syncSudokuUser(u);
      }
    });
    userAction('regenerate-token', (id) => ({ urls: subUrls(ctx, users.regenerateToken(id)) }));
    userAction('regenerate-credentials', (id) => users.regenerateCredentials(id));
    // the Telegram proxy block of the user's own page: enable/disable and/or set a new secret
    userAction('telegram-proxy', (id, b) => users.setTelegramProxy(id, b),
      z.object({ enabled: z.boolean().optional(), secret: z.union([z.string().trim().regex(/^(dd)?[0-9a-fA-F]{32}$/), z.literal('')]).optional() }));

    s.get('/api/admin/users/:id/configs', { preHandler: perm('users.read') }, async (req) => {
      const id = ownedUser(req, idParam(req)).id;
      return { items: (await core.configsFor(id)).map((e) => ({ protocol: e.protocol, transport: e.transport, security: entryProfile(e).security, variant: e.variant ?? null, profileId: e.profileId ?? null, inboundTag: e.inboundTag, remark: e.remark, link: e.link, server: e.endpoint.name, tls: e.endpoint.tls, source: e.source ?? null, extra: e.protocol === 'mtproto' ? { tme: e.params.tme } : undefined })) };
    });

    s.get('/api/admin/users/:id/traffic', { preHandler: perm('users.read') }, async (req) => {
      const id = ownedUser(req, idParam(req)).id;
      const days = Math.min(Number((req.query as any).days) || 30, 365);
      const rows = db.prepare('SELECT bucket, protocol, up, down FROM traffic_logs WHERE user_id = ? AND bucket >= ? ORDER BY bucket').all(id, Date.now() - days * 86_400_000) as any[];
      const byDay = new Map<string, { day: string; up: number; down: number }>();
      for (const r of rows) {
        const k = dayKey(r.bucket);
        const e = byDay.get(k) ?? { day: k, up: 0, down: 0 };
        e.up += r.up;
        e.down += r.down;
        byDay.set(k, e);
      }
      return { days: [...byDay.values()] };
    });

    s.get('/api/admin/users/:id/activity', { preHandler: perm('users.read') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      return activity.list({ page: 1, pageSize: 50, target: u.username });
    });

    // ------------------------------------------------------------ online connections
    // Live sessions measured by the gateway (one row per real transport connection, never per IP).
    s.get('/api/admin/connections', { preHandler: perm('dashboard.read') }, async (req) => {
      const q = parseBody(
        z.object({ search: z.string().max(128).optional(), userId: z.coerce.number().int().positive().optional(), ip: z.string().max(64).optional(), isp: z.string().max(128).optional(), country: z.string().max(8).optional(), protocol: z.string().max(20).optional(), sort: z.enum(['newest', 'oldest', 'user', 'duration']).optional() }),
        req.query
      );
      // a stale snapshot is refreshed in the background; the response never waits on the core
      if (!core.conns.stats().measuredAt || Date.now() - (core.conns.stats().measuredAt ?? 0) > 4000) void core.conns.poll().catch(() => undefined);
      return { ...core.conns.list(q), facets: core.conns.facets(), stats: core.conns.stats(), geo: ctx.settings.general.geoLookupEnabled };
    });

    s.get('/api/admin/connections/history', { preHandler: perm('dashboard.read') }, async (req) => {
      const q = parseBody(z.object({ userId: z.coerce.number().int().positive().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25), search: z.string().max(128).optional(), ip: z.string().max(64).optional() }), req.query);
      return core.conns.history(q);
    });

    s.post('/api/admin/connections/:id/disconnect', { preHandler: perm('users.write') }, async (req) => {
      const id = String((req.params as any).id || '');
      if (!/^[0-9a-f-]{16,64}$/i.test(id)) throw new HttpError(400, 'invalid connection id');
      const ok = core.conns.disconnect(id);
      if (!ok) throw new HttpError(404, 'این اتصال دیگر فعال نیست / connection is not active');
      activity.log('admin', actor(req), 'connections.disconnect', id, null, req.ip);
      return { ok: true };
    });

    s.post('/api/admin/users/:id/disconnect', { preHandler: perm('users.write') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const closed = core.conns.disconnectUser(u.id);
      activity.log('admin', actor(req), 'connections.disconnect_user', u.username, { closed }, req.ip);
      return { ok: true, closed };
    });

    s.post('/api/admin/users/bulk', { preHandler: perm('users.bulk') }, async (req) => {
      const b = parseBody(
        z.object({
          ids: z.array(z.number().int().positive()).min(1).max(5000),
          action: z.enum(['suspend', 'reactivate', 'delete', 'renew', 'reset-traffic', 'set-protocols', 'regenerate-token']),
          days: z.number().int().min(1).max(36500).optional(),
          protocols: z.array(z.enum(ALL_PROTOCOLS)).min(1).optional(),
          confirm: z.literal(true)
        }),
        req.body
      );
      let done = 0;
      const names: string[] = [];
      if (b.action === 'renew' && !b.days) throw new HttpError(400, 'days required');
      // set-protocols changes how many configs each user generates: check every creator's quota delta first
      const planned = new Map<number, number>();
      if (b.action === 'set-protocols') {
        if (!b.protocols) throw new HttpError(400, 'protocols required');
        const deltas = new Map<number, number>();
        for (const id of b.ids) {
          const u = users.get(id);
          if (!u) continue;
          const next = core.selectionCount(normalizeSelection({ protocols: b.protocols, schemes: u.allowedSchemes, securities: u.allowedSecurities, transports: u.allowedTransports }), { username: u.username, userId: id });
          planned.set(id, next);
          if (u.createdBy != null) deltas.set(u.createdBy, (deltas.get(u.createdBy) ?? 0) + next - u.configCount);
        }
        for (const [creator, delta] of deltas) assertQuota(creator, delta);
      }
      const touched = b.ids.map((id) => users.get(id)).filter((u): u is NonNullable<typeof u> => !!u)
        .map((u) => ({ id: u.id, username: u.username, sudoku: u.allowedProtocols.includes('sudoku') }));
      db.transaction(() => {
        // renewal re-reserves the credit of users whose expiry released it; inside this transaction a refusal
        // for one user rolls back every reservation and every renew of the batch
        if (b.action === 'renew') for (const id of b.ids) if (users.get(id)?.createdBy != null) ctx.operators.reserveRenewal(id);
        for (const id of b.ids) {
          const u = users.get(id);
          if (!u) continue;
          names.push(u.username);
          if (b.action === 'suspend') {
            db.prepare("UPDATE users SET status = 'suspended', updated_at = ? WHERE id = ?").run(Date.now(), id);
            core.conns.revokeUser(id, 'user_disabled');
          }
          else if (b.action === 'reactivate') db.prepare("UPDATE users SET status = 'active', updated_at = ? WHERE id = ?").run(Date.now(), id);
          else if (b.action === 'delete') {
            core.conns.revokeUser(id, 'user_disabled');
            // same path as the single delete: archive the usage, keep traffic_logs, charge consumed credit
            users.delete(id, { id: me(req).id, username: actor(req) });
            if (u.createdBy != null) ctx.operators.record(u.createdBy, me(req).id, actor(req), 'user.delete', u.quotaReleased ? 0 : u.quotaBytes, 0, `${u.username} used ${u.used} bytes`);
          }
          else if (b.action === 'renew') {
            const now = Date.now();
            const base = u.expireAt && u.expireAt > now ? u.expireAt : now;
            // same rule as a single renew: a renewed "start on first use" user is activated too
            db.prepare('UPDATE users SET expire_at = ?, activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ?').run(base + b.days! * 86_400_000, now, now, id);
          } else if (b.action === 'reset-traffic') db.prepare('UPDATE users SET used_up = 0, used_down = 0, last_reset_at = ? WHERE id = ?').run(Date.now(), id);
          else if (b.action === 'set-protocols') {
            if (!b.protocols) throw new HttpError(400, 'protocols required');
            db.prepare('UPDATE users SET allowed_protocols = ?, config_count = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(b.protocols), planned.get(id) ?? u.configCount, Date.now(), id);
          }
          done++;
        }
      })();
      if (b.action === 'regenerate-token') {
        // all-or-nothing: a failure in the middle must not leave half the batch on a new token and half on the old
        db.transaction(() => { for (const id of b.ids) if (users.get(id)) users.regenerateToken(id); })();
      }
      // keep the Sudoku core in step with the panel, like the single-user routes do; a failure is logged and
      // the periodic reconciliation pushes the state again
      if (['suspend', 'reactivate', 'delete', 'set-protocols', 'renew'].includes(b.action)) {
        for (const s of touched) {
          try {
            if (b.action === 'delete') {
              await core.removeSudokuUser(s.username);
            } else if (s.sudoku || users.get(s.id)?.allowedProtocols.includes('sudoku')) {
              const u = users.get(s.id);
              if (u?.allowedProtocols.includes('sudoku')) {
                await core.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold', bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps });
              } else if (s.sudoku) {
                await core.removeSudokuUser(s.username);
              }
            }
          } catch (e) { ctx.logs.event('error', 'sudoku', `bulk ${b.action} sync failed: ${(e as Error).message}`); }
        }
      }
      db.flush();
      users.changed();
      activity.log('admin', actor(req), `users.bulk_${b.action.replace(/-/g, '_')}`, `${done} users`, { users: names.slice(0, 100), days: b.days, protocols: b.protocols }, req.ip);
      return { ok: true, affected: done };
    });

    s.post('/api/admin/qr', { preHandler: perm('users.read') }, async (req) => {
      const { text } = parseBody(z.object({ text: z.string().min(1).max(4000) }), req.body);
      const svg = await qrSvgOrNull(text);
      // The library throws when the text cannot fit in a QR code. That is the length of the link the admin
      // asked to encode, not a server fault, so answer 413 with something they can act on.
      if (!svg) throw new HttpError(413, 'این لینک برای QR کد خیلی بلند است — از دکمهٔ کپی استفاده کنید / this link is too long for a QR code — use Copy instead');
      return { svg };
    });

    // ------------------------------------------------------------ subscriptions
    s.get('/api/admin/subscriptions', { preHandler: perm('users.read') }, async (req) => {
      const rows = db.prepare('SELECT user_id, MAX(last_access_at) last_access_at, SUM(access_count) access_count FROM subscriptions WHERE revoked_at IS NULL GROUP BY user_id').all() as any[];
      const m = new Map(rows.map((r) => [r.user_id, r]));
      const ua = db.prepare('SELECT user_id, last_user_agent FROM subscriptions WHERE revoked_at IS NULL AND last_user_agent IS NOT NULL').all() as any[];
      const uam = new Map(ua.map((r) => [r.user_id, r.last_user_agent]));
      return {
        items: users.all().filter((u) => !isOperator(req) || u.createdBy === me(req).id).map((u) => ({
          id: u.id, username: u.username, effectiveStatus: u.effectiveStatus, urls: subUrls(ctx, users.subToken(u.id)),
          lastAccessAt: m.get(u.id)?.last_access_at ?? null, accessCount: m.get(u.id)?.access_count ?? 0, lastUserAgent: uam.get(u.id) ?? null
        }))
      };
    });

    // ------------------------------------------------------------ custom configurations
    const cfgBody = z.object({
      userId: z.number().int().positive(),
      name: z.string().trim().min(1).max(80),
      inboundId: z.number().int().positive(),
      serverId: z.number().int().positive().nullable().default(null),
      enabled: z.boolean().default(true),
      overrides: z.object({
        address: z.string().trim().max(253).regex(/^[A-Za-z0-9.:\-\[\]]*$/).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        tls: z.boolean().optional(),
        sni: z.string().trim().max(253).optional(),
        host: z.string().trim().max(253).optional(),
        fingerprint: z.enum(['chrome', 'firefox', 'safari', 'edge', 'ios', 'android', 'random', 'randomized']).optional()
      }).default({})
    });
    const mapCfg = (r: any) => ({ id: r.id, userId: r.user_id, name: r.name, inboundId: r.inbound_id, serverId: r.server_id, overrides: JSON.parse(r.overrides), enabled: !!r.enabled, createdAt: r.created_at, updatedAt: r.updated_at });
    const previewCfg = (b: z.infer<typeof cfgBody>) => {
      const u = users.adapterUser(b.userId);
      const ib = core.listInbounds().find((i) => i.id === b.inboundId);
      if (!u || !ib) throw new HttpError(400, 'user or inbound not found');
      const srv = b.serverId ? core.getServer(b.serverId) : core.listServers().find((x) => x.kind === 'auto')!;
      const ep0 = srv ? core.endpointFor(srv) : null;
      const o = b.overrides;
      const ep = { ...(ep0 ?? { serverId: null, name: 'custom', address: '', port: 0, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: ctx.config.basePath }), ...(o.address ? { address: o.address } : {}), ...(o.port ? { port: o.port } : {}), ...(o.tls !== undefined ? { tls: o.tls } : {}), ...(o.sni !== undefined ? { sni: o.sni } : {}), ...(o.host !== undefined ? { hostHeader: o.host } : {}), ...(o.fingerprint ? { fingerprint: o.fingerprint } : {}) };
      if (!ep.address || !ep.port) throw new HttpError(400, 'no address: choose a server or set address and port');
      const p = paramsFor(u, ib, ep, b.name);
      return { link: shareLink(p), xray: outboundFromParams(p, b.name), singbox: singboxOutbound({ protocol: p.protocol, transport: p.transport, inboundTag: ib.tag, remark: b.name, link: '', endpoint: ep, params: p as any }, b.name) };
    };
    s.get('/api/admin/configurations', { preHandler: perm('configs.write') }, async () => ({ items: (db.prepare('SELECT * FROM configurations ORDER BY id DESC').all() as any[]).map(mapCfg) }));
    s.post('/api/admin/configurations/preview', { preHandler: perm('configs.write') }, async (req) => previewCfg(parseBody(cfgBody, req.body)));
    s.post('/api/admin/configurations', { preHandler: perm('configs.write') }, async (req) => {
      const b = parseBody(cfgBody, req.body);
      previewCfg(b);
      const now = Date.now();
      const info = db.prepare('INSERT INTO configurations(user_id, name, inbound_id, server_id, overrides, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(b.userId, b.name, b.inboundId, b.serverId, JSON.stringify(b.overrides), b.enabled ? 1 : 0, now, now);
      activity.log('admin', actor(req), 'configs.create', b.name, { userId: b.userId }, req.ip);
      return mapCfg(db.prepare('SELECT * FROM configurations WHERE id = ?').get(Number(info.lastInsertRowid)));
    });
    s.put('/api/admin/configurations/:id', { preHandler: perm('configs.write') }, async (req) => {
      const id = idParam(req);
      const cur = db.prepare('SELECT * FROM configurations WHERE id = ?').get(id) as any;
      if (!cur) throw new HttpError(404, 'not found');
      const b = parseBody(cfgBody, { ...mapCfg(cur), ...(req.body as object) });
      previewCfg(b);
      db.prepare('UPDATE configurations SET user_id = ?, name = ?, inbound_id = ?, server_id = ?, overrides = ?, enabled = ?, updated_at = ? WHERE id = ?').run(b.userId, b.name, b.inboundId, b.serverId, JSON.stringify(b.overrides), b.enabled ? 1 : 0, Date.now(), id);
      activity.log('admin', actor(req), 'configs.update', b.name, null, req.ip);
      return mapCfg(db.prepare('SELECT * FROM configurations WHERE id = ?').get(id));
    });
    s.delete('/api/admin/configurations/:id', { preHandler: perm('configs.write') }, async (req) => {
      const id = idParam(req);
      db.prepare('DELETE FROM configurations WHERE id = ?').run(id);
      activity.log('admin', actor(req), 'configs.delete', String(id), null, req.ip);
      return { ok: true };
    });
    s.get('/api/admin/configurations/:id/export', { preHandler: perm('configs.write') }, async (req) => {
      const cur = db.prepare('SELECT * FROM configurations WHERE id = ?').get(idParam(req)) as any;
      if (!cur) throw new HttpError(404, 'not found');
      return previewCfg(parseBody(cfgBody, mapCfg(cur)));
    });

    // ------------------------------------------------------------ protocols / inbounds / xray
    s.get('/api/admin/protocols', { preHandler: perm('dashboard.read') }, async () => ({
      protocols: core.protocolStatus(),
      inbounds: core.rawInbounds().map((i: any) => ({ ...i, test: core.testResults('xray')[i.tag] ?? null })),
      mtprotoTest: core.testResults('mtproto').mtproto ?? null,
      xray: { state: core.xray.state, version: core.xray.binary?.version ?? null, source: core.xray.binary?.source ?? null, error: core.xray.lastError, startedAt: core.xray.startedAt, restarts: core.xray.restarts, output: core.xray.recentOutput(), enabled: core.protocolEnabled('xray') },
      capability: { xray: await core.xray.detectCapability(), mtproto: { supported: core.mtproto.dcReachable !== false, reasons: [] } },
      dropped: [
        { name: 'wireguard', reason: 'Removed by design: needs inbound UDP plus a TUN device or a userspace netstack server; the target host (non-root, no /dev/net/tun, no CAP_NET_ADMIN, single TCP port) cannot run it. See docs/AMYRAX-PARITY.md.' },
        { name: 'openvpn', reason: 'Removed by design: an OpenVPN server needs a TUN/TAP device (root or CAP_NET_ADMIN), unavailable on the target host. See docs/AMYRAX-PARITY.md.' }
      ],
      ssMethods: SS_METHODS
    }));

    s.put('/api/admin/protocols/:name', { preHandler: perm('protocols.manage') }, async (req) => {
      const name = (req.params as any).name;
      if (!['xray', 'vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto', 'sudoku'].includes(name)) throw new HttpError(404, 'unknown protocol');
      const { enabled } = parseBody(z.object({ enabled: z.boolean() }), req.body);
      db.prepare('UPDATE protocols SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name);
      if (name === 'xray') {
        if (enabled) await core.xray.start().catch((e) => ctx.logs.event('error', 'protocol', `xray start failed: ${(e as Error).message}`));
        else await core.xray.stop();
      } else if (name === 'sudoku') {
        if (enabled) await core.sudoku.start().catch((e) => ctx.logs.event('error', 'protocol', `sudoku start failed: ${(e as Error).message}`));
        else await core.sudoku.stop();
      } else await core.syncAdapters();
      if (name === 'mtproto') await core.mtproto.sync(users.adapterUsers());
      core.invalidatePreview();
      activity.log('admin', actor(req), 'protocols.toggle', name, { enabled }, req.ip);
      // Report the real outcome, not the requested one: enabling a protocol whose core failed to start
      // (binary download failed, port conflict, no gateway) is saved but NOT working, and the UI must
      // be able to say so instead of showing a green toggle over a dead core.
      if (name === 'xray') {
        const ok = enabled ? core.xray.state === 'running' : core.xray.state !== 'running';
        return { ok, enabled, state: core.xray.state, error: ok ? null : core.xray.lastError || `xray is ${core.xray.state}` };
      }
      if (name === 'sudoku') {
        const ok = enabled ? core.sudoku.state === 'running' : core.sudoku.state !== 'running';
        return { ok, enabled, state: core.sudoku.state, error: ok ? null : core.sudoku.lastError || `sudoku is ${core.sudoku.state}` };
      }
      if (name === 'mtproto') {
        const h = core.mtproto.health();
        const ok = enabled ? h.running : !h.running;
        return { ok, enabled, running: h.running, error: ok ? null : h.detail };
      }
      // vless/vmess/trojan/shadowsocks ride the Xray core: saved always, applied only when it runs.
      const applied = core.xray.state === 'running';
      return { ok: applied || !core.protocolEnabled('xray'), enabled, applied, state: core.xray.state, error: applied ? null : core.xray.lastError || `saved, but xray is ${core.xray.state} so it is not applied yet` };
    });

    const inboundBody = z.object({
      protocol: z.enum(XRAY_PROTOCOLS),
      transport: z.enum(XRAY_TRANSPORTS),
      path: z.string().regex(/^\/[A-Za-z0-9._~\-/]{2,100}$/, 'path must start with / and use URL-safe characters'),
      enabled: z.boolean().default(true),
      method: z.enum(SS_METHODS).optional(),
      security: z.enum(['none', 'reality']).default('none'),
      sni: z.string().regex(/^[a-z0-9.-]{3,253}$/i, 'invalid server name').optional(),
      target: z.string().regex(/^[a-z0-9.-]{3,253}:\d{1,5}$/i, 'target must be host:port').optional(),
      modes: z.array(z.enum(XHTTP_MODES)).min(1).max(3).optional()
    });
    /** Combinations the panel can actually serve on its single port (each one is covered by the real tests). */
    const inboundProblem = (b: { protocol: string; transport: string; path: string; security?: string }) => {
      const v = validateCombo({ protocol: b.protocol, transport: b.transport, security: b.security === 'reality' ? 'reality' : 'none' });
      if (!v.ok) return v.reason;
      if (b.transport === 'grpc' && !/^\/[A-Za-z0-9._-]{2,100}$/.test(b.path)) return 'gRPC service name: one path segment (e.g. /svc.vless)';
      return null;
    };
    const inboundSettings = (b: { protocol: string; transport: string; method?: string; security?: string; sni?: string; target?: string; modes?: string[] }) => {
      const st: Record<string, unknown> = {};
      if (b.protocol === 'shadowsocks') st.method = b.method || 'aes-256-gcm';
      if (b.security === 'reality') Object.assign(st, { security: 'reality', target: b.target || 'www.microsoft.com:443', sni: b.sni || (b.target || 'www.microsoft.com:443').split(':')[0] });
      if (b.transport === 'xhttp' && b.modes) st.modes = b.modes;
      return st;
    };
    const reservedPath = (p: string) => /^\/(api|sub|assets|healthz|health|sub-assets)(\/|$)/.test(p) || p === WS_CHECK_PATH;
    /** SNI routing is by exact name: two enabled REALITY/TLS inbounds with one SNI cannot both be served. */
    const duplicateSni = (sni: string | undefined, exceptId?: number) => {
      if (!sni) return false;
      const rows = db.prepare('SELECT id, settings FROM inbounds WHERE enabled = 1').all() as any[];
      return rows.some((r) => r.id !== exceptId && (() => { try { const st = JSON.parse(r.settings || '{}'); return (st.sni || st.tlsSni || '').toLowerCase() === sni.toLowerCase(); } catch { return false; } })());
    };
    /** An inbound change is only "ok" when the running core actually applied it (or Xray is disabled). */
    const inboundResult = (extra: Record<string, unknown> = {}) => {
      const applied = core.xray.state === 'running';
      const ok = applied || !core.protocolEnabled('xray');
      return { ok, saved: true, applied, state: core.xray.state, error: ok ? null : core.xray.lastError || `saved, but xray is ${core.xray.state} so the change is not applied`, ...extra };
    };
    s.post('/api/admin/inbounds', { preHandler: perm('protocols.manage') }, async (req) => {
      const b = parseBody(inboundBody, req.body);
      if (reservedPath(b.path)) throw new HttpError(400, 'this path is reserved by the panel');
      const prob = inboundProblem(b);
      if (prob) throw new HttpError(400, prob);
      if (b.enabled && b.security === 'reality' && duplicateSni(b.sni || (b.target || 'www.microsoft.com:443').split(':')[0])) throw new HttpError(409, 'SNI already used by another enabled inbound');
      const tag = `${b.protocol}-${b.transport}${b.security === 'reality' ? '-reality' : ''}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        db.prepare('INSERT INTO inbounds(tag, protocol, transport, path, enabled, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(tag, b.protocol, b.transport, b.path, b.enabled ? 1 : 0, JSON.stringify(inboundSettings(b)), Date.now());
      } catch {
        throw new HttpError(409, 'path already in use');
      }
      await core.xray.apply(true);
      core.invalidatePreview();
      activity.log('admin', actor(req), 'inbounds.create', tag, b, req.ip);
      return inboundResult({ tag });
    });
    s.put('/api/admin/inbounds/:id', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = idParam(req);
      const cur = db.prepare('SELECT * FROM inbounds WHERE id = ?').get(id) as any;
      if (!cur) throw new HttpError(404, 'not found');
      const b = parseBody(z.object({ enabled: z.boolean().optional(), path: inboundBody.shape.path.optional(), method: z.enum(SS_METHODS).optional(), sni: inboundBody.shape.sni, target: inboundBody.shape.target, modes: inboundBody.shape.modes }), req.body);
      if (b.path && reservedPath(b.path)) throw new HttpError(400, 'this path is reserved by the panel');
      const settings = JSON.parse(cur.settings || '{}');
      if (b.path) {
        const prob = inboundProblem({ protocol: cur.protocol, transport: cur.transport, path: b.path, security: settings.security });
        if (prob) throw new HttpError(400, prob);
      }
      if (b.method && cur.protocol === 'shadowsocks') settings.method = b.method;
      if (settings.security === 'reality') {
        if (b.sni) settings.sni = b.sni;
        if (b.target) settings.target = b.target;
      }
      if (b.modes && cur.transport === 'xhttp') settings.modes = b.modes;
      const willEnable = b.enabled === undefined ? !!cur.enabled : b.enabled;
      if (willEnable && settings.sni && duplicateSni(settings.sni, id)) throw new HttpError(409, 'SNI already used by another enabled inbound');
      try {
        db.prepare('UPDATE inbounds SET enabled = ?, path = ?, settings = ? WHERE id = ?').run(b.enabled === undefined ? cur.enabled : b.enabled ? 1 : 0, b.path ?? cur.path, JSON.stringify(settings), id);
      } catch {
        throw new HttpError(409, 'path already in use');
      }
      await core.xray.apply(true);
      core.invalidatePreview();
      activity.log('admin', actor(req), 'inbounds.update', cur.tag, b, req.ip);
      return inboundResult();
    });
    s.delete('/api/admin/inbounds/:id', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = idParam(req);
      const cur = db.prepare('SELECT * FROM inbounds WHERE id = ?').get(id) as any;
      if (!cur) throw new HttpError(404, 'not found');
      db.prepare('DELETE FROM inbounds WHERE id = ?').run(id);
      await core.xray.apply(true);
      core.invalidatePreview();
      activity.log('admin', actor(req), 'inbounds.delete', cur.tag, null, req.ip);
      return inboundResult();
    });

    /** Connection Profile registry with host support and Xray version gating (shared source of truth for the UI). */
    s.get('/api/admin/profiles', { preHandler: perm('protocols.manage') }, async () => {
      const version = core.xray.binary?.version ?? null;
      return { xrayVersion: version, profiles: PROFILES.map((p) => ({ ...p, adminEnabled: core.profileEnabled(p.id), availability: availability(p, version, { directTls: core.directTlsEnabled() }) })) };
    });
    /** Turn one supported profile off/on for every subscription (does not touch inbounds or other profiles). */
    s.put('/api/admin/profiles/:id', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = String((req.params as any).id);
      const p = getProfile(id);
      if (!p) throw new HttpError(404, 'unknown profile');
      const b = parseBody(z.object({ enabled: z.boolean() }), req.body);
      if (b.enabled && p.status !== 'supported') throw new HttpError(400, p.reason || 'profile is not supported on this host');
      if (b.enabled && p.requiresDirectTls && !core.directTlsEnabled()) throw new HttpError(400, 'raw TCP + TLS needs a certificate first (Settings → Security → Direct TLS)');
      core.setProfileEnabled(id, b.enabled);
      activity.log('admin', actor(req), 'profiles.toggle', id, b, req.ip);
      return { ok: true };
    });

    s.post('/api/admin/protocols/test', { preHandler: perm('protocols.manage') }, async (req) => {
      const { key } = parseBody(z.object({ key: z.string().max(80) }), req.body);
      if (key === 'all') return { results: await core.runAllTests(actor(req)) };
      return { result: await core.runTest(key, actor(req)) };
    });

    // ------------------------------------------------ direct TLS (raw VLESS + TLS with the panel's own certificate)
    s.get('/api/admin/system/direct-tls', { preHandler: perm('dashboard.read') }, async () => core.directTlsInfo());
    s.post('/api/admin/system/direct-tls', { preHandler: perm('system.manage') }, async (req) => {
      const b = parseBody(
        z.object({
          certPem: z.string().min(50).max(64 * 1024),
          keyPem: z.string().min(50).max(64 * 1024),
          sni: z.string().trim().min(3).max(253)
        }),
        req.body
      );
      try {
        const r = core.saveDirectTls(b);
        // never log the key or the certificate body: only the name it is issued for
        activity.log('admin', actor(req), 'system.direct_tls_set', b.sni, { sni: b.sni }, req.ip);
        return r.info;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.delete('/api/admin/system/direct-tls', { preHandler: perm('system.manage') }, async (req) => {
      core.clearDirectTls();
      activity.log('admin', actor(req), 'system.direct_tls_clear', null, null, req.ip);
      return { ok: true, ...core.directTlsInfo() };
    });

    // PART 6 — per-config health (every generated config, last real test, explicit status)
    s.get('/api/admin/config-health', { preHandler: perm('dashboard.read') }, async () => {
      const items = core.configHealth();
      const summary: Record<string, number> = {};
      for (const r of items) summary[r.status] = (summary[r.status] ?? 0) + 1;
      return { items, summary, xray: core.xray.state, mtproto: core.mtproto.health().running };
    });
    s.post('/api/admin/config-health/test', { preHandler: perm('protocols.manage') }, async (req) => {
      const b = parseBody(z.object({ tag: z.string().max(80).optional() }), req.body);
      if (b.tag) await core.runTest(b.tag, actor(req));
      else await core.runAllTests(actor(req));
      const items = core.configHealth();
      // loopback-only results; ok only when every row actually passed the loopback test
      return { ok: items.length > 0 && items.every((i) => i.ok === true), scope: 'loopback', items };
    });

    s.post('/api/admin/xray/restart', { preHandler: perm('protocols.manage') }, async (req) => {
      if (!core.xray.binary) await core.xray.start();
      else await core.xray.apply(true);
      core.invalidatePreview();
      activity.log('admin', actor(req), 'xray.restart', null, null, req.ip);
      return { ok: core.xray.state === 'running', state: core.xray.state, error: core.xray.state === 'running' ? null : core.xray.lastError || `xray is ${core.xray.state}` };
    });

    s.post('/api/admin/egress/check', { preHandler: perm('protocols.manage') }, async (req) => {
      const { link } = parseBody(z.object({ link: z.string().trim().min(1).max(4000) }), req.body);
      if (!core.xray.binary) throw new HttpError(409, 'Xray is not installed yet');
      let outbound: Record<string, unknown>;
      try {
        outbound = link.startsWith('{') ? JSON.parse(link) : outboundFromParams(parseShareLink(link), 'egress');
      } catch (e) {
        throw new HttpError(400, `invalid link: ${(e as Error).message}`);
      }
      const file = `${ctx.config.dataDir}/tmp/egress-check-${Date.now()}.json`;
      fs.mkdirSync(`${ctx.config.dataDir}/tmp`, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ log: { loglevel: 'warning' }, inbounds: [], outbounds: [{ ...outbound, tag: 'egress' }] }), { mode: 0o600 });
      const r = await core.xray.testConfig(file);
      fs.rmSync(file, { force: true });
      return { valid: r.ok, output: r.output, note: 'Validated with xray -test only; this does not prove the upstream server is reachable.' };
    });

    // ------------------------------------------------------------ MTProto
    s.get('/api/admin/mtproto', { preHandler: perm('dashboard.read') }, async () => {
      const active = core.mtproto.activeByUser();
      return {
        settings: ctx.settings.mtproto,
        status: core.protocolStatus().find((p) => p.name === 'mtproto'),
        health: core.mtproto.health(),
        stats: core.mtproto.stats(),
        dcReachable: core.mtproto.dcReachable,
        totalConnections: core.mtproto.totalConnections,
        rejected: core.mtproto.rejected,
        lastError: core.mtproto.lastError,
        middleProxy: core.mtproto.middleProxyStatus(),
        test: core.testResults('mtproto').mtproto ?? null,
        endpoints: core.endpoints('mtproto').filter((e) => !e.endpoint.tls).map((e) => ({ name: e.server.name, address: e.endpoint.address, port: e.endpoint.port })),
        users: users.all().filter((u) => u.allowedProtocols.includes('mtproto')).map((u) => ({ id: u.id, username: u.username, effectiveStatus: u.effectiveStatus, active: active.get(u.id)?.conns ?? 0, ips: active.get(u.id)?.ips.size ?? 0 }))
      };
    });
    s.put('/api/admin/mtproto/settings', { preHandler: perm('protocols.manage') }, async (req) => {
      const b = parseBody(patchOf(mtprotoSettingsSchema), req.body);
      // stamp the sponsored-channel changes so the UI can show when they were last edited
      if (b.adTag !== undefined || b.adTagEnabled !== undefined || b.adTagChannel !== undefined) b.adTagUpdatedAt = Date.now();
      const next = ctx.settings.update('mtproto', b as any);
      core.invalidatePreview();
      await core.mtproto.sync(users.adapterUsers());
      activity.log('admin', actor(req), 'mtproto.settings', null, b, req.ip);
      return next;
    });

    // Real sponsored-channel check: tag → ME config → pick → nonce + handshake. Reports each stage; the panel
    // never claims "working" from a stored setting alone.
    s.post('/api/admin/mtproto/sponsored-check', { preHandler: perm('protocols.manage') }, async (req) => {
      const r = await core.mtproto.sponsoredDiagnose();
      activity.log('admin', actor(req), 'mtproto.sponsored_check', null, { ok: r.ok, failed: r.stages.filter((x) => !x.ok).map((x) => x.name) }, req.ip);
      return r;
    });

    // ------------------------------------------------------------ Sudoku
    s.get('/api/admin/sudoku', { preHandler: perm('dashboard.read') }, async () => {
      const st = await core.sudoku.status();
      const warnings: string[] = [];
      if (core.publicPort && st.port === core.publicPort) warnings.push(`Sudoku port ${st.port} is the panel gateway port; the core cannot bind it. Choose a different port the host forwards.`);
      else warnings.push(`Sudoku needs its own reachable TCP port (${st.port}), separate from the panel port${core.publicPort ? ` ${core.publicPort}` : ''}. On a single-port host only the panel port is forwarded, so Sudoku is unreachable from outside there.`);
      if (!st.runnable && st.installed) warnings.push('The Sudoku binary on disk is not runnable (corrupt or wrong architecture); install/replace it.');
      return { ...st, warnings };
    });
    // Backend self-test for the Sudoku page: proves install/process/listener/config/users/API/link/YAML from
    // inside the panel. It never starts a core, never dials the proxy port and never invents a client result.
    s.get('/api/admin/sudoku/diagnose', { preHandler: perm('dashboard.read') }, async (req) => {
      const q = (req.query || {}) as any;
      const userId = q.userId ? Number(q.userId) : null;
      const u = userId ? users.get(userId) : null;
      let clashUrl: string | null = null;
      if (u) {
        const url = subUrls(ctx, users.subToken(u.id))[0]?.url;
        if (url) clashUrl = `${url}?format=clash`;
      }
      return diagnoseSudoku(core, { userId: u ? u.id : null, clashUrl });
    });
    s.post('/api/admin/sudoku/install', { preHandler: perm('protocols.manage') }, async (req) => {
      try {
        const r = await core.sudoku.install();
        activity.log('admin', actor(req), 'sudoku.install', null, null, req.ip);
        return r;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/sudoku/start', { preHandler: perm('protocols.manage') }, async (req) => {
      try {
        await core.sudoku.start();
        activity.log('admin', actor(req), 'sudoku.start', null, null, req.ip);
        if (core.sudoku.state !== 'running') throw new HttpError(502, core.sudoku.lastError || `sudoku is ${core.sudoku.state}, not running`);
        return await core.sudoku.status();
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/sudoku/stop', { preHandler: perm('protocols.manage') }, async (req) => {
      await core.sudoku.stop();
      activity.log('admin', actor(req), 'sudoku.stop', null, null, req.ip);
      return await core.sudoku.status();
    });
    s.post('/api/admin/sudoku/restart', { preHandler: perm('protocols.manage') }, async (req) => {
      try {
        await core.sudoku.restart();
        activity.log('admin', actor(req), 'sudoku.restart', null, null, req.ip);
        if (core.sudoku.state !== 'running') throw new HttpError(502, core.sudoku.lastError || `sudoku is ${core.sudoku.state}, not running`);
        return await core.sudoku.status();
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.put('/api/admin/sudoku/settings', { preHandler: perm('protocols.manage') }, async (req) => {
      const b = parseBody(z.object({ port: z.number().int().min(1).max(65535).optional(), controllerPort: z.number().int().min(1).max(65535).optional() }), req.body);
      const oldPort = core.sudoku.port();
      const oldControllerPort = core.sudoku.controllerPort();
      const wasRunning = core.sudoku.state === 'running';
      const changed = (b.port !== undefined && b.port !== oldPort) || (b.controllerPort !== undefined && b.controllerPort !== oldControllerPort);
      if (b.port !== undefined) core.sudoku.setPort(b.port);
      if (b.controllerPort !== undefined) core.sudoku.setControllerPort(b.controllerPort);
      try { core.sudoku.writeConfig(); } catch { /* keys not initialized yet; start() writes it */ }
      core.invalidatePreview();
      // A port change must move the listener before any link advertises the new port: restart a running
      // core now, and if it does not come up on the new port, revert so links keep pointing at a port
      // that actually answers instead of a dead one.
      if (changed && wasRunning) {
        await core.sudoku.restart().catch((e) => { core.sudoku.lastError = (e as Error).message; });
        if (core.sudoku.state !== 'running') {
          const err = core.sudoku.lastError || `sudoku did not start on port ${core.sudoku.port()}`;
          core.sudoku.setPort(oldPort);
          core.sudoku.setControllerPort(oldControllerPort);
          try { core.sudoku.writeConfig(); } catch { /* ignore */ }
          core.invalidatePreview();
          await core.sudoku.restart().catch(() => undefined);
          activity.log('admin', actor(req), 'sudoku.settings', null, { ...b, reverted: true, error: err }, req.ip);
          throw new HttpError(502, `Sudoku port change failed and was reverted to ${oldPort}: ${err}`);
        }
      }
      activity.log('admin', actor(req), 'sudoku.settings', null, b, req.ip);
      return await core.sudoku.status();
    });
    s.get('/api/admin/sudoku/users', { preHandler: perm('protocols.manage') }, async () => ({ items: core.sudoku.listUsers(), live: await (async () => { try { return await core.sudoku.fetchUsers(); } catch { return null; } })() }));
    s.post('/api/admin/sudoku/users', { preHandler: perm('protocols.manage') }, async (req) => {
      const b = parseBody(z.object({ alias: z.string().trim().min(1).max(64), bandwidthUp: z.number().min(0).max(10000).default(0), bandwidthDown: z.number().min(0).max(10000).default(0), data: z.number().min(0).max(1_000_000).default(0), blocked: z.boolean().default(false), expiresAt: z.number().min(0).default(0) }), req.body);
      try {
        const u = await core.sudoku.createUser({ ...b, expiresAt: b.expiresAt });
        activity.log('admin', actor(req), 'sudoku.user.create', u.alias, b, req.ip);
        return u;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.put('/api/admin/sudoku/users/:id', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = String((req.params as any).id);
      const b = parseBody(z.object({ alias: z.string().trim().min(1).max(64).optional(), bandwidthUp: z.number().min(0).max(10000).optional(), bandwidthDown: z.number().min(0).max(10000).optional(), data: z.number().min(0).max(1_000_000).optional(), blocked: z.boolean().optional(), expiresAt: z.number().min(0).optional() }), req.body);
      try {
        const u = await core.sudoku.updateUser(id, { alias: b.alias, bandwidthUp: b.bandwidthUp, bandwidthDown: b.bandwidthDown, data: b.data, blocked: b.blocked, expiresAt: b.expiresAt });
        activity.log('admin', actor(req), 'sudoku.user.update', u.alias, b, req.ip);
        return u;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.delete('/api/admin/sudoku/users/:id', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = String((req.params as any).id);
      await core.sudoku.deleteUser(id);
      activity.log('admin', actor(req), 'sudoku.user.delete', id, null, req.ip);
      return { ok: true };
    });
    /**
     * Single source of truth for the Sudoku public endpoint (manual export *and* subscription links use it).
     * It is the address the server can actually be dialled on — an A-record name or the public IP — with the
     * core's own listening port; never the panel's HTTPS/edge hostname.
     */
    const sudokuPublicEndpoint = () => {
      const host = (core.sudokuLinkHost() || '').trim();
      const port = core.sudoku.port();
      const authority = host ? `${host}:${port}` : '';
      const warning = authority
        ? null
        : 'آدرس عمومی Sudoku مشخص نیست: در تنظیمات شبکه، نام دامنه (A) یا IP عمومی را تعیین کنید';
      return { host, port, authority, warning };
    };

    s.post('/api/admin/sudoku/users/:id/export-link', { preHandler: perm('protocols.manage') }, async (req) => {
      const id = String((req.params as any).id);
      // The public endpoint is decided here, once, from the panel's own configuration — never by the browser:
      // a Cloudflare/edge hostname plus the raw Sudoku port is not a reachable endpoint. `publicHost` is accepted
      // for older callers but ignored on purpose.
      parseBody(z.object({ publicHost: z.string().trim().max(253).optional() }), req.body ?? {});
      try {
        const { authority, warning } = sudokuPublicEndpoint();
        const link = core.sudoku.exportUserLink(id, authority);
        return { link, endpoint: authority || null, warning };
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/sudoku/export-link', { preHandler: perm('protocols.manage') }, async (req) => {
      parseBody(z.object({ publicHost: z.string().trim().max(253).optional() }), req.body ?? {});
      try {
        const { authority, warning } = sudokuPublicEndpoint();
        const link = await core.sudoku.exportLink(authority);
        return { link, endpoint: authority || null, warning };
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });

    // ------------------------------------------------------------ servers
    const serverBody = z.object({
      name: z.string().trim().min(1).max(60),
      address: z.string().trim().max(253).regex(/^[A-Za-z0-9.:\-\[\]]*$/, 'invalid address'),
      port: z.number().int().min(0).max(65535),
      tls: z.boolean().default(false),
      sni: z.string().trim().max(253).default(''),
      hostHeader: z.string().trim().max(253).default(''),
      fingerprint: z.string().trim().max(20).default('chrome'),
      enabled: z.boolean().default(true),
      protocols: z.array(z.enum(ALL_PROTOCOLS)).default([]),
      /** transports this address carries; empty = all */
      transports: z.array(z.enum(TRANSPORT_VALUES)).default([]),
      note: z.string().max(500).default('')
    });
    // Address report: per transport, which address really carries it and what each policy yields (measured
    // from generated configs). Read-only; the UI shows it next to the transport-routing selects.
    s.get('/api/admin/addressing', { preHandler: perm('dashboard.read') }, async () => core.addressingReport());
    s.get('/api/admin/servers', { preHandler: perm('dashboard.read') }, async () => ({
      items: core.listServers().map((sv) => ({ ...sv, endpoint: core.endpointFor(sv), country: core.serverCountry(sv) })),
      publicPort: core.publicPort,
      publicUrl: ctx.publicUrl.value?.panelUrl ?? null,
      publicSource: ctx.publicUrl.value?.source ?? null
    }));
    s.post('/api/admin/servers', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(serverBody, req.body);
      if (!b.address || !b.port) throw new HttpError(400, 'address and port are required');
      const info = db.prepare('INSERT INTO servers(name, kind, address, port, tls, sni, host_header, fingerprint, enabled, protocols, transports, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(b.name, 'custom', b.address, b.port, b.tls ? 1 : 0, b.sni, b.hostHeader, b.fingerprint, b.enabled ? 1 : 0, JSON.stringify(b.protocols), JSON.stringify(b.transports), b.note, Date.now());
      activity.log('admin', actor(req), 'servers.create', b.name, null, req.ip);
      const sv = core.getServer(Number(info.lastInsertRowid))!;
      core.invalidatePreview();
      void core.checkServer(sv).catch((e) => ctx.logs.event('warn', 'core', `background server check failed for ${sv.name}: ${(e as Error).message}`));
      return sv;
    });
    s.put('/api/admin/servers/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const sv = core.getServer(idParam(req));
      if (!sv) throw new HttpError(404, 'not found');
      const b = parseBody(serverBody, { ...sv, ...(req.body as object) });
      db.prepare('UPDATE servers SET name = ?, address = ?, port = ?, tls = ?, sni = ?, host_header = ?, fingerprint = ?, enabled = ?, protocols = ?, transports = ?, note = ? WHERE id = ?').run(b.name, sv.kind === 'custom' ? b.address : sv.address, sv.kind === 'custom' ? b.port : sv.port, sv.kind === 'custom' ? (b.tls ? 1 : 0) : sv.tls ? 1 : 0, b.sni, b.hostHeader, b.fingerprint, b.enabled ? 1 : 0, JSON.stringify(b.protocols), JSON.stringify(b.transports), b.note, sv.id);
      activity.log('admin', actor(req), 'servers.update', b.name, null, req.ip);
      core.invalidatePreview();
      return core.getServer(sv.id);
    });
    s.delete('/api/admin/servers/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const sv = core.getServer(idParam(req));
      if (!sv) throw new HttpError(404, 'not found');
      if (sv.kind !== 'custom') throw new HttpError(400, 'built-in servers can be disabled, not deleted');
      db.prepare('DELETE FROM servers WHERE id = ?').run(sv.id);
      core.invalidatePreview();
      activity.log('admin', actor(req), 'servers.delete', sv.name, null, req.ip);
      return { ok: true };
    });
    s.post('/api/admin/servers/:id/check', { preHandler: perm('dashboard.read') }, async (req) => {
      const sv = core.getServer(idParam(req));
      if (!sv) throw new HttpError(404, 'not found');
      return core.checkServer(sv);
    });

    /** Public connectivity check (DNS, reaches this panel, HTTPS, WebSocket through the host). */
    s.post('/api/admin/connectivity-check', { preHandler: perm('dashboard.read') }, async (req) => {
      const { serverId } = parseBody(z.object({ serverId: z.number().int().positive() }), req.body);
      const sv = core.getServer(serverId);
      const ep = sv ? core.endpointFor(sv) : null;
      if (!ep) throw new HttpError(400, 'server has no address');
      const steps: Array<{ step: string; ok: boolean; detail: string }> = [];
      try {
        const ips = net.isIP(ep.address) ? [ep.address] : (await dns.lookup(ep.address, { all: true })).map((a) => a.address);
        steps.push({ step: 'dns', ok: true, detail: ips.join(', ') });
      } catch (e) {
        steps.push({ step: 'dns', ok: false, detail: (e as Error).message });
        return { steps };
      }
      const r = await core.checkServer(sv!);
      steps.push({ step: 'reaches_panel', ok: r.status === 'online', detail: r.error || `${r.ms} ms` });
      steps.push({ step: 'https', ok: ep.tls ? r.status === 'online' : false, detail: ep.tls ? (r.status === 'online' ? 'valid TLS' : r.error || 'failed') : 'endpoint is plain HTTP' });
      const ws = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
        const key = crypto.randomBytes(16).toString('base64');
        const mod: any = ep.tls ? https : http;
        const rq = mod.request({ host: ep.address, port: ep.port, path: `${ctx.config.basePath}${WS_CHECK_PATH}`, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, ...(ep.hostHeader ? { Host: ep.hostHeader } : {}) }, timeout: 8000, servername: ep.sni || undefined });
        rq.on('upgrade', (_res: any, sock: net.Socket) => {
          let data = Buffer.alloc(0);
          sock.on('data', (d: Buffer) => (data = Buffer.concat([data, d])));
          sock.on('close', () => resolve({ ok: data.includes(Buffer.from('arshia-ws-ok')), detail: 'WebSocket upgrade passed through the host' }));
          setTimeout(() => sock.destroy(), 3000);
        });
        rq.on('response', (res: any) => resolve({ ok: false, detail: `HTTP ${res.statusCode} instead of 101 (host blocks WebSocket?)` }));
        rq.on('timeout', () => rq.destroy(new Error('timeout')));
        rq.on('error', (e: Error) => resolve({ ok: false, detail: e.message }));
        rq.end();
      });
      steps.push({ step: 'websocket', ok: ws.ok, detail: ws.detail });
      return { steps, note: 'A passing check does not prove that every ISP can reach this address.' };
    });

    // ------------------------------------------------------------ analytics
    s.get('/api/admin/analytics', { preHandler: perm('analytics.read') }, async (req) => {
      const days = Math.min(Math.max(Number((req.query as any).days) || 30, 1), 365);
      const since = Date.now() - days * 86_400_000;
      const rows = db.prepare('SELECT bucket, user_id, protocol, up, down FROM traffic_logs WHERE bucket >= ?').all(since) as any[];
      const daily = new Map<string, { day: string; up: number; down: number }>();
      const proto = new Map<string, number>();
      const perUser = new Map<number, { up: number; down: number }>();
      const monthly = new Map<string, { month: string; up: number; down: number }>();
      for (const r of rows) {
        const d = dayKey(r.bucket);
        const e = daily.get(d) ?? { day: d, up: 0, down: 0 };
        e.up += r.up;
        e.down += r.down;
        daily.set(d, e);
        proto.set(r.protocol, (proto.get(r.protocol) ?? 0) + r.up + r.down);
        const pu = perUser.get(r.user_id) ?? { up: 0, down: 0 };
        pu.up += r.up;
        pu.down += r.down;
        perUser.set(r.user_id, pu);
      }
      for (const r of db.prepare('SELECT bucket, up, down FROM traffic_logs WHERE bucket >= ?').all(Date.now() - 365 * 86_400_000) as any[]) {
        const m = dayKey(r.bucket).slice(0, 7);
        const e = monthly.get(m) ?? { month: m, up: 0, down: 0 };
        e.up += r.up;
        e.down += r.down;
        monthly.set(m, e);
      }
      const all = users.all();
      const deletedRows = db.prepare('SELECT user_id, username, used_bytes, lifetime_used FROM usage_archive ORDER BY id').all() as Array<{ user_id: number; username: string; used_bytes: number; lifetime_used: number }>;
      const total = [...daily.values()].reduce((a, b) => ({ up: a.up + b.up, down: a.down + b.down }), { up: 0, down: 0 });
      return {
        days,
        total,
        daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
        monthly: [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month)),
        byProtocol: [...proto].map(([protocol, bytes]) => ({ protocol, bytes })).sort((a, b) => b.bytes - a.bytes),
        users: [
          ...all.map((u) => ({ id: u.id, username: u.username, deleted: false, period: perUser.get(u.id) ?? { up: 0, down: 0 }, used: u.used, quotaBytes: u.quotaBytes, remaining: u.quotaBytes ? Math.max(0, u.quotaBytes - u.used) : null, lifetime: u.lifetimeUsed })),
          // deleted users: their traffic stays in traffic_logs and in the archive, so the report keeps it too
          ...deletedRows.map((a) => ({ id: a.user_id, username: a.username, deleted: true, period: perUser.get(a.user_id) ?? { up: 0, down: 0 }, used: a.used_bytes, quotaBytes: 0, remaining: null, lifetime: a.lifetime_used }))
        ].sort((a, b) => b.period.up + b.period.down - (a.period.up + a.period.down)),
        live: ctx.core.gateway?.rate() ?? { up: 0, down: 0 },
        measurement: 'Xray per-user counters (StatsService) + MTProto socket byte counts, collected every 30 s. Traffic through custom servers is counted the same way because every config terminates at this panel.'
      };
    });

    // ------------------------------------------------------------ logs & notifications
    s.get('/api/admin/activity', { preHandler: perm('logs.read') }, async (req) => {
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50), action: z.string().max(60).optional(), actor: z.string().max(80).optional() }), req.query);
      return activity.list(q);
    });
    s.get('/api/admin/events', { preHandler: perm('logs.read') }, async (req) => {
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50), level: z.enum(['info', 'warn', 'error', 'debug']).optional() }), req.query);
      const w = q.level ? 'WHERE level = ?' : '';
      const args = q.level ? [q.level] : [];
      return {
        items: db.prepare(`SELECT * FROM events ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, q.pageSize, (q.page - 1) * q.pageSize),
        total: (db.prepare(`SELECT COUNT(*) c FROM events ${w}`).get(...args) as { c: number }).c
      };
    });
    s.get('/api/admin/notifications', { preHandler: perm('dashboard.read') }, async (req) => {
      const q = parseBody(z.object({ level: z.enum(['info', 'warn', 'error']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
      return ctx.notifications.list(q);
    });
    s.post('/api/admin/notifications/read', { preHandler: perm('dashboard.read') }, async () => {
      ctx.notifications.markAllRead();
      return { ok: true };
    });
    s.post('/api/admin/notifications/:id/read', { preHandler: perm('dashboard.read') }, async (req) => {
      const { id } = parseBody(z.object({ id: z.coerce.number().int().min(1) }), req.params);
      return { ok: ctx.notifications.markRead(id) };
    });
    s.post('/api/admin/notifications/:id/retry', { preHandler: perm('dashboard.read') }, async (req) => {
      const { id } = parseBody(z.object({ id: z.coerce.number().int().min(1) }), req.params);
      return { ok: ctx.notifications.retry(id) };
    });

    // ------------------------------------------------------------ telegram bot
    s.get('/api/admin/telegram', { preHandler: perm('bot.manage') }, async () => ctx.bot.config());
    s.put('/api/admin/telegram', { preHandler: perm('bot.manage') }, async (req) => {
      const b = parseBody(z.object({
        token: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/, 'invalid bot token format').nullable().optional(),
        enabled: z.boolean().optional(),
        adminChatIds: z.array(z.number().int()).max(20).optional(),
        alerts: z.object({ expiry: z.boolean(), quota: z.boolean(), health: z.boolean(), errors: z.boolean(), dailyReport: z.boolean() }).partial().optional()
      }), req.body);
      try {
        const c = await ctx.bot.save(b);
        activity.log('admin', actor(req), 'bot.update', null, { enabled: b.enabled, tokenChanged: b.token !== undefined, chats: b.adminChatIds?.length }, req.ip);
        return c;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/telegram/test', { preHandler: perm('bot.manage') }, async (req) => {
      const c = ctx.bot.config();
      if (!c.hasToken || !c.adminChatIds.length) throw new HttpError(400, 'set a token and at least one admin chat id first');
      const results: Array<{ chatId: number; ok: boolean; error?: string }> = [];
      for (const id of c.adminChatIds) {
        try {
          await ctx.bot.send(id, `✅ Arshia-Panel test message (${new Date().toISOString()})`);
          results.push({ chatId: id, ok: true });
        } catch (e) {
          results.push({ chatId: id, ok: false, error: (e as Error).message });
        }
      }
      activity.log('admin', actor(req), 'bot.test', null, results.map((r) => r.ok), req.ip);
      return { results };
    });

    // ------------------------------------------------------------ settings
    const schemas = { general: generalSettingsSchema, network: networkSettingsSchema, mtproto: mtprotoSettingsSchema } as const;
    s.get('/api/admin/settings', { preHandler: perm('dashboard.read') }, async () => ctx.settings.get());
    s.put('/api/admin/settings/:section', { preHandler: perm('settings.write') }, async (req) => {
      const section = (req.params as any).section as keyof typeof schemas;
      // own properties only: "__proto__" / "constructor" must not resolve to inherited object members
      if (!Object.hasOwn(schemas, section)) throw new HttpError(404, 'unknown section');
      const b = parseBody(patchOf(schemas[section] as any), req.body) as Record<string, unknown>;
      const prev = ctx.settings.get()[section] as Record<string, unknown>;
      let next;
      try {
        next = ctx.settings.update(section, b as any);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      if (section === 'network') {
        if (b.egressLink !== undefined && b.egressLink !== prev.egressLink) await core.xray.apply(true);
      core.invalidatePreview();
      }
      if (section === 'mtproto') await core.mtproto.sync(users.adapterUsers());
      activity.log('admin', actor(req), `settings.${section}`, null, Object.keys(b), req.ip);
      return next;
    });

    // ------------------------------------------------------------ admins (RBAC)
    s.get('/api/admin/admins', { preHandler: perm('admins.manage') }, async () => ({ items: ctx.auth.listAdmins(), roles: ROLES }));
    s.post('/api/admin/admins', { preHandler: perm('admins.manage') }, async (req) => {
      const b = parseBody(
        z.object({
          username: z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9._@-]+$/),
          password: z.string().min(1).max(256),
          role: z.enum(ROLES),
          // -1 = unlimited; an explicit number is required for operators (the owner decides, PART 4)
          configLimit: z.number().int().min(-1).max(1_000_000).optional(),
          // the byte credit of a new operator, so it can allocate user quotas at once (only operators have credit)
          quotaGb: z.number().min(0).max(1_000_000).optional()
        }),
        req.body
      );
      if (ctx.auth.listAdmins().some((a) => a.username.toLowerCase() === b.username.toLowerCase())) throw new HttpError(409, 'admin already exists');
      // an operator is always created with an explicit cap (-1 = unlimited, chosen by the owner); other roles default to -1
      const needsLimit = b.role === 'operator';
      if (needsLimit && b.configLimit === undefined) throw new HttpError(400, 'configLimit is required for an operator (-1 = unlimited)');
      if (b.quotaGb !== undefined && b.role !== 'operator') throw new HttpError(400, 'only an operator has a volume credit');
      const limit = b.configLimit ?? -1;
      const { passwordProblems } = await import('../security/password.js');
      const prob = passwordProblems(b.password);
      if (prob) throw new HttpError(400, prob);
      const a = await ctx.auth.createAdmin(b.username, b.password, b.role, limit as number);
      // an operator created here needs credit before it can reserve a user quota; without this the first create
      // fails with "operator credit is not enough" and looks like the quota was not saved
      if (b.role === 'operator' && b.quotaGb !== undefined) {
        ctx.operators.setCredit(a.id, Math.round(b.quotaGb * GiB), { id: req.session!.admin.id, username: actor(req) });
      }
      activity.log('admin', actor(req), 'admins.create', a.username, { role: b.role, configLimit: limit, quotaGb: b.quotaGb }, req.ip);
      return { ...a, credit: ctx.operators.credit(a.id) };
    });
    s.put('/api/admin/admins/:id', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      const a = ctx.auth.getAdmin(id);
      if (!a) throw new HttpError(404, 'not found');
      const b = parseBody(z.object({ role: z.enum(ROLES).optional(), disabled: z.boolean().optional(), password: z.string().min(1).max(256).optional(), configLimit: z.number().int().min(-1).max(1_000_000).optional() }), req.body);
      if (a.role === 'owner' && ((b.role && b.role !== 'owner') || b.disabled) && ctx.auth.ownerCount() <= 1) throw new HttpError(400, 'cannot demote or disable the last owner');
      // only the owner reaches this route (admins.manage); an operator can never raise its own cap
      if (b.configLimit !== undefined && (b.role ?? a.role) === 'owner') throw new HttpError(400, 'an owner is never limited');
      if (b.configLimit !== undefined && b.configLimit >= 0 && b.configLimit < a.configUsed) throw new HttpError(400, `limit below current usage (${a.configUsed})`);
      ctx.auth.updateAdmin(id, b);
      if (b.password) {
        const err = await ctx.auth.setPassword(id, b.password);
        if (err) throw new HttpError(400, err);
      }
      activity.log('admin', actor(req), 'admins.update', a.username, { role: b.role, disabled: b.disabled, passwordReset: !!b.password, configLimit: b.configLimit }, req.ip);
      return ctx.auth.getAdmin(id);
    });
    s.delete('/api/admin/admins/:id', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      const a = ctx.auth.getAdmin(id);
      if (!a) throw new HttpError(404, 'not found');
      if (id === req.session!.admin.id) throw new HttpError(400, 'you cannot delete yourself');
      if (a.role === 'owner' && ctx.auth.ownerCount() <= 1) throw new HttpError(400, 'cannot delete the last owner');
      // users of a deleted operator go back to the owner instead of pointing at a row that no longer exists
      let moved = 0;
      db.transaction(() => {
        if (a.role === 'operator') moved = db.prepare('UPDATE users SET created_by = NULL WHERE created_by = ?').run(id).changes;
        ctx.auth.deleteAdmin(id);
      })();
      db.flush();
      activity.log('admin', actor(req), 'admins.delete', a.username, { usersMovedToOwner: moved }, req.ip);
      return { ok: true };
    });
    s.get('/api/admin/login-history', { preHandler: perm('admins.manage') }, async () => ({ items: ctx.auth.loginHistory(200) }));

    // ------------------------------------------------------------ backup / restore / maintenance
    s.get('/api/admin/backup/users', { preHandler: perm('backup.manage') }, async (req, reply) => {
      activity.log('admin', actor(req), 'backup.users_export', null, null, req.ip);
      reply.header('content-disposition', `attachment; filename="arshia-panel-users-${new Date().toISOString().slice(0, 10)}.json"`);
      return exportUsers(users);
    });
    s.post('/api/admin/backup/users/preview', { preHandler: perm('backup.manage'), bodyLimit: 50 * 1024 * 1024 }, async (req) => {
      try {
        return previewUsersImport(users, req.body).preview;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/backup/users/import', { preHandler: perm('backup.manage'), bodyLimit: 50 * 1024 * 1024 }, async (req) => {
      const b = req.body as any;
      const mode = b?.mode === 'overwrite' ? 'overwrite' : 'merge';
      if (b?.confirm !== true) throw new HttpError(400, 'confirm: true is required');
      try {
        const r = applyUsersImport(db, users, b.backup, mode);
        activity.log('admin', actor(req), 'backup.users_import', null, { mode, ...r }, req.ip);
        return r;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.get('/api/admin/backup/schedule', { preHandler: perm('backup.manage') }, async () => ctx.backupSchedule.status());
    s.put('/api/admin/backup/schedule', { preHandler: perm('backup.manage') }, async (req) => {
      const b = parseBody(z.object({ enabled: z.boolean().optional(), everyHours: z.number().int().min(1).max(720).optional(), keep: z.number().int().min(1).max(100).optional() }), req.body);
      const r = ctx.backupSchedule.save(b);
      activity.log('admin', actor(req), 'backup.schedule', null, r, req.ip);
      return r;
    });
    s.get('/api/admin/backup/snapshots', { preHandler: perm('backup.manage') }, async () => ({ items: ctx.snapshots.list() }));
    s.post('/api/admin/backup/snapshots', { preHandler: perm('backup.manage') }, async (req) => {
      const { note } = parseBody(z.object({ note: z.string().max(200).optional() }), req.body);
      const r = ctx.snapshots.create(note ?? null);
      activity.log('admin', actor(req), 'backup.snapshot', r.file, null, req.ip);
      return r;
    });
    s.get('/api/admin/backup/snapshots/:id/verify', { preHandler: perm('backup.manage') }, async (req) => {
      const id = idParam(req);
      return ctx.snapshots.verify(id);
    });
    s.get('/api/admin/backup/snapshots/:id/download', { preHandler: perm('backup.manage') }, async (req, reply) => {
      const p = ctx.snapshots.pathOf(idParam(req));
      if (!p) throw new HttpError(404, 'not found');
      activity.log('admin', actor(req), 'backup.snapshot_download', p.split('/').pop(), null, req.ip);
      reply.header('content-disposition', `attachment; filename="${p.split('/').pop()}"`).type('application/octet-stream');
      return reply.send(fs.createReadStream(p));
    });
    s.delete('/api/admin/backup/snapshots/:id', { preHandler: perm('backup.manage') }, async (req) => {
      ctx.snapshots.delete(idParam(req));
      activity.log('admin', actor(req), 'backup.snapshot_delete', String((req.params as any).id), null, req.ip);
      return { ok: true };
    });
    s.post('/api/admin/backup/snapshots/:id/restore', { preHandler: perm('backup.manage') }, async (req) => {
      if (me(req).role !== 'owner') throw new HttpError(403, 'owner only');
      const { confirm } = parseBody(z.object({ confirm: z.literal(true) }), req.body);
      try { ctx.snapshots.create('pre-restore', 'snapshot'); } catch { /* best-effort */ }
      void confirm;
      try {
        ctx.snapshots.scheduleRestore(idParam(req));
      } catch (e) {
        throw new HttpError(404, (e as Error).message);
      }
      activity.log('admin', actor(req), 'backup.restore_scheduled', String((req.params as any).id), null, req.ip);
      const canRestart = ctx.updates.status().runtime?.supervised;
      if (canRestart) setTimeout(() => ctx.updates.requestRestart(), 500);
      return { ok: true, restart: canRestart ? 'restarting automatically' : 'restart the app from your host panel to apply the restore' };
    });
    s.post('/api/admin/maintenance/:op', { preHandler: perm('system.manage') }, async (req) => {
      const op = (req.params as any).op;
      let result: unknown;
      if (op === 'integrity') result = db.prepare('PRAGMA integrity_check').all();
      else if (op === 'vacuum') {
        db.exec('VACUUM');
        db.flush();
        result = 'ok';
      } else if (op === 'prune') {
        result = { events: ctx.logs.prune(ctx.settings.general.eventRetentionDays), activity: activity.prune(365), notifications: ctx.notifications.prune(90), traffic: db.prepare('DELETE FROM traffic_logs WHERE bucket < ?').run(Date.now() - ctx.settings.general.trafficRetentionDays * 86_400_000).changes };
      } else throw new HttpError(404, 'unknown operation');
      activity.log('admin', actor(req), `maintenance.${op}`, null, null, req.ip);
      return { ok: true, result };
    });

    // ------------------------------------------------------------ benchmark + Smart Connection
    s.get('/api/admin/benchmark', { preHandler: perm('dashboard.read') }, async () => {
      const smart = core.smartRecommendation();
      return {
        status: core.bench,
        target: ctx.settings.get().network.benchTarget || process.env.ARSHIA_BENCH_TARGET || 'https://speed.cloudflare.com',
        smartOrder: ctx.settings.get().network.smartOrder,
        latest: core.benchmarkLatest(),
        best: smart.best,
        fallback: smart.fallback,
        note: 'Measured from the panel host through its own inbounds to the test target. It shows how each config performs on this server, not on any user\'s network.'
      };
    });
    s.get('/api/admin/benchmark/history', { preHandler: perm('dashboard.read') }, async (req) => {
      const q = req.query as { limit?: string };
      const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 2000);
      return { items: db.prepare('SELECT * FROM benchmarks ORDER BY id DESC LIMIT ?').all(limit) };
    });
    s.post('/api/admin/benchmark/run', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ serverId: z.number().int().min(0).default(0), samples: z.number().int().min(1).max(60).optional(), downMB: z.number().int().min(0).max(50).optional(), upMB: z.number().int().min(0).max(25).optional(), tags: z.array(z.string().max(80)).max(50).optional() }), req.body ?? {});
      const r = core.startBenchmark(b, actor(req));
      if (!r.started) throw new HttpError(409, r.error || 'cannot start');
      return { ok: true, status: core.bench };
    });

    // ------------------------------------------------------------ monitoring (live values + last real checks only)
    s.get('/api/admin/monitor', { preHandler: perm('dashboard.read') }, async () => {
      const mem = process.memoryUsage();
      const now = Date.now();
      const last = db.prepare('SELECT ts, cpu_pct FROM system_health ORDER BY ts DESC LIMIT 1').get() as { ts: number; cpu_pct: number } | undefined;
      const per: Record<string, { in: number; out: number; active: number; total: number }> = {};
      for (const [k, v] of core.gateway?.perProtocol ?? []) per[k] = { ...v };
      const tests = core.testResults('xray');
      const inbounds = core.listInbounds().map((ib) => ({ tag: ib.tag, protocol: ib.protocol, transport: ib.transport, enabled: ib.enabled, lastTest: tests[ib.tag] ?? null }));
      const bench = core.benchmarkLatest();
      return {
        at: now,
        cpu: (() => { const c = core.sys.cpu(); return { pct: last?.cpu_pct ?? null, at: last?.ts ?? null, load: os.loadavg(), cores: c.effective, hostCores: c.hostCores, scope: c.scope, quota: c.quota }; })(),
        memory: (() => { const m = core.sys.memory(); return { rss: mem.rss, heapUsed: mem.heapUsed, total: m.total, used: m.used, free: m.free, scope: m.scope, limit: m.limit, hostTotal: m.hostTotal }; })(),
        disk: core.sys.disk(ctx.config.dataDir),
        network: { rate: core.gateway?.rate() ?? null, bytesIn: core.gateway?.bytesIn ?? 0, bytesOut: core.gateway?.bytesOut ?? 0, activeTunnels: core.gateway?.activeTunnels() ?? 0, mtprotoActive: core.mtproto.activeCount(), perProtocol: per },
        services: {
          xray: { state: core.xray.state, error: core.xray.lastError, restarts: core.xray.restarts, startedAt: core.xray.startedAt },
          mtproto: { ...core.mtproto.health(), dcReachable: core.mtproto.dcReachable, stats: core.mtproto.stats() },
          bot: { enabled: ctx.bot.config().enabled, lastError: ctx.bot.config().lastError }
        },
        errors: {
          lastHour: (db.prepare("SELECT COUNT(*) AS n FROM events WHERE ts > ? AND level = 'error'").get(now - 3600_000) as { n: number }).n,
          warnLastHour: (db.prepare("SELECT COUNT(*) AS n FROM events WHERE ts > ? AND level = 'warn'").get(now - 3600_000) as { n: number }).n,
          recent: db.prepare("SELECT ts, level, category, message FROM events WHERE level IN ('error', 'warn') ORDER BY id DESC LIMIT 10").all()
        },
        protocols: core.protocolStatus(),
        inbounds,
        benchmark: { running: core.bench.running, lastRunAt: core.bench.lastRunAt, results: bench.length, best: bench.find((r) => r.ok) ?? null }
      };
    });

    // ------------------------------------------------------------ system health
    // ------------------------------------------------ real container resources + socket table
    s.get('/api/admin/system/resources', { preHandler: perm('dashboard.read') }, async () => {
      // first request on a fresh process: give the size scan 300 ms, then answer with what we have
      // (the scan keeps running in the background; the UI shows "measuring…" until it lands)
      await Promise.race([ctx.sysinfo.refreshBreakdown(ctx.config.dataDir).catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
      const mem = process.memoryUsage();
      return {
        ...ctx.sysinfo.resources(ctx.config.dataDir),
        panel: { rss: mem.rss, heapUsed: mem.heapUsed, external: mem.external, uptimeSec: Math.round(process.uptime()) }
      };
    });
    let portsCache: { at: number; value: unknown } | null = null;
    s.get('/api/admin/ports', { preHandler: perm('dashboard.read') }, async () => {
      if (portsCache && Date.now() - portsCache.at < 5000) return portsCache.value;
      const direct = ctx.core.directName() || (() => {
        try {
          return new URL(ctx.publicUrl.value?.origin ?? '').hostname || null;
        } catch {
          return null;
        }
      })();
      const value = await ctx.ports.report(direct || null);
      portsCache = { at: Date.now(), value };
      return value;
    });

    s.get('/api/admin/system', { preHandler: perm('dashboard.read') }, async (req) => {
      // chart window: 1 h .. 7 d. Up to 24 h every one-minute sample is returned; longer windows are averaged into
      // at most 480 buckets so the answer stays small and the chart stays readable.
      const rawHours = Number((req.query as { hours?: string }).hours);
      const hours = Number.isFinite(rawHours) && rawHours >= 1 ? Math.min(168, Math.round(rawHours)) : 24;
      const since = Date.now() - hours * 3_600_000;
      const bucket = hours <= 24 ? 0 : Math.ceil((hours * 3_600_000) / 480);
      const health = bucket
        ? db
            .prepare(
              `SELECT CAST(ts / ? AS INTEGER) * ? AS ts, AVG(cpu_pct) AS cpu_pct, MAX(rss_bytes) AS rss_bytes,
                      AVG(mem_total) AS mem_total, AVG(mem_free) AS mem_free, AVG(load1) AS load1,
                      MAX(xray_up) AS xray_up, MAX(mtproto_up) AS mtproto_up, MAX(conns) AS conns
                 FROM system_health WHERE ts > ? GROUP BY CAST(ts / ? AS INTEGER) ORDER BY ts`
            )
            .all(bucket, bucket, since, bucket)
        : db.prepare('SELECT * FROM system_health WHERE ts > ? ORDER BY ts').all(since);
      const mem = core.sys.memory();
      const disk = core.sys.disk(ctx.config.dataDir);
      const backup = ctx.backupSchedule.status();
      const errorsLastHour = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE ts > ? AND level = 'error'").get(Date.now() - 3_600_000) as { n: number }).n;
      const verdict = buildHealth({
        memory: { used: mem.used, total: mem.total },
        disk: disk ? { used: disk.used, total: disk.total } : null,
        xray: { enabled: core.protocolEnabled('xray'), state: core.xray.state },
        mtproto: { enabled: ctx.settings.mtproto.enabled, running: core.mtproto.health().running },
        errorsLastHour,
        backup: { enabled: backup.enabled, lastRunAt: backup.lastRunAt, everyHours: backup.everyHours, lastError: backup.lastError },
        now: Date.now()
      });
      return {
        version: ctx.config.version,
        node: process.version,
        dbDriver: ctx.db.driver,
        schemaVersion: schemaVersion(),
        dataDir: ctx.config.dataDir,
        keySource: ctx.keySource,
        startedAt: ctx.startedAt,
        publicPort: core.publicPort,
        panelUrl: ctx.publicUrl.value?.panelUrl ?? null,
        capabilities: core.capabilities,
        services: {
          xray: { state: core.xray.state, version: core.xray.binary?.version ?? null, error: core.xray.lastError, restarts: core.xray.restarts },
          mtproto: { ...core.mtproto.health(), dcReachable: core.mtproto.dcReachable, stats: core.mtproto.stats() },
          publicAddress: { url: ctx.publicUrl.value?.panelUrl ?? null, source: ctx.publicUrl.value?.source ?? null, port: core.publicPort, learned: ctx.publicUrl.savedOrigin || null, httpsName: core.httpsName()?.name ?? null },
          gateway: { activeTunnels: core.gateway?.activeTunnels() ?? 0, bytesIn: core.gateway?.bytesIn ?? 0, bytesOut: core.gateway?.bytesOut ?? 0, rate: core.gateway?.rate() ?? null }
        },
        memory: process.memoryUsage(),
        os: (() => { const m = core.sys.memory(); const c = core.sys.cpu(); return { total: m.total, free: m.free, used: m.used, memScope: m.scope, hostTotal: m.hostTotal, load: os.loadavg(), uptime: os.uptime(), cpus: c.effective, hostCpus: c.hostCores, cpuScope: c.scope, platform: `${process.platform}/${process.arch}` }; })(),
        specs: core.serverSpecs(),
        healthStatus: verdict.status,
        checks: verdict.checks,
        backup,
        healthWindow: { hours, bucketMs: bucket || 60_000 },
        health
      };
    });
    s.post('/api/admin/system/capabilities', { preHandler: perm('system.manage') }, async () => {
      const { detectCapabilities } = await import('../services/capabilities.js');
      core.capabilities = await detectCapabilities(ctx.config.dataDir);
      await core.mtproto.detectCapability();
      return core.capabilities;
    });
    // ------------------------------------------------------------ multi-node
    const nodeInputShape = z.object({
      name: z.string().trim().min(2).max(80),
      url: z.string().trim().min(8).max(500),
      username: z.string().trim().min(1).max(64),
      password: z.string().min(1).max(256).optional(),
      kind: z.string().max(32).optional(),
      note: z.string().max(500).optional(),
      enabled: z.boolean().optional(),
      locations: z.array(z.object({ code: z.string().regex(/^[A-Za-z]{2}$/), name: z.string().max(64).optional(), enabled: z.boolean().optional() })).max(20).optional()
    });
    const nodeIdParam = (req: any): number => {
      const id = Number((req.params as any).id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'شناسهٔ نود نامعتبر / invalid node id');
      return id;
    };
    const nodeErr = (e: unknown): never => { throw new HttpError(400, (e as Error).message); };

    s.get('/api/admin/nodes', { preHandler: perm('servers.manage') }, async () => ({
      items: ctx.nodes.listPublic(),
      // Shown in the UI so an operator knows whether private targets are allowed in this build.
      allowPrivate: /^(1|true|yes)$/i.test(process.env.ARSHIA_NODES_ALLOW_PRIVATE ?? '')
    }));

    /**
     * Self-description, consumed by a parent panel when it links this one as a node. Its whole purpose is that the
     * parent never has to guess: the instance name, the version and — crucially — the country of *this* panel's own
     * public address come from here, so a node's location is the destination's real location and not a label the
     * parent typed. No secret, no user data.
     */
    s.get('/api/admin/node-info', { preHandler: perm('servers.manage') }, async () => {
      const c = core.panelCountry();
      const publicUrl = core.panelUrl();
      const hosts = new Set<string>();
      const add = (v: string | null | undefined) => {
        if (!v) return;
        try {
          const h = new URL(/^[a-z]+:\/\//i.test(v) ? v : `https://${v}`).hostname.replace(/^\[|\]$/g, '');
          if (h) hosts.add(h);
        } catch { /* not a host */ }
      };
      add(publicUrl);
      for (const s of core.listServers()) add(core.endpointFor(s)?.address);
      return {
        instanceName: ctx.settings.general.instanceName,
        version: ctx.config.version,
        publicUrl,
        country: { code: c.code, name: c.name, ip: c.ip, state: c.state },
        hosts: [...hosts],
        users: core.users.all().length
      };
    });

    // Draft test: proves the credentials and the URL *before* anything is stored. With `nodeId` (editing an
    // existing node) empty fields fall back to the stored node, so the password may be omitted — the form
    // never receives it back and cannot resend it.
    s.post('/api/admin/nodes/test', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(
        z
          .object({
            url: z.string().trim().min(8).max(500).optional(),
            username: z.string().trim().min(1).max(64).optional(),
            password: z.string().min(1).max(256).optional(),
            nodeId: z.number().int().positive().optional()
          })
          .refine((v) => v.nodeId !== undefined || (!!v.url && !!v.username && !!v.password), {
            message: 'آدرس، نام کاربری و رمز برای تست لازم است / url, username and password are required to test'
          }),
        req.body
      );
      try {
        return await ctx.nodes.testDraft(b);
      } catch (e) {
        nodeErr(e);
      }
    });

    s.post('/api/admin/nodes', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(nodeInputShape, req.body);
      if (!b.password) throw new HttpError(400, 'برای نود جدید رمز لازم است / a password is required for a new node');
      try {
        const n = await ctx.nodes.create(b as any, actor(req), req.ip);
        activity.log('admin', actor(req), 'nodes.create', n.name, { url: n.url, locations: n.locations.map((l) => l.code) }, req.ip);
        db.flush();
        return n;
      } catch (e) {
        nodeErr(e);
      }
    });

    s.put('/api/admin/nodes/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = nodeIdParam(req);
      const b = parseBody(nodeInputShape.partial(), req.body);
      try {
        const n = await ctx.nodes.update(id, b as any, actor(req), req.ip);
        activity.log('admin', actor(req), 'nodes.update', n.name, { url: n.url }, req.ip);
        db.flush();
        return n;
      } catch (e) {
        nodeErr(e);
      }
    });

    s.delete('/api/admin/nodes/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = nodeIdParam(req);
      try {
        ctx.nodes.remove(id, actor(req), req.ip);
        activity.log('admin', actor(req), 'nodes.delete', String(id), null, req.ip);
        db.flush();
        return { ok: true };
      } catch (e) {
        nodeErr(e);
      }
    });

    // Real connectivity test against the stored node (login + /api/auth/status over the wire).
    s.post('/api/admin/nodes/:id/test', { preHandler: perm('servers.manage') }, async (req) => {
      const id = nodeIdParam(req);
      const n = await ctx.nodes.test(id, actor(req), req.ip);
      db.flush();
      return n;
    });

    s.post('/api/admin/nodes/:id/locations', { preHandler: perm('servers.manage') }, async (req) => {
      const id = nodeIdParam(req);
      const b = parseBody(z.object({ code: z.string().regex(/^[A-Za-z]{2}$/), name: z.string().max(64).optional(), enabled: z.boolean().optional() }), req.body);
      try {
        ctx.nodes.addLocation(id, b.code, b.name, b.enabled);
        db.flush();
        return { ok: true, node: ctx.nodes.publicView(ctx.nodes.get(id)!) };
      } catch (e) {
        nodeErr(e);
      }
    });

    s.delete('/api/admin/nodes/locations/:lid', { preHandler: perm('servers.manage') }, async (req) => {
      const lid = Number((req.params as any).lid);
      if (!Number.isInteger(lid) || lid <= 0) throw new HttpError(400, 'شناسهٔ لوکیشن نامعتبر / invalid location id');
      ctx.nodes.removeLocation(lid);
      db.flush();
      return { ok: true };
    });

    // The remote's own users (read-only): this is where accounts that only exist on a node are visible.
    // servers.manage, not users.read: the operator gate keeps operators out of /api/admin/nodes anyway, and a
    // node's user list spans every operator's accounts.
    s.get('/api/admin/nodes/:id/users', { preHandler: perm('servers.manage') }, async (req) => {
      const id = nodeIdParam(req);
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50), search: z.string().max(64).optional() }), req.query);
      try {
        return await ctx.nodes.remoteUsers(id, q);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });

    // ------------------------------------------------------------ per-user node assignments
    s.get('/api/admin/users/:id/nodes', { preHandler: perm('users.read') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      return {
        items: ctx.nodes.assignments(u.id).map((a) => ({
          id: a.id,
          nodeId: a.node_id,
          nodeName: a.node?.name ?? null,
          nodeUrl: a.node?.url ?? null,
          nodeStatus: a.node?.status ?? null,
          nodeEnabled: a.node ? !!a.node.enabled : false,
          location: a.location ? { id: a.location.id, code: a.location.code, name: a.location.name } : null,
          status: a.status,
          lastError: a.last_error,
          lastSyncedAt: a.last_synced_at,
          remoteUserId: a.remote_user_id
        }))
      };
    });

    // Replace the assignment set. Assigning a node never touches the local user, its traffic or its quota.
    s.put('/api/admin/users/:id/nodes', { preHandler: perm('users.write') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const b = parseBody(z.object({ items: z.array(z.object({ nodeId: z.number().int().positive(), locationId: z.number().int().positive().nullable().optional() })).max(50), sync: z.boolean().optional() }), req.body);
      // A node-only user without a node would be an account with no config: refuse to save that state.
      if (!b.items.length && u.configSource === 'nodes') {
        throw new HttpError(400, 'این کاربر فقط از نود کانفیگ می‌گیرد؛ نمی‌توان آخرین نود را حذف کرد / this user is node-only: the last node cannot be removed');
      }
      try {
        ctx.nodes.setAssignments(u.id, b.items, actor(req), req.ip);
        db.flush();
      } catch (e) {
        nodeErr(e);
      }
      const results = b.sync === false ? [] : await ctx.nodes.syncUser({ id: u.id, username: u.username, allowedProtocols: u.allowedProtocols, quotaBytes: u.quotaBytes, expireAt: u.expireAt }, actor(req), req.ip);
      // Node-only: the stored count is what the nodes really return (this is the number the UI shows and the
      // creator is charged for). Anything else would report configs the user does not have.
      if (u.configSource === 'nodes' && results.length) {
        users.update(u.id, { configCount: results.reduce((n, r) => n + (r.ok ? (r.configs?.length ?? 0) : 0), 0) });
      }
      activity.log('admin', actor(req), 'users.nodes', u.username, { nodes: b.items.map((i) => i.nodeId) }, req.ip);
      db.flush();
      return { items: results };
    });

    s.post('/api/admin/users/:id/nodes/sync', { preHandler: perm('users.write') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const items = await ctx.nodes.syncUser({ id: u.id, username: u.username, allowedProtocols: u.allowedProtocols, quotaBytes: u.quotaBytes, expireAt: u.expireAt }, actor(req), req.ip);
      if (u.configSource === 'nodes') users.update(u.id, { configCount: items.reduce((n, r) => n + (r.ok ? (r.configs?.length ?? 0) : 0), 0) });
      db.flush();
      return { items };
    });

    s.delete('/api/admin/users/:id/nodes/:nodeId', { preHandler: perm('users.write') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const nid = Number((req.params as any).nodeId);
      if (!Number.isInteger(nid) || nid <= 0) throw new HttpError(400, 'شناسهٔ نود نامعتبر / invalid node id');
      if (u.configSource === 'nodes' && ctx.nodes.assignments(u.id).length <= 1) {
        throw new HttpError(400, 'این کاربر فقط از نود کانفیگ می‌گیرد؛ نمی‌توان آخرین نود را حذف کرد / this user is node-only: the last node cannot be removed');
      }
      await ctx.nodes.unassign(u.id, nid, actor(req), req.ip);
      db.flush();
      return { ok: true };
    });

    // The real configs of every assigned node, straight from that node's own API.
    s.get('/api/admin/users/:id/node-configs', { preHandler: perm('users.read') }, async (req) => {
      const u = ownedUser(req, idParam(req));
      const groups = await ctx.nodes.configsFor(u.id);
      return {
        items: groups,
        summary: groups.map((g) => ({ nodeId: g.nodeId, nodeName: g.nodeName, location: g.country, count: g.configs.length }))
      };
    });


  });

  void httpGet;
}
