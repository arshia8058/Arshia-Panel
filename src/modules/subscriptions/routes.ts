import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../../context.js';
import { sha256 } from '../../security/crypto.js';
import { detectClient, detectFormat, render, tailorFor, isXrayConfig } from './formats.js';
import type { ConfigEntry } from '../../adapters/types.js';
import { fragmentable, type XrayParams } from '../../adapters/xray/config.js';
import { singboxSupports } from '../../adapters/singbox/format.js';
import { subUrls } from '../../admin/routes.js';
import { TZ_OFFSET_MS } from '../users/service.js';
import { entryProfile } from '../../services/catalog.js';
import { CLIENT_CATALOG, clientDeepLink, clientSubUrl } from './clients.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Bundled SVG flag as an inline data: image (the page's CSP only allows data: images; works offline and on Windows). */
const flagCache = new Map<string, string>();
function flagImg(webDir: string, code: string | null, title: string): string {
  if (!code || !/^[a-z]{2}$/.test(code)) return '';
  let uri = flagCache.get(code);
  if (uri === undefined) {
    try {
      uri = `data:image/svg+xml;base64,${fs.readFileSync(path.join(webDir, 'flags', `${code}.svg`)).toString('base64')}`;
    } catch {
      uri = '';
    }
    flagCache.set(code, uri);
  }
  return uri ? `<img class="flag" src="${uri}" alt="${code.toUpperCase()}" title="${esc(title)}" width="20" height="15">` : '';
}
const fmtB = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : `${(n / 1024).toFixed(0)} KiB`);
const STATUS_FA: Record<string, string> = { active: 'فعال', on_hold: 'در انتظار اولین اتصال', suspended: 'غیرفعال', expired: 'منقضی', limited: 'حجم تمام شده' };

