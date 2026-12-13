import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { SESSION_COOKIE, checkCsrf, parseBody, requireSession, HttpError } from './common.js';
import { newTotpSecret, verifyTotp } from '../security/totp.js';
import { ROLE_PERMISSIONS } from '../security/rbac.js';
import QRCode from 'qrcode';

const usernameSchema = z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9._@-]+$/, 'فقط حروف انگلیسی، عدد و . _ @ -');

function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string, expiresAt: number, cookiePath: string) {
  // Behind a TLS edge (nginx / Altare / Cloudflare) `req.protocol` is http; the edge's own header says otherwise.
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const secure = req.protocol === 'https' || forwarded === 'https';
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: cookiePath,
    expires: new Date(expiresAt)
  });
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext) {
  const { auth, loginGuard, logs } = ctx;
  const cookiePath = ctx.config.basePath ? `${ctx.config.basePath}/` : '/';
  /** Login attempts allowed per source address per minute (before the lockout counters even matter). */
  const LOGIN_ATTEMPTS_PER_MIN = 20;

  app.get('/api/auth/status', async (req) => {
    const session = auth.validateSession(req.cookies?.[SESSION_COOKIE]);
    return {
      setupRequired: !auth.hasAdmin(),
      authenticated: !!session,
      username: session?.admin.username ?? null,
      role: session?.admin.role ?? null,
      permissions: session ? ROLE_PERMISSIONS[session.admin.role as keyof typeof ROLE_PERMISSIONS] ?? [] : [],
      instanceName: ctx.settings.general.instanceName,
      version: ctx.config.version
    };
  });

  app.post('/api/auth/setup', async (req, reply) => {
    if (!checkCsrf(req)) throw new HttpError(403, 'درخواست از مبدأ نامعتبر');
    if (auth.hasAdmin()) throw new HttpError(409, 'راه‌اندازی اولیه قبلاً انجام شده است');
    const ipKey = `setup:${req.ip}`;
    const locked = loginGuard.lockedFor(ipKey);
    if (locked > 0) {
      reply.header('retry-after', String(Math.ceil(locked / 1000)));
      throw new HttpError(429, `تلاش‌های زیاد؛ ${Math.ceil(locked / 1000)} ثانیه دیگر تلاش کنید`);
    }
    const body = parseBody(z.object({ username: usernameSchema, password: z.string().min(1).max(256), setupToken: z.string().min(1).max(200) }), req.body);
    const r = await auth.setup(body.username, body.password, body.setupToken);
    if (!r.ok) {
      if (r.status === 403) loginGuard.fail(ipKey);
      throw new HttpError(r.status, r.error);
    }
    loginGuard.success(ipKey);
    const s = auth.createSession(r.admin.id, req.ip, String(req.headers['user-agent'] ?? ''));
    setSessionCookie(req, reply, s.token, s.expiresAt, cookiePath);
    logs.event('info', 'auth', `Initial setup completed; admin "${r.admin.username}" created`, { ip: req.ip });
    return { ok: true, username: r.admin.username };
  });

  app.post('/api/auth/login', async (req, reply) => {
    if (!checkCsrf(req)) throw new HttpError(403, 'درخواست از مبدأ نامعتبر');
    const body = parseBody(z.object({ username: z.string().trim().min(1).max(60), password: z.string().min(1).max(256), totp: z.string().trim().max(10).optional() }), req.body);
    const ua = String(req.headers['user-agent'] ?? '');
    // dedicated per-address budget for credential attempts: the general API limit (600/min) would still let one
    // host burn 600 Argon2 verifications a minute at 19 MiB each
    if (!ctx.ipLimiter.tryHit(`login:${req.ip}`, LOGIN_ATTEMPTS_PER_MIN)) {
      reply.header('retry-after', '60');
      logs.event('warn', 'auth', 'Login rate limit reached', { ip: req.ip });
      throw new HttpError(429, 'تلاش‌های ورود بیش از حد؛ یک دقیقه دیگر تلاش کنید');
    }
    const ipKey = `ip:${req.ip}`;
    // The account key is scoped to the source address: a stranger failing logins from one host must never be able
    // to lock the real owner out (that would be a free denial-of-service against the whole panel).
    const userKey = `user:${body.username.toLowerCase()}|${req.ip}`;
    // ...while failures against one account from *anywhere* only add latency, so distributed guessing gets slow
    const softKey = `soft:${body.username.toLowerCase()}`;
    const locked = Math.max(loginGuard.lockedFor(ipKey), loginGuard.lockedFor(userKey));
    if (locked > 0) {
      reply.header('retry-after', String(Math.ceil(locked / 1000)));
      throw new HttpError(429, `به دلیل تلاش‌های ناموفق متعدد، ورود تا ${Math.ceil(locked / 1000)} ثانیه دیگر قفل است`);
    }
    const wait = loginGuard.softDelay(softKey);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const admin = await auth.verifyCredentials(body.username, body.password);
    if (!admin) {
      loginGuard.fail(ipKey);
      loginGuard.fail(userKey);
      loginGuard.softFail(softKey);
      const safeName = body.username.slice(0, 40).replace(/[\u0000-\u001f\u007f]/g, ' ');
      logs.event('warn', 'auth', `Failed login for "${safeName}"`, { ip: req.ip });
      auth.recordLogin(body.username, null, req.ip, ua, false, 'bad_credentials');
      throw new HttpError(401, 'نام کاربری یا رمز عبور نادرست است');
    }
    if (admin.totpEnabled) {
      if (!body.totp) return reply.code(401).send({ error: 'کد تأیید دومرحله‌ای لازم است / 2FA code required', code: 'totp_required' });
      const enc = auth.totpSecretEnc(admin.id);
      if (!enc || !verifyTotp(ctx.box.decrypt(enc), body.totp)) {
        loginGuard.fail(ipKey);
        loginGuard.fail(userKey);
        loginGuard.softFail(softKey);
        auth.recordLogin(body.username, admin.id, req.ip, ua, false, 'bad_totp');
        throw new HttpError(401, 'کد تأیید نادرست است / invalid 2FA code');
      }
    }
    auth.recordLogin(admin.username, admin.id, req.ip, ua, true, null);
    ctx.activity.log('admin', admin.username, 'auth.login', null, null, req.ip);
    loginGuard.success(ipKey);
    loginGuard.success(userKey);
    loginGuard.softSuccess(softKey);
    const s = auth.createSession(admin.id, req.ip, String(req.headers['user-agent'] ?? ''));
    setSessionCookie(req, reply, s.token, s.expiresAt, cookiePath);
    logs.event('info', 'auth', `Admin "${admin.username}" logged in`, { ip: req.ip });
    return { ok: true, username: admin.username };
  });

  app.register(async (scope) => {
    scope.addHook('preHandler', requireSession(ctx));

    scope.post('/api/auth/logout', async (req, reply) => {
      auth.destroySession(req.session!.idHash);
      reply.clearCookie(SESSION_COOKIE, { path: cookiePath });
      return { ok: true };
    });

    scope.get('/api/auth/me', async (req) => ({
      username: req.session!.admin.username,
      role: req.session!.admin.role,
      totpEnabled: req.session!.admin.totpEnabled,
      createdAt: req.session!.admin.createdAt,
      passwordChangedAt: req.session!.admin.passwordChangedAt,
      sessionExpiresAt: req.session!.expiresAt
    }));

    scope.post('/api/auth/password', async (req) => {
      const body = parseBody(z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(1).max(256) }), req.body);
      const err = await auth.changePassword(req.session!.admin.id, body.currentPassword, body.newPassword);
      if (err) throw new HttpError(400, err);
      auth.destroyOtherSessions(req.session!.admin.id, req.session!.idHash);
      logs.event('info', 'auth', `Admin "${req.session!.admin.username}" changed password; other sessions revoked`);
      ctx.activity.log('admin', req.session!.admin.username, 'auth.password_changed', null, null, req.ip);
      return { ok: true };
    });

    scope.get('/api/auth/sessions', async (req) => ({
      current: req.session!.idHash.slice(0, 12),
      items: auth.listSessions(req.session!.admin.id)
    }));

    scope.post('/api/auth/sessions/revoke-others', async (req) => {
      auth.destroyOtherSessions(req.session!.admin.id, req.session!.idHash);
      ctx.activity.log('admin', req.session!.admin.username, 'auth.sessions_revoked', null, null, req.ip);
      return { ok: true };
    });

    scope.post('/api/auth/sessions/revoke', async (req) => {
      const { id } = parseBody(z.object({ id: z.string().regex(/^[a-f0-9]{12}$/) }), req.body);
      return { ok: auth.revokeSessionByPrefix(req.session!.admin.id, id) > 0 };
    });

    scope.get('/api/auth/login-history', async (req) => ({ items: auth.loginHistory(50, req.session!.admin.id) }));

    // ---- optional two-factor authentication (TOTP, RFC 6238)
    scope.post('/api/auth/2fa/setup', async (req) => {
      const a = req.session!.admin;
      if (a.totpEnabled) throw new HttpError(409, '2FA is already enabled');
      const secret = newTotpSecret();
      auth.setTotp(a.id, ctx.box.encrypt(secret), false);
      const uri = `otpauth://totp/${encodeURIComponent('Arshia-Panel:' + a.username)}?secret=${secret}&issuer=Arshia-Panel&algorithm=SHA1&digits=6&period=30`;
      return { secret, uri, qr: await QRCode.toString(uri, { type: 'svg', margin: 1 }) };
    });
    scope.post('/api/auth/2fa/enable', async (req) => {
      const a = req.session!.admin;
      const { code } = parseBody(z.object({ code: z.string().trim().min(6).max(10) }), req.body);
      const enc = auth.totpSecretEnc(a.id);
      if (!enc || !verifyTotp(ctx.box.decrypt(enc), code)) throw new HttpError(400, 'کد نادرست است / invalid code');
      auth.setTotp(a.id, enc, true);
      ctx.activity.log('admin', a.username, 'auth.2fa_enabled', null, null, req.ip);
      return { ok: true };
    });
    scope.post('/api/auth/2fa/disable', async (req) => {
      const a = req.session!.admin;
      const { password } = parseBody(z.object({ password: z.string().min(1).max(256) }), req.body);
      if (!(await auth.verifyCredentials(a.username, password))) throw new HttpError(400, 'رمز نادرست است / wrong password');
      auth.setTotp(a.id, null, false);
      ctx.activity.log('admin', a.username, 'auth.2fa_disabled', null, null, req.ip);
      return { ok: true };
    });
  });
}
