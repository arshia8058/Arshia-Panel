import net from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { HttpError, parseBody, perm, requireSession } from '../../admin/common.js';
import { IpIntelService } from '../../services/ipintel.js';

const ipField = z.string().trim().min(1).max(64);

export function registerIpIntelRoutes(app: FastifyInstance, ctx: AppContext) {
  const svc: IpIntelService = ctx.ipIntel;
  const actorName = (req: FastifyRequest) => req.session?.admin.username ?? 'system';
  app.register(async (s) => {
    s.addHook('preHandler', requireSession(ctx));
    s.get('/api/admin/ip-intel/analyze', { preHandler: perm('servers.manage') }, async (req) => {
      const q = (req.query as any)?.ip;
      if (!q) throw new HttpError(400, 'ip required');
      try {
        const report = await svc.analyze(String(q));
        ctx.activity.log('admin', actorName(req), 'ipintel.analyze', String(q), { quality: report.qualityScore }, req.ip);
        return { item: report };
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/ip-intel/analyze', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ ip: ipField }), req.body);
      try {
        const report = await svc.analyze(b.ip);
        ctx.activity.log('admin', actorName(req), 'ipintel.analyze', b.ip, { quality: report.qualityScore }, req.ip);
        return { item: report };
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    });
    s.post('/api/admin/ip-intel/compare', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ ips: z.array(ipField).min(2).max(8) }), req.body);
      const items = await Promise.all(b.ips.map((ip) => svc.analyze(ip).catch((e) => ({ ip, error: (e as Error).message } as any))));
      return { items };
    });
    s.get('/api/admin/ip-intel/keys', { preHandler: perm('servers.manage') }, async () => ({ items: svc.getKeysMasked() }));
    s.put('/api/admin/ip-intel/keys', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ ipqualityscore: z.string().optional(), proxycheck: z.string().optional(), ipinfo: z.string().optional() }), req.body);
      svc.setKeys(b as any);
      return { ok: true, items: svc.getKeysMasked() };
    });
    s.get('/api/admin/ip-intel/servers', { preHandler: perm('servers.manage') }, async () => {
      const servers = ctx.core.listServers();
      return { items: servers.map((s) => ({ id: s.id, name: s.name, kind: s.kind, address: s.address })) };
    });
    s.post('/api/admin/ip-intel/server-check', { preHandler: perm('servers.manage') }, async (req) => {
      const b = parseBody(z.object({ id: z.number().int().positive() }), req.body);
      const s = ctx.core.getServer(b.id);
      if (!s) throw new HttpError(404, 'server not found');
      const ip = s.address && net.isIP(s.address) ? s.address : null;
      if (!ip) throw new HttpError(400, 'server has no public IP address');
      const report = await svc.analyze(ip);
      report.serverIp = true;
      return { item: report, server: { id: s.id, name: s.name } };
    });
    s.get('/api/admin/ip-intel/health', { preHandler: perm('servers.manage') }, async () => {
      // analyze panel's own public ip if available
      const pub = ctx.publicUrl.value?.origin;
      let ip: string | null = null;
      if (pub) {
        try { const h = new URL(pub).hostname; if (net.isIP(h)) ip = h; } catch {}
      }
      if (!ip) {
        // try direct name
        const d = ctx.core.directName();
        if (d && net.isIP(d)) ip = d;
      }
      if (!ip) return { item: null, reason: 'no public IP detected' };
      const report = await svc.analyze(ip);
      return { item: report };
    });
  });
}
