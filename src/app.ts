import zlib from 'node:zlib';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from './context.js';
import { registerAuthRoutes } from './admin/auth.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerUpdateRoutes } from './admin/update.js';
import { registerOperatorRoutes } from './admin/operators.js';
import { HttpError, setCsrfKnownHosts } from './admin/common.js';
import { registerSubscriptionRoutes } from './modules/subscriptions/routes.js';
import { registerCdnRoutes } from './modules/cdn/routes.js';
import { registerIpIntelRoutes } from './modules/ipintel/routes.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'"
].join('; ');

const BASE_REDIRECT = '/__arshia_base_redirect__';

// Compress off the event loop: brotli runs in the libuv thread pool, so one large JSON answer no longer
// stalls every other request (and every proxied tunnel) on the process.
const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress = promisify(zlib.gzip);

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const base = ctx.config.basePath; // '' or '/something'
  const app = Fastify({
    logger: false,
    // Mounted under a sub-URL (BASE_PATH): strip the prefix so every route below is base-agnostic.
    // Requests that arrive without the prefix (hosts that strip it themselves) are served as-is.
    rewriteUrl: base
      ? (req) => {
          const url = req.url ?? '/';
          if (url === base || url.startsWith(`${base}?`)) return BASE_REDIRECT + url.slice(base.length);
          if (url.startsWith(`${base}/`)) return url.slice(base.length);
          return url;
        }
      : undefined,
    trustProxy: ctx.config.trustProxy as any, // fastify accepts boolean | number (hops) | "a,b,cidr"
    bodyLimit: ctx.settings.general.maxRequestBodyMb * 1024 * 1024,
    keepAliveTimeout: 65_000,
    requestTimeout: 0, // long streaming responses
    return503OnClosing: true,
    forceCloseConnections: false
  });

  await app.register(cookie);

  // JSON parser that treats an empty body as {} (convenient for action endpoints) and maps bad JSON to 400
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (!text.trim()) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new SyntaxError('Invalid JSON body') as SyntaxError & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // security headers + CORS + admin rate limiting
  app.addHook('onRequest', async (req, reply) => {
    const raw = reply.raw;
    raw.setHeader('x-content-type-options', 'nosniff');
    raw.setHeader('referrer-policy', 'no-referrer');
    raw.setHeader('x-frame-options', 'DENY');
    raw.setHeader('cross-origin-opener-policy', 'same-origin');
    raw.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    // Only meaningful over TLS, and meaningless (or harmful on plain HTTP) there: announce it when the request is
    // actually encrypted, either directly or by a TLS-terminating edge in front of us.
    const proto = String(req.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (req.protocol === 'https' || proto === 'https') raw.setHeader('strict-transport-security', 'max-age=31536000');

    const url = req.url;
    if (url.startsWith('/api/')) {
      // API answers carry sessions, subscription tokens and config links: never let a proxy or browser cache them
      raw.setHeader('cache-control', 'no-store');
      // Global ceiling first: the per-address limit below is useless against a flood spread over many addresses.
      if (!ctx.ipLimiter.tryHit('g:global', ctx.settings.general.globalRateLimitPerMin)) {
        reply.header('retry-after', '6');
        return reply.code(429).send({ error: 'درخواست‌های بیش از حد؛ کمی بعد تلاش کنید', code: 'rate_limited' });
      }
      if (!ctx.ipLimiter.tryHit(`a:${req.ip}`, ctx.settings.general.adminRateLimitPerMin)) {
        reply.header('retry-after', '60');
        return reply.code(429).send({ error: 'درخواست‌های بیش از حد؛ کمی بعد تلاش کنید', code: 'rate_limited' });
      }
      return;
    }
    raw.setHeader('content-security-policy', CSP);
  });

  app.setErrorHandler((err: any, req, reply) => {
    const isGateway = false;
    // an operator credit rejection is a conflict with real data, never a server fault (QuotaError carries 409)
    const isHttp = err instanceof HttpError;
    let status = isHttp ? err.status : typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status < 400) status = 500;
    let message = isHttp ? err.message : status >= 500 ? 'خطای داخلی سرور' : err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') message = isGateway ? 'Request body too large' : 'حجم درخواست بیش از حد مجاز است';
    if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') message = isGateway ? 'Unsupported content type' : 'نوع محتوا پشتیبانی نمی‌شود';
    if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err instanceof SyntaxError) {
      status = 400;
      message = isGateway ? 'Invalid JSON body' : 'بدنهٔ JSON نامعتبر است';
    }
    if (status >= 500 && !isHttp) {
      // An *unexpected* 5xx is a bug, not a user mistake: keep the stack in the log and hand the client a short
      // id so the panel's message can be matched to this exact log line without exposing internals. An
      // HttpError that carries a 5xx is different: it was thrown on purpose with a message written for the
      // admin (e.g. "the CDN provider answered 500"), so it is returned as-is instead of being masked.
      const ref = `${req.method} ${req.url.split('?')[0]} @ ${new Date().toISOString()} #${Math.random().toString(36).slice(2, 8)}`;
      ctx.logs.event('error', 'http', `${ref}: ${err.message}${err.stack ? `\n${err.stack}` : ''}`);
      if (reply.sent || reply.raw.headersSent) return;
      return reply.code(500).send({ error: message, code: err.code ?? null, ref });
    }
    if (reply.sent || reply.raw.headersSent) return;
    return reply.code(status).send({ error: message, code: err.code ?? null });
  });

  // Response compression for API JSON and HTML pages (static assets are pre-compressed at build time).
  // Brotli at a low quality is ~1 ms for typical payloads and shrinks JSON 5–10×; small bodies are left alone.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.getHeader('content-encoding') || req.method === 'HEAD') return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    const type = String(reply.getHeader('content-type') || '');
    if (!/json|text\/html|javascript|text\/plain|yaml/.test(type)) return payload;
    const size = Buffer.byteLength(payload as string | Buffer);
    if (size < 1024) return payload;
    const ae = String(req.headers['accept-encoding'] || '');
    const enc = /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
    reply.header('vary', 'accept-encoding');
    if (!enc) return payload;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const out =
      enc === 'br'
        ? await brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size } })
        : await gzipCompress(buf, { level: 6 });
    reply.header('content-encoding', enc);
    reply.removeHeader('content-length');
    return out;
  });

  registerAuthRoutes(app, ctx);
  setCsrfKnownHosts(() => {
    const hosts: string[] = [];
    const h = ctx.core.httpsName();
    if (h) hosts.push(h.name);
    const d = ctx.core.directName();
    if (d) hosts.push(d);
    for (const o of [ctx.publicUrl.value?.origin, ctx.publicUrl.savedOrigin]) {
      if (!o) continue;
      try {
        hosts.push(new URL(o).host);
      } catch {
        /* ignore */
      }
    }
    return hosts;
  });
  registerAdminRoutes(app, ctx);
  registerOperatorRoutes(app, ctx);
  registerUpdateRoutes(app, ctx);
  registerSubscriptionRoutes(app, ctx);
  registerCdnRoutes(app, ctx);
  registerIpIntelRoutes(app, ctx);

  // Per-operator Telegram bot webhooks (public, validated by secret path + secret token header).
  app.post('/api/telegram/operator-webhook/:secret', async (req, reply) => {
    const secret = String((req.params as any).secret || '');
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(secret)) return reply.code(404).send({ error: 'not found' });
    const header = req.headers['x-telegram-bot-api-secret-token'] ? String(req.headers['x-telegram-bot-api-secret-token']) : undefined;
    const ok = await ctx.operatorBots.handleWebhook(secret, header, req.body);
    if (!ok) return reply.code(403).send({ error: 'forbidden' });
    return { ok: true };
  });

  // health endpoint (also used by the server reachability checks: `instance` proves the answer came from this panel)
  // Deliberately anonymous — so it carries no build version: a stranger who can read the exact release gets a
  // shopping list of fixed/known bugs. Authenticated pages report the version.
  const health = async () => ({ ok: true, instance: ctx.core.instanceId, xray: ctx.core.xray.state, uptimeSec: Math.round(process.uptime()) });
  app.get('/healthz', health);
  app.get('/health', health);

  // ---------- panel (static SPA) ----------
  const webDir = ctx.config.webDir;
  const indexFile = path.join(webDir, 'index.html');
  const hasWeb = fs.existsSync(indexFile);
  // index.html is served with the mount point injected, so the panel's API calls work under BASE_PATH.
  const indexHtml = hasWeb
    ? fs
        .readFileSync(indexFile, 'utf8')
        .replace('<head>', `<head>\n    <meta name="arshia-base" content="${escapeAttr(base + '/')}" />`)
    : '';
  const sendIndex = (reply: FastifyReply) => reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(indexHtml);

  app.get(BASE_REDIRECT, async (req, reply) => {
    const q = req.url.slice(BASE_REDIRECT.length);
    return reply.redirect(`${base}/${q}`, 301);
  });

  if (hasWeb) {
    app.get('/', async (_req, reply) => sendIndex(reply));
    app.get('/index.html', async (_req, reply) => sendIndex(reply));
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: '/',
      index: false,
      wildcard: true,
      cacheControl: false,
      // dist/web/assets/*.br / *.gz are produced by scripts/precompress.mjs during `npm run build:web`
      preCompressed: true,
      // @fastify/static 11: setHeaders receives the Fastify reply (not the raw ServerResponse).
      setHeaders(reply, filePath) {
        if (/[\\/]assets[\\/]/.test(filePath)) reply.header('cache-control', 'public, max-age=31536000, immutable');
        // flag SVGs are static per country code: a browser re-requesting each one on every page load was a
        // needless round trip on mobile
        else if (/[\\/]flags[\\/]/.test(filePath)) reply.header('cache-control', 'public, max-age=604800');
        else reply.header('cache-control', 'no-cache');
      }
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'مسیر یافت نشد', code: 'not_found' });
    const pathOnly = req.url.split('?')[0];
    if (req.method === 'GET' && hasWeb && !pathOnly.startsWith('/assets/') && !/\.[a-z0-9]{1,8}$/i.test(pathOnly)) {
      return sendIndex(reply);
    }
    return reply.code(404).type('text/plain').send(hasWeb ? 'Not found' : 'Panel is not built. Run: npm run build');
  });

  return app;
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
