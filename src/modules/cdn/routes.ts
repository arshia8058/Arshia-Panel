import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { HttpError, idParam, parseBody, patchOf, perm, requireSession } from '../../admin/common.js';
import { CdnError, CdnService } from '../../services/cdn.js';
import { providerCatalog } from './providers/index.js';
import { ProviderError, type RecordInput, type RecordType } from './providers/types.js';

const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV'] as const;

const hostRe = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const ipv4Re = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipv6Re = /^[0-9a-f:]+$/i;

const hostField = z.string().trim().toLowerCase().max(253).regex(hostRe, 'نام میزبان معتبر نیست');
const ipField = z
  .string()
  .trim()
  .max(64)
  .refine((v) => ipv4Re.test(v) || (ipv6Re.test(v) && v.includes(':')), 'آدرس IP معتبر نیست');

const accountBody = z.object({
  name: z.string().trim().min(2).max(40),
  provider: z.enum(['cloudflare', 'arvancloud']),
  token: z.string().trim().min(8).max(4096)
});

const domainPatch = z.object({
  enabled: z.boolean().optional(),
  proxyMode: z.enum(['proxied', 'dns_only']).optional(),
  originIp: ipField.nullable().optional(),
  originPort: z.number().int().min(1).max(65535).nullable().optional(),
  originProto: z.enum(['http', 'https']).optional()
});

const recordBody = z.object({
  type: z.enum(RECORD_TYPES),
  name: hostField,
  content: z.string().trim().min(1).max(2000),
  ttl: z.number().int().min(1).max(2_147_483_647).default(1),
  proxied: z.boolean().default(false),
  priority: z.number().int().min(0).max(65535).nullable().optional().default(null)
});

const originBody = z.object({
  host: hostField,
  ip: ipField,
  port: z.number().int().min(1).max(65535).default(443),
  proto: z.enum(['http', 'https']).default('https'),
  proxy: z.boolean().default(true)
});

/** Provider/CDN failures become an HTTP error the panel's handler already knows how to render. */
function mapError(e: unknown): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof ProviderError) {
    const status = e.code === 'auth' ? 401 : e.code === 'rate_limit' ? 429 : e.code === 'not_found' ? 404 : 502;
    throw new HttpError(status, `CDN: ${e.message}`, { providerStatus: e.status, providerCode: e.code, detail: e.detail ?? null });
  }
  if (e instanceof CdnError) throw new HttpError(e.status, e.message);
  throw e;
}

