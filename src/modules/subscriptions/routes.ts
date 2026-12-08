import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import type { AppContext } from '../../context.js';
import { sha256 } from '../../security/crypto.js';
import { detectFormat, render } from './formats.js';
import { subUrls } from '../../admin/routes.js';
import { TZ_OFFSET_MS } from '../users/service.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmtB = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : `${(n / 1024).toFixed(0)} KiB`);
const STATUS_FA: Record<string, string> = { active: 'فعال', on_hold: 'در انتظار اولین اتصال', suspended: 'غیرفعال', expired: 'منقضی', limited: 'حجم تمام شده' };

/** Public, token-protected subscription endpoints. Unknown tokens get a plain 404 (no user enumeration). */
export function registerSubscriptionRoutes(app: FastifyInstance, ctx: AppContext) {
  const { core } = ctx;

  app.get('/sub/:token', async (req, reply) => {
    const token = String((req.params as any).token || '');
    if (!ctx.subLimiter.tryHit(`s:${req.ip}`, 120)) return reply.code(429).header('retry-after', '60').send('Too many requests');
    const u = core.users.byToken(token);
    if (!u) return reply.code(404).type('text/plain').send('Not found');
    const q = req.query as Record<string, string | undefined>;
    const ua = String(req.headers['user-agent'] || '');
    const format = detectFormat(ua, String(req.headers.accept || ''), q.format);
    core.users.noteSubAccess(u.id, sha256(token), ua);
    const canConnect = u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold';
    const proto = q.proto && /^[a-z]+$/.test(q.proto) ? q.proto : undefined;
    const limit = q.limit ? Math.min(Math.max(Number(q.limit) || 0, 0), 500) : undefined;
    const entries = canConnect ? core.configsFor(u.id, { protocol: proto, limit }) : [];
    const expire = u.expireAt ? Math.floor(u.expireAt / 1000) : 0;
    reply
      .header('subscription-userinfo', `upload=${u.usedUp}; download=${u.usedDown}; total=${u.quotaBytes}; expire=${expire}`)
      .header('profile-update-interval', String(ctx.settings.network.subUpdateHours))
      .header('profile-title', `base64:${Buffer.from(`${ctx.settings.general.instanceName} · ${u.username}`).toString('base64')}`)
      .header('cache-control', 'no-store');
    if (format === 'json') {
      return { username: u.username, status: u.effectiveStatus, usedUp: u.usedUp, usedDown: u.usedDown, quotaBytes: u.quotaBytes, expireAt: u.expireAt, configs: entries.map((e) => ({ remark: e.remark, protocol: e.protocol, transport: e.transport, link: e.link })) };
    }
    if (format === 'html') return reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'self'; base-uri 'none'; form-action 'none'").send(await page(ctx, u, token, entries));
    const out = render(format, entries, { fragment: { packets: ctx.settings.network.fragmentPackets, length: ctx.settings.network.fragmentLength, interval: ctx.settings.network.fragmentInterval } });
    if (q.download === '1') reply.header('content-disposition', `attachment; filename="${u.username}.${out.ext}"`);
    return reply.type(out.type).send(out.body);
  });

  // tiny script for the subscription page (copy buttons); served as a file so the page CSP can forbid inline scripts
  app.get('/sub-assets/sub.js', async (_req, reply) =>
    reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=86400')
      .send(
        "document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;var t=b.getAttribute('data-copy');(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent='✓ کپی شد';setTimeout(function(){b.textContent=b.getAttribute('data-label')},1500)},function(){var a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();document.execCommand('copy');a.remove();b.textContent='✓';});});"
      )
  );
}

