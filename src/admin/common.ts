import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { SessionInfo } from '../services/auth.js';
import { directOriginFromRequest, originFromRequest, peerIsTrustedProxy, stripProxyHeaders } from '../services/publicurl.js';

export const SESSION_COOKIE = 'ar_session';
export const CSRF_HEADER = 'x-arshia-csrf';

declare module 'fastify' {
  interface FastifyRequest {
    session?: SessionInfo;
  }
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

export function parseBody<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const msg = r.error.issues
      .slice(0, 4)
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('، ');
    throw new HttpError(400, `ورودی نامعتبر — ${msg}`);
  }
  return r.data;
}

/**
 * PATCH-style partial of an object schema: every field optional and NO defaults applied.
 * (zod 4's `.partial()` still fills `.default()` values for missing keys, which would reset
 * every setting the request did not mention.)
 */
export function patchOf<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, v] of Object.entries(schema.shape) as Array<[string, z.ZodType]>) {
    shape[k] = (v instanceof z.ZodDefault ? (v.unwrap() as z.ZodType) : v).optional();
  }
  return z.object(shape) as unknown as z.ZodObject<{ [K in keyof T]: z.ZodOptional<T[K] extends z.ZodDefault<infer I> ? I : T[K]> }>;
}

export function idParam(req: FastifyRequest): number {
  const id = Number((req.params as any).id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'شناسه نامعتبر است');
  return id;
}

/** Extra host names the panel is known to be served under (HTTPS name, direct name, public URL host). */
let knownHosts: () => string[] = () => [];
export function setCsrfKnownHosts(fn: () => string[]): void {
  knownHosts = fn;
}

const stripDefaultPort = (h: string) => h.toLowerCase().replace(/:(443|80)$/, '');
const firstHeader = (h: string | string[] | undefined) => ((Array.isArray(h) ? h[0] : h) ?? '').split(',')[0].trim();

/**
 * Same-origin / CSRF protection for state-changing admin requests.
 * Requires the custom header (a cross-site page cannot send it without a CORS preflight we never allow).
 * When the browser sends Origin, it must match a host the panel is served under. Reverse proxies / HTTPS
 * edges (e.g. Altare's *.go.altare.global, Cloudflare) may rewrite Host, so we also accept X-Forwarded-Host,
 * the configured names, and a browser-computed `Sec-Fetch-Site: same-origin` (a forbidden header pages can't forge).
 */
export function checkCsrf(req: FastifyRequest): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  if (req.headers[CSRF_HEADER] !== '1') return false;
  const origin = firstHeader(req.headers.origin);
  if (!origin || origin === 'null') return origin !== 'null';
  let oHost: string;
  try {
    oHost = stripDefaultPort(new URL(origin).host);
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  const add = (h: string | undefined) => {
    if (h) allowed.add(stripDefaultPort(h));
  };
  add(req.host);
  add(firstHeader(req.headers.host));
  add(firstHeader(req.headers['x-forwarded-host']));
  try {
    for (const h of knownHosts()) add(h);
  } catch {
    /* ignore */
  }
  if (allowed.has(oHost)) return true;
  // Host rewritten by a proxy: trust the browser's own same-origin verdict.
  return firstHeader(req.headers['sec-fetch-site']).toLowerCase() === 'same-origin';
}

export function requireSession(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = req.cookies?.[SESSION_COOKIE];
    const session = ctx.auth.validateSession(token);
    if (!session) return reply.code(401).send({ error: 'نشست معتبر نیست؛ دوباره وارد شوید', code: 'unauthorized' });
    if (!checkCsrf(req)) return reply.code(403).send({ error: 'درخواست از مبدأ نامعتبر', code: 'csrf' });
    req.session = session;
    // Learn the public origin from the admin's own (authenticated) browser visit.
    try {
      const so = firstHeader(req.headers['sec-fetch-site']).toLowerCase() === 'same-origin';
      const bo = firstHeader(req.headers.origin);
      // forwarded headers are only believed from a proxy we trust; otherwise they are dropped before anything
      // (the HTTPS name, the Direct address) is learned from them
      const trusted = peerIsTrustedProxy(req.socket.remoteAddress, ctx.config.trustProxy);
      const headers = trusted ? req.headers : (stripProxyHeaders(req.headers) as typeof req.headers);
      const origin = so && /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(bo) ? bo.toLowerCase() : originFromRequest(headers, req.protocol);
      if (origin?.startsWith('https://')) {
        // Opened through an HTTPS name (e.g. the Altare edge, possibly on a non-443 port — the port is kept):
        // that name serves the panel, subscriptions and WS/XHTTP configs. Learning it only ADDS https
        // configs; the default transport route is 'both', so it never removes the direct configs.
        if (!ctx.core.httpsName() || ctx.core.httpsName()!.source === 'learned' || ctx.core.httpsName()!.source === 'ALTARE_URL') {
          if (ctx.core.learnHttpsName(origin)) ctx.logs.event('info', 'network', `HTTPS name learned from admin visit: ${origin}`);
        }
      } else if (
        ctx.publicUrl.learn(
          // only a direct visit (no proxy / edge headers, on the panel's real port) can tell the Direct server's address
          directOriginFromRequest(headers, req.protocol, {
            listenPort: ctx.core.publicPort || null,
            linkPort: Number(process.env.LINK_PORT) || ctx.core.settings.network.linkPort || null,
            httpsName: ctx.core.httpsName()?.name ?? null
          })
        )
      ) {
        ctx.logs.event('info', 'network', `Public address learned from admin visit: ${ctx.publicUrl.savedOrigin}`);
      }
    } catch {
      /* never block a request on this */
    }
  };
}

import { can, type Permission } from '../security/rbac.js';

/** Route guard: the logged-in admin's role must grant `perm`. */
export function perm(p: Permission) {
  return async (req: FastifyRequest) => {
    if (!req.session || !can(req.session.admin.role, p)) throw new HttpError(403, 'دسترسی کافی ندارید / permission denied');
  };
}