export function registerCdnRoutes(app: FastifyInstance, ctx: AppContext) {
  // Built once: the routes never construct their own client, so tests can inject a fetch.
  const cdn: CdnService = ctx.cdn;

  const actorName = (req: FastifyRequest) => req.session?.admin.username ?? 'system';
  const log = (req: FastifyRequest, action: string, target: string, details?: unknown) =>
    ctx.activity.log('admin', actorName(req), action, target, details, req.ip);

  app.register(async (s) => {
    s.addHook('preHandler', requireSession(ctx));

    // ------------------------------------------------------------- overview
    s.get('/api/admin/cdn/summary', { preHandler: perm('servers.manage') }, async () => cdn.summary());

    s.get('/api/admin/cdn/providers', { preHandler: perm('servers.manage') }, async () => ({ items: providerCatalog() }));

    // ------------------------------------------------------------- accounts
    s.get('/api/admin/cdn/accounts', { preHandler: perm('servers.manage') }, async () => ({ items: cdn.listAccounts() }));

    s.post('/api/admin/cdn/accounts', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(accountBody, req.body);
      try {
        const out = await cdn.createAccount({ ...b, createdBy: req.session?.admin.id ?? null });
        log(req, 'cdn.account.create', b.name, { provider: b.provider });
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    s.patch('/api/admin/cdn/accounts/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(patchOf(accountBody.partial()).extend({ enabled: z.boolean().optional() }), req.body);
      try {
        const out = cdn.updateAccount(id, { name: b.name, token: b.token, enabled: b.enabled });
        log(req, 'cdn.account.update', String(id), { tokenChanged: Boolean(b.token), enabled: b.enabled });
        return { item: out };
      } catch (e) {
        mapError(e);
      }
    });

    s.delete('/api/admin/cdn/accounts/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const out = cdn.deleteAccount(id);
        log(req, 'cdn.account.delete', String(id));
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    s.post('/api/admin/cdn/accounts/:id/test', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const out = await cdn.testAccount(id);
        log(req, 'cdn.account.test', String(id), { ok: out.ok });
        return out;
      } catch (e) {
        log(req, 'cdn.account.test', String(id), { ok: false });
        mapError(e);
      }
    });

    s.get('/api/admin/cdn/accounts/:id/zones', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        return { items: await cdn.providerZones(id) };
      } catch (e) {
        mapError(e);
      }
    });

    // -------------------------------------------------------------- domains
    s.get('/api/admin/cdn/domains', { preHandler: perm('servers.manage') }, async (req) => {
      const q = req.query as { accountId?: string };
      const accountId = q.accountId ? Number(q.accountId) : undefined;
      return { items: cdn.listDomains(Number.isFinite(accountId) ? accountId : undefined) };
    });

    s.post('/api/admin/cdn/domains', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ accountId: z.number().int().positive(), zoneId: z.string().trim().min(1).max(200) }), req.body);
      try {
        const out = await cdn.importZone(b.accountId, b.zoneId);
        log(req, 'cdn.domain.import', out.name, { accountId: b.accountId });
        return { item: out };
      } catch (e) {
        mapError(e);
      }
    });

    s.get('/api/admin/cdn/domains/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const item = cdn.listDomains().find((d) => d.id === id);
        if (!item) throw new CdnError(404, 'دامنه پیدا نشد');
        return { item, recommended: cdn.recommendedRecords(id) };
      } catch (e) {
        mapError(e);
      }
    });

    s.patch('/api/admin/cdn/domains/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(domainPatch, req.body);
      try {
        const item = cdn.updateDomain(id, b);
        log(req, 'cdn.domain.update', item.name, b);
        return { item };
      } catch (e) {
        mapError(e);
      }
    });

    s.delete('/api/admin/cdn/domains/:id', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const out = cdn.deleteDomain(id);
        log(req, 'cdn.domain.delete', String(id));
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    s.post('/api/admin/cdn/domains/:id/refresh', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const out = await cdn.refreshDomain(id);
        log(req, 'cdn.domain.refresh', out.domain.name, { propagation: out.check.propagation, ssl: out.domain.sslStatus });
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    s.post('/api/admin/cdn/domains/:id/check-ns', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        const out = await cdn.checkDomainNs(id);
        log(req, 'cdn.domain.check_ns', out.domain.name, { propagation: out.check.propagation });
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    // ---------------------------------------------------------- dns records
    s.get('/api/admin/cdn/domains/:id/records', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        return { items: await cdn.listRecords(id) };
      } catch (e) {
        mapError(e);
      }
    });

    s.post('/api/admin/cdn/domains/:id/records', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(recordBody, req.body) as RecordInput;
      try {
        const item = await cdn.createRecord(id, b);
        log(req, 'cdn.record.create', `${b.name} ${b.type}`, { recordId: item.id });
        return { item };
      } catch (e) {
        mapError(e);
      }
    });

    s.patch('/api/admin/cdn/domains/:id/records/:rid', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const rid = String((req.params as any).rid);
      const b = parseBody(recordBody, req.body) as RecordInput;
      try {
        const item = await cdn.updateRecord(id, rid, b);
        log(req, 'cdn.record.update', `${b.name} ${b.type}`, { recordId: rid });
        return { item };
      } catch (e) {
        mapError(e);
      }
    });

    s.delete('/api/admin/cdn/domains/:id/records/:rid', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const rid = String((req.params as any).rid);
      try {
        const out = await cdn.deleteRecord(id, rid);
        log(req, 'cdn.record.delete', String(rid));
        return out;
      } catch (e) {
        mapError(e);
      }
    });

    s.patch('/api/admin/cdn/domains/:id/records/:rid/proxy', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const rid = String((req.params as any).rid);
      const b = parseBody(z.object({ proxied: z.boolean() }), req.body);
      try {
        const item = await cdn.setProxy(id, rid, b.proxied);
        log(req, 'cdn.record.proxy', String(rid), { proxied: b.proxied });
        return { item };
      } catch (e) {
        mapError(e);
      }
    });

    s.get('/api/admin/cdn/domains/:id/recommended', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      try {
        return { items: cdn.recommendedRecords(id) };
      } catch (e) {
        mapError(e);
      }
    });

    // --------------------------------------------------------------- origins
    s.post('/api/admin/cdn/domains/:id/origins', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const b = parseBody(originBody, req.body);
      try {
        const item = cdn.addOrigin(id, b);
        log(req, 'cdn.origin.create', b.host, { ip: b.ip, port: b.port });
        return { item };
      } catch (e) {
        mapError(e);
      }
    });

    s.patch('/api/admin/cdn/domains/:id/origins/:oid', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const oid = Number((req.params as any).oid);
      if (!Number.isInteger(oid) || oid <= 0) throw new HttpError(400, 'شناسه Origin نامعتبر است');
      const b = parseBody(originBody.partial(), req.body);
      try {
        return { item: cdn.updateOrigin(id, oid, b) };
      } catch (e) {
        mapError(e);
      }
    });

    s.delete('/api/admin/cdn/domains/:id/origins/:oid', { preHandler: perm('servers.manage') }, async (req) => {
      const id = idParam(req);
      const oid = Number((req.params as any).oid);
      if (!Number.isInteger(oid) || oid <= 0) throw new HttpError(400, 'شناسه Origin نامعتبر است');
      try {
        return cdn.deleteOrigin(id, oid);
      } catch (e) {
        mapError(e);
      }
    });
  });
}

export type { RecordType };
