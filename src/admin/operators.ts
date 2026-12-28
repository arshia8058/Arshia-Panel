import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { HttpError, idParam, parseBody, perm, requireSession } from './common.js';
import { ALL_PROTOCOLS, GiB } from '../modules/users/service.js';
import { passwordProblems } from '../security/password.js';
import { ROLES } from '../security/rbac.js';

const actor = (req: FastifyRequest) => ({ id: req.session?.admin.id ?? null, username: req.session?.admin.username ?? 'system' });

const quotaGb = z.number().min(0).max(1_000_000);
const passwordField = z.string().min(8).max(256);

export function registerOperatorRoutes(app: FastifyInstance, ctx: AppContext) {
  const ops = ctx.operators;
  const users = ctx.core.users;

  /** The operator row this endpoint may change, or a 404 for any other account. */
  const operator = (id: number) => {
    const a = ctx.auth.getAdmin(id);
    if (!a || a.role !== 'operator') throw new HttpError(404, 'اپراتور یافت نشد / operator not found');
    return a;
  };

  app.register(async (s) => {
    s.addHook('preHandler', requireSession(ctx));

    // ------------------------------------------------------------ owner: operator accounts
    s.get('/api/admin/operators', { preHandler: perm('admins.manage') }, async () => ({ items: ops.listOperators() }));

    s.post('/api/admin/operators', { preHandler: perm('admins.manage') }, async (req) => {
      const b = parseBody(z.object({ username: z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9._@-]+$/), password: passwordField, quotaGb }).strict(), req.body);
      const prob = passwordProblems(b.password);
      if (prob) throw new HttpError(400, prob);
      if (ctx.auth.listAdmins().some((a) => a.username.toLowerCase() === b.username.toLowerCase())) throw new HttpError(409, 'نام کاربری تکراری است / username already exists');
      const bytes = Math.round(b.quotaGb * GiB);
      const a = await ctx.auth.createAdmin(b.username, b.password, 'operator', -1);
      ctx.db.prepare('UPDATE admins SET quota_bytes = ? WHERE id = ?').run(bytes, a.id);
      ops.record(a.id, actor(req).id, actor(req).username, 'operator.create', 0, bytes, b.username);
      ctx.db.flush();
      ctx.activity.log('admin', actor(req).username, 'operators.create', b.username, { quotaGb: b.quotaGb }, req.ip);
      return { item: { id: a.id, username: a.username, credit: ops.credit(a.id) } };
    });

    s.put('/api/admin/operators/:id', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      const b = parseBody(
        z.object({ quotaGb: quotaGb.optional(), addGb: z.number().min(-1_000_000).max(1_000_000).optional(), disabled: z.boolean().optional(), password: passwordField.optional() }).strict(),
        req.body
      );
      if (b.quotaGb !== undefined && b.addGb !== undefined) throw new HttpError(400, 'quotaGb و addGb را با هم نفرستید / send quotaGb or addGb, not both');
      if (b.quotaGb !== undefined) ops.setCredit(id, Math.round(b.quotaGb * GiB), actor(req));
      if (b.addGb !== undefined) ops.addCredit(id, Math.round(b.addGb * GiB), actor(req));
      if (b.password !== undefined) {
        const prob = await ctx.auth.setPassword(id, b.password);
        if (prob) throw new HttpError(400, prob);
      }
      if (b.disabled !== undefined) {
        ctx.auth.updateAdmin(id, { disabled: b.disabled });
        ops.record(id, actor(req).id, actor(req).username, b.disabled ? 'operator.disable' : 'operator.enable', 0, 0, '');
        ctx.db.flush();
        if (b.disabled) void ctx.operatorBots.stopBot(id).catch((e) => ctx.logs.event('warn', 'telegram', `operator bot stop failed: ${(e as Error).message}`));
        else {
          const cfg = ctx.operatorBots.config(id);
          if (cfg.enabled && cfg.hasToken) void ctx.operatorBots.startBot(id).catch((e) => ctx.logs.event('warn', 'telegram', `operator bot start failed: ${(e as Error).message}`));
        }
      }
      const a = operator(id);
      ctx.activity.log('admin', actor(req).username, 'operators.update', a.username, { quotaGb: b.quotaGb, addGb: b.addGb, disabled: b.disabled, passwordReset: !!b.password }, req.ip);
      return { item: { id: a.id, username: a.username, disabled: a.disabled, credit: ops.credit(id) } };
    });

    s.get('/api/admin/operators/:id/users', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      const q = parseBody(
        z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25), search: z.string().max(64).optional(), status: z.string().max(20).optional() }),
        req.query
      );
      const r = users.list({ ...q, createdBy: id });
      return { ...r, ...q, credit: ops.credit(id) };
    });

    s.get('/api/admin/operators/:id/ledger', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
      return { ...ops.ledger(id, q.page, q.pageSize), credit: ops.credit(id) };
    });

    // ------------------------------------------------------------ operator Telegram bots (owner view)
    s.get('/api/admin/operators/telegram', { preHandler: perm('admins.manage') }, async () => ({ items: ctx.operatorBots.ownerList() }));

    s.get('/api/admin/operators/:id/telegram', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      return ctx.operatorBots.config(id);
    });

    s.put('/api/admin/operators/:id/telegram', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      const b = parseBody(z.object({
        token: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/).nullable().optional(),
        enabled: z.boolean().optional(),
        adminChatIds: z.array(z.number().int()).max(20).optional(),
        alerts: z.object({ expiry: z.boolean(), quota: z.boolean(), health: z.boolean(), errors: z.boolean(), dailyReport: z.boolean() }).partial().optional()
      }), req.body);
      try {
        const c = await ctx.operatorBots.save(id, b);
        ctx.activity.log('admin', actor(req).username, 'operator.bot.update', operator(id).username, { enabled: b.enabled, tokenChanged: b.token !== undefined, chats: b.adminChatIds?.length }, req.ip);
        return c;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });

    s.post('/api/admin/operators/:id/telegram/test', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      try { return await ctx.operatorBots.test(id); }
      catch (e) { throw new HttpError(400, (e as Error).message); }
    });

    s.post('/api/admin/operators/:id/telegram/disconnect', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      operator(id);
      await ctx.operatorBots.disconnect(id);
      ctx.activity.log('admin', actor(req).username, 'operator.bot.disconnect', operator(id).username, null, req.ip);
      return { ok: true };
    });

    // ------------------------------------------------------------ operator self-service Telegram bot
    s.get('/api/admin/my/telegram', { preHandler: perm('users.read') }, async (req) => {
      const a = req.session!.admin;
      if (a.role !== 'operator') throw new HttpError(403, 'only operators');
      return ctx.operatorBots.config(a.id);
    });
    s.put('/api/admin/my/telegram', { preHandler: perm('users.read') }, async (req) => {
      const a = req.session!.admin;
      if (a.role !== 'operator') throw new HttpError(403, 'only operators');
      const b = parseBody(z.object({
        token: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/).nullable().optional(),
        enabled: z.boolean().optional(),
        adminChatIds: z.array(z.number().int()).max(20).optional(),
        alerts: z.object({ expiry: z.boolean(), quota: z.boolean(), health: z.boolean(), errors: z.boolean(), dailyReport: z.boolean() }).partial().optional()
      }), req.body);
      try {
        const c = await ctx.operatorBots.save(a.id, b);
        ctx.activity.log('admin', a.username, 'operator.bot.update', a.username, { enabled: b.enabled, tokenChanged: b.token !== undefined, chats: b.adminChatIds?.length }, req.ip);
        return c;
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/my/telegram/test', { preHandler: perm('users.read') }, async (req) => {
      const a = req.session!.admin;
      if (a.role !== 'operator') throw new HttpError(403, 'only operators');
      try { return await ctx.operatorBots.test(a.id); }
      catch (e) { throw new HttpError(400, (e as Error).message); }
    });
    s.post('/api/admin/my/telegram/disconnect', { preHandler: perm('users.read') }, async (req) => {
      const a = req.session!.admin;
      if (a.role !== 'operator') throw new HttpError(403, 'only operators');
      await ctx.operatorBots.disconnect(a.id);
      ctx.activity.log('admin', a.username, 'operator.bot.disconnect', a.username, null, req.ip);
      return { ok: true };
    });

    s.get('/api/admin/operator/defaults', { preHandler: perm('admins.manage') }, async () => ({ messages: ops.messages() }));

    s.put('/api/admin/operator/defaults', { preHandler: perm('admins.manage') }, async (req) => {
      const b = parseBody(z.object({ title: z.string().max(200), body: z.string().max(2000) }).partial(), req.body);
      ctx.activity.log('admin', actor(req).username, 'operators.defaults', null, b, req.ip);
      return { messages: ops.saveMessages(b) };
    });

    // ------------------------------------------------------------ owner: announcements
    s.get('/api/admin/announcements', { preHandler: perm('admins.manage') }, async () => ({ items: ctx.announcements.list(), roles: ROLES }));

    const annBody = z.object({
      title: z.string().trim().min(1).max(200),
      body: z.string().max(2000).default(''),
      protocols: z.array(z.enum(ALL_PROTOCOLS)).default([]),
      userIds: z.array(z.number().int().positive()).max(5000).default([]),
      enabled: z.boolean().default(true)
    });

    s.post('/api/admin/announcements', { preHandler: perm('admins.manage') }, async (req) => {
      const b = parseBody(annBody, req.body);
      const a = ctx.announcements.save(b, req.session!.admin.id);
      ctx.activity.log('admin', actor(req).username, 'announcements.create', a.title, { id: a.id }, req.ip);
      return a;
    });

    s.put('/api/admin/announcements/:id', { preHandler: perm('admins.manage') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(annBody, req.body);
      const a = ctx.announcements.save(b, req.session!.admin.id, id);
      ctx.activity.log('admin', actor(req).username, 'announcements.update', a.title, { id }, req.ip);
      return a;
    });

    s.delete('/api/admin/announcements/:id', { preHandler: perm('admins.manage') }, async (req) => {
      const ok = ctx.announcements.remove(idParam(req));
      if (!ok) throw new HttpError(404, 'اطلاعیه یافت نشد / announcement not found');
      return { ok: true };
    });

    // ------------------------------------------------------------ operator: own dashboard and history
    s.get('/api/admin/my/summary', { preHandler: perm('users.read') }, async (req) => {
      const a = req.session!.admin;
      const c = ops.credit(a.id);
      const counts = { total: 0, active: 0, on_hold: 0, suspended: 0, expired: 0, limited: 0 } as Record<string, number>;
      let used = 0;
      // narrow rows of this operator only (the whole table and its encrypted columns are never read here)
      for (const u of users.statusRowsFor(a.id)) {
        counts.total++;
        counts[u.effectiveStatus]++;
        used += u.used;
      }
      // usage of deleted users stays visible in the summary, like it stays charged in credit.consumed
      const archivedUsed = Number((ctx.db.prepare('SELECT COALESCE(SUM(used_bytes), 0) n FROM usage_archive WHERE created_by = ?').get(a.id) as { n: number }).n ?? 0);
      const near = !c.unlimited && c.total > 0 && c.free <= Math.max(c.total * 0.1, 1 * GiB);
      return { credit: c, counts, used: used + archivedUsed, activeUsed: used, archivedUsed, nearLimit: near, username: a.username };
    });

    s.get('/api/admin/my/ledger', { preHandler: perm('users.read') }, async (req) => {
      const q = parseBody(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
      return ops.ledger(req.session!.admin.id, q.page, q.pageSize);
    });
  });
}