async function page(ctx: AppContext, u: NonNullable<ReturnType<AppContext['core']['users']['get']>>, token: string, entries: Array<{ remark: string; link: string; protocol: string }>) {
  const urls = subUrls(ctx, token);
  const subUrl = urls[0]?.url ?? '';
  const qrSub = subUrl ? await QRCode.toString(subUrl, { type: 'svg', margin: 1 }) : '';
  const pct = u.quotaBytes ? Math.min(100, (u.used / u.quotaBytes) * 100) : 0;
  const days: Array<{ day: string; v: number }> = [];
  const rows = ctx.db.prepare('SELECT bucket, up + down v FROM traffic_logs WHERE user_id = ? AND bucket >= ?').all(u.id, Date.now() - 14 * 86_400_000) as Array<{ bucket: number; v: number }>;
  for (let i = 13; i >= 0; i--) days.push({ day: new Date(Date.now() - i * 86_400_000 + TZ_OFFSET_MS).toISOString().slice(5, 10), v: 0 });
  for (const r of rows) {
    const k = new Date(r.bucket + TZ_OFFSET_MS).toISOString().slice(5, 10);
    const d = days.find((x) => x.day === k);
    if (d) d.v += r.v;
  }
  const max = Math.max(1, ...days.map((d) => d.v));
  const bars = days.map((d, i) => `<rect x="${i * 22 + 2}" y="${100 - (d.v / max) * 90}" width="16" height="${(d.v / max) * 90}" rx="3" fill="#39ff88"><title>${d.day}: ${fmtB(d.v)}</title></rect>`).join('');
  const cfgs = await Promise.all(
    entries.map(async (e) => `<div class="cfg"><div class="r"><b>${esc(e.remark)}</b><span class="tag">${esc(e.protocol)}</span></div><div class="row"><button data-copy="${esc(e.link)}" data-label="کپی">کپی</button><details><summary>QR</summary>${await QRCode.toString(e.link, { type: 'svg', margin: 1 })}</details></div></div>`)
  );
  const fmtLinks = [['base64', 'V2rayNG / V2rayN / Hiddify / Shadowrocket'], ['clash', 'FlClash / Clash Meta'], ['singbox', 'sing-box'], ['xray', 'Xray JSON (v2rayN custom)'], ['fragment', 'Xray JSON + TLS Fragment']]
    .map(([f, label]) => `<button data-copy="${esc(subUrl)}?format=${f}" data-label="${esc(label)}">${esc(label)}</button>`)
    .join('');
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(u.username)} · ${esc(ctx.settings.general.instanceName)}</title>
<style>body{margin:0;background:#070807;color:#e8ece9;font-family:Vazirmatn,Tahoma,system-ui,sans-serif}main{max-width:760px;margin:0 auto;padding:20px}.card{background:#111412;border:1px solid #1f2621;border-radius:16px;padding:16px;margin:12px 0}h1{font-size:20px;margin:6px 0}.muted{color:#8a958d;font-size:13px}.st{display:inline-block;padding:2px 10px;border-radius:99px;background:#163b25;color:#39ff88;font-size:13px}.st.bad{background:#3b1616;color:#ff6b6b}.bar{height:10px;background:#1f2621;border-radius:99px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,#39ff88,#00d26a)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.k{font-size:12px;color:#8a958d}.v{font-size:16px;margin-top:2px}button{background:#39ff88;color:#04140a;border:0;border-radius:10px;padding:8px 12px;font:inherit;font-size:13px;cursor:pointer;margin:3px}.cfg{border-top:1px solid #1f2621;padding:10px 0}.r{display:flex;justify-content:space-between;gap:8px;align-items:center;word-break:break-all}.tag{font-size:11px;color:#39ff88;border:1px solid #234d33;border-radius:6px;padding:1px 6px}.row{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap}details svg,.qr svg{width:180px;height:180px;background:#fff;border-radius:8px}summary{cursor:pointer;color:#39ff88;padding:8px}</style></head><body><main>
<div class="card"><div class="muted">${esc(ctx.settings.general.instanceName)}</div><h1>${esc(u.username)}</h1><span class="st ${u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold' ? '' : 'bad'}">${STATUS_FA[u.effectiveStatus] ?? u.effectiveStatus}</span>
<div class="grid" style="margin-top:14px"><div><div class="k">مصرف</div><div class="v">${fmtB(u.used)}${u.quotaBytes ? ` / ${fmtB(u.quotaBytes)}` : ' / نامحدود'}</div></div><div><div class="k">باقی‌مانده</div><div class="v">${u.quotaBytes ? fmtB(Math.max(0, u.quotaBytes - u.used)) : '∞'}</div></div><div><div class="k">انقضا</div><div class="v">${u.expireAt ? `${Math.max(0, Math.ceil((u.expireAt - Date.now()) / 86_400_000))} روز` : u.startOnFirstUse && !u.activatedAt ? `${u.durationDays} روز از اولین اتصال` : 'نامحدود'}</div></div><div><div class="k">ارسال / دریافت</div><div class="v">${fmtB(u.usedUp)} / ${fmtB(u.usedDown)}</div></div></div>
${u.quotaBytes ? `<div class="bar" style="margin-top:12px"><i style="width:${pct.toFixed(1)}%"></i></div>` : ''}</div>
<div class="card"><b>مصرف ۱۴ روز اخیر</b> <span class="muted">(به وقت تهران)</span><svg viewBox="0 0 310 104" width="100%" height="120">${bars}</svg></div>
<div class="card"><b>لینک اشتراک</b><p class="muted">این لینک را در اپ وارد کنید و برای دریافت تغییرات، اشتراک را به‌روزرسانی کنید.</p><div class="row"><div class="qr">${qrSub}</div><div>${urls.map((x) => `<button data-copy="${esc(x.url)}" data-label="${esc(x.name)}">${esc(x.name)}</button>`).join('')}<div class="muted" style="margin-top:8px">قالب مخصوص اپ:</div>${fmtLinks}</div></div></div>
<div class="card"><b>کانفیگ‌ها (${entries.length})</b>${entries.length ? cfgs.join('') : '<p class="muted">کانفیگی در دسترس نیست (وضعیت حساب را بررسی کنید).</p>'}</div>
</main><script src="../sub-assets/sub.js"></script></body></html>`;
}