/** Platform hint + copy buttons for the public page. Served as a file so the page CSP can forbid inline scripts. */
export const SUB_ASSETS_JS =
"function done(b){var h=b.innerHTML;b.classList.add('ok');b.innerHTML='\u2713';setTimeout(function(){b.innerHTML=h;b.classList.remove('ok')},1400)}document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;var t=b.getAttribute('data-copy');(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){done(b)},function(){var a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();document.execCommand('copy');a.remove();done(b)});});document.addEventListener('toggle',function(e){var d=e.target;if(d.tagName==='DETAILS'&&d.open)document.querySelectorAll('details.qrd[open]').forEach(function(x){if(x!==d)x.open=false})},true);" +
        "var ua=navigator.userAgent||'';var pf=/android/i.test(ua)?'android':/iphone|ipad|ipod/i.test(ua)?'ios':/macintosh|mac os x/i.test(ua)?'macos':/windows/i.test(ua)?'windows':/linux|x11/i.test(ua)?'linux':'other';" +
        "var lbl={android:'Android',ios:'iOS',macos:'macOS',windows:'Windows',linux:'Linux'};var chip=document.getElementById('plat');if(chip)chip.textContent=lbl[pf]||'—';" +
        "var grid=document.getElementById('apps'),all=document.getElementById('showall'),expanded=false;" +
        "function apply(){if(!grid)return;var cards=[].slice.call(grid.children);cards.sort(function(a,b){var A=(a.getAttribute('data-plat')||'').split(' ').indexOf(pf)>=0?0:1;var B=(b.getAttribute('data-plat')||'').split(' ').indexOf(pf)>=0?0:1;return A-B});cards.forEach(function(c){grid.appendChild(c);var m=(c.getAttribute('data-plat')||'').split(' ').indexOf(pf)>=0;c.classList.toggle('off',!expanded&&!m)});if(all)all.style.display=expanded?'none':''}" +
        "if(all)all.addEventListener('click',function(){expanded=true;apply()});apply();";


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
    let entries = canConnect ? await core.configsFor(u.id, { protocol: proto, limit }) : [];
    // ?i=N → a single config (the per-config Xray / Fragment / sing-box buttons); N indexes the Xray links in order
    const single = q.i !== undefined && /^\d{1,3}$/.test(q.i) ? Number(q.i) : null;
    if (single !== null) {
      const xs = entries.filter(isXrayConfig);
      entries = xs[single] ? [xs[single]] : [];
      if (!entries.length) return reply.code(404).type('text/plain').send('Not found');
    }
    // per-app tailoring (Amyrax-style): each recognised client gets only the configs it can import and run
    const client = detectClient(ua);
    // An explicit ?proto= is the operator asking for that protocol (the SS-only link for a client with
    // the v2ray-plugin, for example). User-Agent guessing must not silently empty it.
    if (single === null && !proto && format !== 'html' && format !== 'json') entries = tailorFor(client, entries);
    reply.header('x-subscription-client', client);
    const expire = u.expireAt ? Math.floor(u.expireAt / 1000) : 0;
    reply
      .header('subscription-userinfo', `upload=${u.usedUp}; download=${u.usedDown}; total=${u.quotaBytes}; expire=${expire}`)
      .header('profile-update-interval', String(ctx.settings.network.subUpdateHours))
      .header('profile-title', `base64:${Buffer.from(`${ctx.settings.general.instanceName} · ${u.username}`).toString('base64')}`)
      .header('cache-control', 'no-store');
    // the page this subscription is shown on (Hiddify / Streisand show it as the profile's web page)
    const pageUrl = subUrls(ctx, token)[0]?.url;
    if (pageUrl) reply.header('profile-web-page-url', pageUrl);
    if (ctx.settings.network.supportUrl) reply.header('support-url', ctx.settings.network.supportUrl);
    if (format === 'json') {
      const now = Date.now();
      const remainingBytes = u.quotaBytes > 0 ? Math.max(0, u.quotaBytes - u.used) : null;
      const remainingDays = u.expireAt
        ? Math.max(0, Math.ceil((u.expireAt - now) / 86_400_000))
        : u.startOnFirstUse && !u.activatedAt
          ? u.durationDays
          : null;
      const configTypes = [...new Set(entries.map((e) => {
        const pr = entryProfile(e);
        const proto = e.protocol === 'mtproto' ? 'MTProto' : e.protocol === 'shadowsocks' ? 'Shadowsocks' : e.protocol === 'vmess' ? 'VMess' : e.protocol.toUpperCase();
        const transport = String(pr.transport || e.transport || '').toUpperCase();
        const security = pr.security === 'none' ? 'NONE' : pr.security === 'tls' ? 'TLS' : 'REALITY';
        return `${proto} · ${transport} / ${security}`;
      }))];
      return {
        username: u.username,
        status: u.effectiveStatus,
        effectiveStatus: u.effectiveStatus,
        usedUp: u.usedUp,
        usedDown: u.usedDown,
        used: u.used,
        quotaBytes: u.quotaBytes,
        expireAt: u.expireAt,
        remainingBytes,
        remainingDays,
        expired: u.effectiveStatus === 'expired' || u.effectiveStatus === 'limited',
        unlimitedVolume: u.quotaBytes <= 0,
        unlimitedTime: !u.expireAt,
        ...cardInfo(ctx, u),
        configs: entries.map((e) => {
          const pr = entryProfile(e);
          return { remark: e.remark, protocol: e.protocol, transport: e.transport, security: pr.security, variant: e.variant ?? null, link: e.link };
        }),
        configTypes
      };
    }
    // an empty answer is never silently presented as a normal subscription
    if (!entries.length) reply.header('x-subscription-empty', '1');
    if (format === 'html') {
      const lang = q.lang === 'en' ? 'en' : 'fa';
      return reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'self'; base-uri 'none'; form-action 'none'").send(await page(ctx, u, token, entries, lang));
    }
    const out = render(format, entries, { single: single !== null, fragment: { packets: ctx.settings.network.fragmentPackets, length: ctx.settings.network.fragmentLength, interval: ctx.settings.network.fragmentInterval } });
    // file name for apps that name the profile after it (Hiddify / Clash); `download=1` forces a download in browsers
    const fname = `${ctx.settings.general.instanceName}-${u.username}.${out.ext}`.replace(/[^\w.\-]+/g, '_');
    reply.header('content-disposition', `${q.download === '1' ? 'attachment' : 'inline'}; filename="${fname}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    return reply.type(out.type).send(out.body);
  });

  // tiny script for the subscription page (copy buttons); served as a file so the page CSP can forbid inline scripts
  app.get('/sub-assets/sub.js', async (_req, reply) =>
    reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=86400')
      .send(SUB_ASSETS_JS)
  );

}

const T = {
  fa: {
    usage: 'مصرف', remain: 'باقی‌مانده', expiry: 'انقضا', updown: 'ارسال / دریافت', unlimited: 'نامحدود', days: 'روز', fromFirst: 'روز از اولین اتصال', note: 'یادداشت',
    chart: 'مصرف ۱۴ روز اخیر', tehran: 'به وقت تهران', sub: 'لینک اشتراک', subHint: 'این لینک را در اپ وارد کنید؛ برای دریافت تغییرات، اشتراک را به‌روزرسانی کنید.',
    apps: 'قالب مخصوص هر اپ', configs: 'کانفیگ‌ها', copyAll: 'کپی همهٔ کانفیگ‌ها', items: 'مورد', copy: 'کپی', copied: '✓ کپی شد', none: 'کانفیگی در دسترس نیست (وضعیت حساب را بررسی کنید).',
    foot: 'پشتیبانی هر کانفیگ به اپ انتخابی شما بستگی دارد. <bdi class="nw">XHTTP</bdi> در <bdi class="nw">sing-box</bdi> و <bdi class="nw">Clash</bdi> وجود ندارد.', lang: 'English', open: 'باز کردن در تلگرام'
  },
  en: {
    usage: 'Used', remain: 'Remaining', expiry: 'Expires', updown: 'Upload / download', unlimited: 'Unlimited', days: 'days', fromFirst: 'days from first connection', note: 'Note',
    chart: 'Usage, last 14 days', tehran: 'Tehran time', sub: 'Subscription link', subHint: 'Add this link to your app and refresh the subscription to receive changes.',
    apps: 'Per-app formats', configs: 'Configs', copyAll: 'Copy all configs', items: 'items', copy: 'Copy', copied: '✓ Copied', none: 'No configs available (check the account status).',
    foot: 'Which configs work depends on your app. sing-box and Clash have no XHTTP.', lang: 'فارسی', open: 'Open in Telegram'
  }
};
const STATUS_EN: Record<string, string> = { active: 'Active', on_hold: 'Waiting for first connection', suspended: 'Disabled', expired: 'Expired', limited: 'Quota used up' };

/**
 * What the user's own page shows about its account: the exact reason it stopped (quota or date), the
 * matching end message (per-user text, else the owner default) and the announcements that target it.
 */
function cardInfo(ctx: AppContext, u: NonNullable<ReturnType<AppContext['core']['users']['get']>>) {
  const d = ctx.operators.messages();
  const reason = u.effectiveStatus === 'limited' ? 'quota' : u.effectiveStatus === 'expired' ? 'expiry' : null;
  // both reasons show the same message; the per-user text wins, then any legacy per-user text, then the owner default
  const title = reason ? u.quotaMsgTitle || u.expiryMsgTitle || d.title : '';
  const body = reason ? u.quotaMsgBody || u.expiryMsgBody || d.body : '';
  return { reason, message: reason ? { title, body } : null, note: u.note, announcements: ctx.announcements.forUser(u) };
}

/** QR SVGs are deterministic per link: cache them (bounded) so the HTML page does not re-encode ~20 QR codes per view. */
const qrCache = new Map<string, string>();
/** Test/observability hook: how many QR codes the bounded cache currently holds (cap is 4000). */
export const qrCacheSize = (): number => qrCache.size;
export async function qrSvg(text: string): Promise<string> {
  const hit = qrCache.get(text);
  if (hit) return hit;
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1 });
  if (qrCache.size >= 4000) qrCache.delete(qrCache.keys().next().value!);
  qrCache.set(text, svg);
  return svg;
}

const ICON = {
  copy: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="3"/><path d="M5 15V6a3 3 0 0 1 3-3h9"/></svg>',
  qr: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></svg>',
  layers: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/></svg>'
};

export async function page(ctx: AppContext, u: NonNullable<ReturnType<AppContext['core']['users']['get']>>, token: string, entries: ConfigEntry[], lang: 'fa' | 'en') {
  const t = T[lang];
  const urls = subUrls(ctx, token);
  const subUrl = urls[0]?.url ?? '';
  const qrSub = subUrl ? await qrSvg(subUrl) : '';
  const pct = u.quotaBytes ? Math.min(100, (u.used / u.quotaBytes) * 100) : 0;
  const days: Array<{ day: string; v: number }> = [];
  const rows = ctx.db.prepare('SELECT bucket, up + down v FROM traffic_logs WHERE user_id = ? AND bucket >= ?').all(u.id, Date.now() - 14 * 86_400_000) as Array<{ bucket: number; v: number }>;
  for (let i = 13; i >= 0; i--) days.push({ day: new Date(Date.now() - i * 86_400_000 + TZ_OFFSET_MS).toISOString().slice(5, 10), v: 0 });
  const dayMap = new Map(days.map((d) => [d.day, d]));
  for (const r of rows) {
    const k = new Date(r.bucket + TZ_OFFSET_MS).toISOString().slice(5, 10);
    const d = dayMap.get(k);
    if (d) d.v += r.v;
  }
  const max = Math.max(1, ...days.map((d) => d.v));
  const bars = days.map((d, i) => `<rect x="${i * 22 + 3}" y="${96 - (d.v / max) * 86}" width="14" height="${Math.max(2, (d.v / max) * 86)}" rx="4" fill="url(#g)"><title>${d.day}: ${fmtB(d.v)}</title></rect>`).join('');
  const ok = u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold';
  const status = lang === 'fa' ? STATUS_FA[u.effectiveStatus] ?? u.effectiveStatus : STATUS_EN[u.effectiveStatus] ?? u.effectiveStatus;
  const card = cardInfo(ctx, u);
  const notices =
    (card.message ? `<div class="notice bad">${card.message.title ? `<b>${esc(card.message.title)}</b>` : ''}${card.message.body ? `<p>${esc(card.message.body)}</p>` : ''}</div>` : '') +
    card.announcements.map((a) => `<div class="notice"><b>${esc(a.title)}</b>${a.body ? `<p>${esc(a.body)}</p>` : ''}</div>`).join('') +
    (u.note ? `<div class="notice"><b>${t.note}</b><p>${esc(u.note)}</p></div>` : '');
  const base = ''; // relative: the per-config exports open on whatever host served this page
  let xi = -1;
  const cfgs = await Promise.all(
    entries.map(async (e) => {
      const isMt = e.protocol === 'mtproto';
      if (!isMt) xi++;
      const p = e.params as XrayParams;
      const proto = isMt ? 'MTProto' : e.protocol === 'shadowsocks' ? 'Shadowsocks' : e.protocol === 'vmess' ? 'VMess' : e.protocol.toUpperCase();
      const variant = isMt ? 'Telegram' : e.variant || e.transport;
      const links: string[] = [];
      if (!isMt) {
        links.push(`<a class="pill" href="${esc(`${base}?format=xray&i=${xi}`)}" target="_blank" rel="noopener">↗ Xray</a>`);
        if (fragmentable(p)) links.push(`<a class="pill" href="${esc(`${base}?format=fragment&i=${xi}`)}" target="_blank" rel="noopener">↗ Fragment</a>`);
        if (singboxSupports(e)) links.push(`<a class="pill" href="${esc(`${base}?format=singbox&i=${xi}`)}" target="_blank" rel="noopener">↗ sing-box</a>`);
      } else if (e.params.tme) links.push(`<a class="pill" href="${esc(e.params.tme)}" target="_blank" rel="noopener">↗ ${t.open}</a>`);
      const qr = await qrSvg(e.link);
      const sv = e.endpoint.serverId != null ? ctx.core.getServer(e.endpoint.serverId) : null;
      const geo = sv ? ctx.core.serverCountry(sv) : null;
      const flag = geo ? flagImg(ctx.config.webDir, geo.code, geo.name || geo.code?.toUpperCase() || '') : '';
      return `<div class="cfg">
<div class="cfg-main"><div class="cfg-title" dir="ltr">${flag}<span class="nw">${esc(proto)}</span><span class="dot">·</span><span class="nw">${esc(variant)}</span></div>
<div class="cfg-sub" dir="ltr">${esc(e.remark)}</div>
<div class="cfg-link" dir="ltr">${esc(e.link.slice(0, 60))}…</div>
${links.length ? `<div class="pills">${links.join('')}</div>` : ''}</div>
<div class="cfg-act"><button class="ib" data-copy="${esc(e.link)}" data-label="" aria-label="${t.copy}">${ICON.copy}</button><details class="qrd"><summary class="ib" aria-label="QR">${ICON.qr}</summary><div class="qrpop">${qr}</div></details></div>
</div>`;
    })
  );
  const fmtLinks = [
    ['base64', 'V2rayNG · V2rayN · Hiddify · Streisand'],
    ['clash', 'FlClash · Clash Meta'],
    ['singbox', 'sing-box'],
    ['xray', 'Xray JSON (v2rayN custom)'],
    ['fragment', 'Xray JSON + TLS Fragment']
  ]
    .map(([f, label]) => `<button class="fmt" data-copy="${esc(subUrl)}?format=${f}" data-label="${esc(label)}"><span class="nw">${esc(label)}</span>${ICON.copy}</button>`)
    .join('');
  const qrDownload = qrSub ? `data:image/svg+xml;base64,${Buffer.from(qrSub, 'utf8').toString('base64')}` : '';
  const PLATFORM_LABEL: Record<string, string> = { android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS', linux: 'Linux' };
  const appCards = CLIENT_CATALOG.map((c) => {
    const deep = clientDeepLink(c, subUrl, u.username);
    const target = clientSubUrl(subUrl, c.format);
    const plats = c.platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(' · ');
    const note = c.note ? `<div class="app-note">${esc(c.note[lang])}</div>` : '';
    const fmtName = c.format === 'clash' ? 'Clash YAML' : c.format === 'singbox' ? 'sing-box JSON' : 'base64';
    return `<div class="app" data-plat="${c.platforms.join(' ')}">
<div class="app-head"><span class="app-name" dir="ltr">${esc(c.name)}</span><span class="app-fmt">${fmtName}</span></div>
<div class="app-sub">${esc(c.tagline[lang])}</div>
<div class="app-plat">${esc(plats)}</div>
${note}
<div class="app-act">
${deep ? `<a class="main-btn app-go" href="${esc(deep)}" rel="noopener">${lang === 'fa' ? 'افزودن به' : 'Open in'} ${esc(c.name)}</a>` : `<span class="app-manual">${lang === 'fa' ? 'افزودن دستی از داخل برنامه' : 'Add manually inside the app'}</span>`}
<button class="fmt" data-copy="${esc(target)}" data-label="${esc(c.name)}">${lang === 'fa' ? 'کپی لینک' : 'Copy link'}</button>
<a class="pill" href="${esc(c.download)}" target="_blank" rel="noopener">${lang === 'fa' ? 'دانلود' : 'Download'}</a>
</div></div>`;
  }).join('');
  const allLinks = entries.map((e) => e.link).join('\n');
  const otherLang = lang === 'fa' ? 'en' : 'fa';
  const expiry = u.expireAt ? `${Math.max(0, Math.ceil((u.expireAt - Date.now()) / 86_400_000))} ${t.days}` : u.startOnFirstUse && !u.activatedAt ? `${u.durationDays} ${t.fromFirst}` : t.unlimited;
  return `<!doctype html><html lang="${lang}" dir="${lang === 'fa' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#06090b"><title>${esc(u.username)} · ${esc(ctx.settings.general.instanceName)}</title>
<style>
.notice{background:var(--card2);border:1px solid var(--line);border-radius:14px;padding:10px 12px;margin-top:12px;font-size:13.5px}.notice p{margin:4px 0 0;color:var(--mut);white-space:pre-wrap}.notice.bad{border-color:rgba(255,107,122,.4);background:rgba(255,107,122,.08)}.notice.bad b{color:var(--bad)}
:root{--bg:#06090b;--card:rgba(20,27,31,.72);--card2:rgba(30,39,44,.6);--line:rgba(120,150,140,.16);--fg:#ecf0ee;--mut:#94a09c;--ac:#39ff88;--ac2:#00d26a;--bad:#ff6b7a;--warn:#f2b84b}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;color:var(--fg);font:15px/1.6 Vazirmatn,"Segoe UI",Tahoma,system-ui,sans-serif;word-break:normal;overflow-wrap:normal;
background:radial-gradient(900px 500px at 90% -10%,rgba(57,255,136,.13),transparent 60%),radial-gradient(700px 500px at -10% 105%,rgba(96,165,250,.12),transparent 60%),radial-gradient(600px 400px at 50% 45%,rgba(139,92,246,.07),transparent 70%),var(--bg);background-attachment:fixed;min-height:100vh}
main{max-width:720px;margin:0 auto;padding:18px 14px 40px}
.card{background:var(--card);background-image:linear-gradient(180deg,rgba(255,255,255,.04),transparent 45%);border:1px solid var(--line);border-radius:22px;padding:18px;margin:14px 0;box-shadow:0 18px 40px -20px rgba(0,0,0,.6);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}
.top{display:flex;align-items:center;justify-content:space-between;gap:10px}.brand{font-size:12px;color:var(--mut);letter-spacing:.08em}.lang{color:var(--mut);font-size:12px;text-decoration:none;border:1px solid var(--line);border-radius:99px;padding:3px 10px}
h1{font-size:22px;margin:4px 0 8px;font-weight:800;word-break:normal;overflow-wrap:anywhere}.nw{white-space:nowrap}
.st{display:inline-flex;align-items:center;gap:6px;padding:3px 12px;border-radius:99px;background:rgba(57,255,136,.12);color:var(--ac);font-size:13px;white-space:nowrap}.st:before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor;box-shadow:0 0 10px currentColor}.st.bad{background:rgba(255,107,122,.12);color:var(--bad)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:14px}@media(min-width:560px){.grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
.kv{background:var(--card2);border:1px solid var(--line);border-radius:14px;padding:10px 12px;min-width:0}.k{font-size:12px;color:var(--mut)}.v{font-size:14.5px;font-weight:700;margin-top:2px}
.bar{height:10px;background:rgba(255,255,255,.06);border-radius:99px;overflow:hidden;margin-top:14px}.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--ac2),var(--ac));box-shadow:0 0 14px rgba(57,255,136,.6);border-radius:99px}
.h{display:flex;align-items:center;justify-content:space-between;gap:10px;font-weight:700}.mut{color:var(--mut);font-size:13px;font-weight:400}
.subrow{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start;margin-top:10px}.qr svg{width:150px;height:150px;background:#fff;border-radius:14px;padding:4px;display:block}
.btns{flex:1;min-width:200px;display:flex;flex-direction:column;gap:8px}
button{font:inherit;cursor:pointer}.main-btn{background:linear-gradient(90deg,var(--ac2),var(--ac));color:#03140a;border:0;border-radius:14px;padding:11px 14px;font-weight:700;box-shadow:0 8px 24px -8px rgba(57,255,136,.6);white-space:nowrap}
.fmt{display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--card2);color:var(--fg);border:1px solid var(--line);border-radius:12px;padding:9px 12px;font-size:13px;text-align:start}.fmt svg{opacity:.7;flex:none}
.cfgs-head{display:flex;align-items:center;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--line)}.cfgs-head .ico{width:42px;height:42px;border-radius:14px;display:grid;place-items:center;background:rgba(57,255,136,.14);color:var(--ac);flex:none}.cfgs-head .grow{flex:1;min-width:0}
.cfg{display:flex;gap:12px;align-items:flex-start;padding:14px 0;border-bottom:1px solid var(--line)}.cfg:last-child{border-bottom:0}.cfg-main{flex:1;min-width:0}
.cfg-title{font-weight:800;font-size:15px;display:flex;flex-wrap:wrap;align-items:center;column-gap:6px;row-gap:0}.flag{width:20px;height:15px;border-radius:3px;object-fit:cover;box-shadow:0 0 0 1px rgba(255,255,255,.15)}html[dir=rtl] .cfg-title{justify-content:flex-end}.dot{color:var(--mut)}
.cfg-sub{font-size:12.5px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:start}.cfg-link{font-size:11.5px;color:rgba(148,160,156,.7);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,monospace;text-align:start}
.pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}.pill{white-space:nowrap;font-size:12.5px;font-weight:700;color:var(--fg);text-decoration:none;background:var(--card2);border:1px solid var(--line);border-radius:99px;padding:5px 11px}.pill:hover{border-color:rgba(57,255,136,.5);color:var(--ac)}
.cfg-act{display:flex;gap:8px;flex:none}.ib{width:42px;height:42px;display:grid;place-items:center;border-radius:13px;background:var(--card2);border:1px solid var(--line);color:var(--fg);list-style:none}.ib::-webkit-details-marker{display:none}
.qrd{position:relative}.qrd summary{cursor:pointer}.qrpop{position:absolute;inset-inline-end:0;top:48px;z-index:5;background:#fff;border-radius:16px;padding:8px;box-shadow:0 20px 40px rgba(0,0,0,.6)}.qrpop svg{width:210px;height:210px;display:block}
.chart svg{width:100%;height:120px;display:block;margin-top:8px}footer{text-align:center;color:var(--mut);font-size:12px;margin-top:22px;line-height:2}footer b{color:var(--fg);letter-spacing:.2em;font-size:11px}
.apps-grid{display:grid;gap:10px;grid-template-columns:1fr;margin-top:10px}
@media(min-width:560px){.apps-grid{grid-template-columns:1fr 1fr}}
.app{border:1px solid var(--line);background:var(--card2);border-radius:16px;padding:12px;display:flex;flex-direction:column;gap:6px;animation:fade .25s ease both}
.app-head{display:flex;align-items:center;gap:8px}
.app-name{font-weight:700;font-size:15px}
.app-fmt{margin-inline-start:auto;font-size:10.5px;color:var(--ac);border:1px solid rgba(57,255,136,.3);background:rgba(57,255,136,.08);border-radius:999px;padding:2px 8px}
.app-sub{font-size:12.5px;color:var(--fg)}
.app-plat{font-size:11px;color:var(--mut);direction:ltr;text-align:start}
.app-note{font-size:11px;color:var(--warn)}
.app-act{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.app-go{flex:1 1 100%}
.app-manual{font-size:11px;color:var(--mut);flex:1 1 100%}
.app-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}
.chip{font-size:11px;border:1px solid var(--line);border-radius:999px;padding:2px 10px;color:var(--ac)}
.qrline{margin-top:10px}
.app.off{display:none}
.mut2{font-size:11px;color:var(--mut)}
@keyframes fade{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.app{animation:none}}
</style></head><body><main>
<div class="card"><div class="top"><span class="brand">${esc(ctx.settings.general.instanceName)}</span><a class="lang" href="?lang=${otherLang}">${t.lang}</a></div><h1>${esc(u.username)}</h1><span class="st ${ok ? '' : 'bad'}">${esc(status)}</span>
${notices}
<div class="grid"><div class="kv"><div class="k">${t.usage}</div><div class="v" dir="ltr"><span class="nw">${fmtB(u.used)}</span>${u.quotaBytes ? ` / <span class="nw">${fmtB(u.quotaBytes)}</span>` : ''}</div></div><div class="kv"><div class="k">${t.remain}</div><div class="v" dir="ltr">${u.quotaBytes ? fmtB(Math.max(0, u.quotaBytes - u.used)) : '∞'}</div></div><div class="kv"><div class="k">${t.expiry}</div><div class="v">${esc(expiry)}</div></div><div class="kv"><div class="k">${t.updown}</div><div class="v" dir="ltr"><span class="nw">↑ ${fmtB(u.usedUp)}</span> <span class="nw">↓ ${fmtB(u.usedDown)}</span></div></div></div>
${u.quotaBytes ? `<div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>` : ''}</div>
<div class="card chart"><div class="h"><span>${t.chart}</span><span class="mut">${t.tehran}</span></div><svg viewBox="0 0 310 100" preserveAspectRatio="none"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#39ff88"/><stop offset="1" stop-color="#00d26a" stop-opacity=".35"/></linearGradient></defs>${bars}</svg></div>
<div class="card"><div class="h"><span>${t.sub}</span></div><p class="mut" style="margin:6px 0 0">${t.subHint}</p><div class="subrow"><div class="qr">${qrSub}</div><div class="btns">${urls.map((x, i) => `<button class="${i === 0 ? 'main-btn' : 'fmt'}" data-copy="${esc(x.url)}" data-label="${esc(x.name)}">${esc(x.name)}</button>`).join('')}</div></div></div>
<div class="card apps"><div class="h"><span>${lang === 'fa' ? 'افزودن به اپلیکیشن' : 'Add to an app'}</span><span class="mut2">${lang === 'fa' ? 'یک بار انتخاب کن، تمام' : 'Pick once'}</span></div>
<p class="mut" style="margin:6px 0 10px">${lang === 'fa' ? 'دکمهٔ «افزودن» سابسکریپشن را با Deep Link رسمی همان برنامه باز می‌کند. اگر برنامه باز نشد، «کپی لینک» را بزن و داخل برنامه Import from URL/Clipboard.' : 'The Open button uses the app’s own documented deep link. If nothing opens, copy the link and use the app’s Import from URL/Clipboard.'}</p>
  <div class="app-tools"><span class="mut">${lang === 'fa' ? 'پیشنهاد برای دستگاه تو:' : 'Suggested for this device:'}</span><span id="plat" class="chip">…</span><button class="fmt" id="showall" type="button">${lang === 'fa' ? 'همهٔ برنامه‌ها' : 'All apps'}</button></div>
  <div class="apps-grid" id="apps">${appCards}</div>
  <div class="qrline">${qrSub ? `<a class="fmt" download="subscription-qr.svg" href="${qrDownload}">${lang === 'fa' ? 'دانلود QR سابسکریپشن' : 'Download subscription QR'}</a>` : ''}</div>
</div>
<div class="card"><div class="cfgs-head"><span class="ico">${ICON.layers}</span><div class="grow"><div style="font-weight:800">${t.configs}</div><div class="mut">${entries.length} ${t.items}</div></div>${entries.length ? `<button class="ib" data-copy="${esc(allLinks)}" data-label="" aria-label="${t.copyAll}" title="${t.copyAll}">${ICON.copy}</button>` : ''}</div>
${entries.length ? cfgs.join('') : `<p class="mut">${t.none}</p>`}</div>
<footer>${t.foot}<br><b>ARSHIA PANEL</b></footer>
</main><script src="../sub-assets/sub.js"></script></body></html>`;
}
