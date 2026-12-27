import type { FastifyInstance } from 'fastify';
import { qrSvgOrNull } from '../../utils/qr.js';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../../context.js';
import { sha256 } from '../../security/crypto.js';
import { detectClient, detectFormat, explicitFormat, render, tailorFor, isXrayConfig } from './formats.js';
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
    // ?node=ID → only that node's configs (the "Netherlands" link); ?source=nodes|local → either side only.
    const nodeId = q.node && /^\d+$/.test(q.node) ? Number(q.node) : undefined;
    const source = q.source === 'local' ? 'local' : q.source === 'nodes' ? 'nodes' : undefined;
    let entries = canConnect ? await core.configsFor(u.id, { protocol: proto, limit, nodeId, localOnly: source === 'local' }) : [];
    if (source === 'nodes') entries = entries.filter((e) => e.source);
    else if (source === 'local') entries = entries.filter((e) => !e.source);
    if (limit && entries.length > limit) entries = entries.slice(0, limit);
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
    // the v2ray-plugin, for example). User-Agent guessing must not silently empty it. Same for an explicit
    // ?format=: whoever named the format gets that format's full list (the Clash/sing-box renderers still
    // drop what they cannot express); UA tailoring is only for the smart, format-less subscription URL.
    if (single === null && !proto && !explicitFormat(q.format) && format !== 'html' && format !== 'json') entries = tailorFor(client, entries);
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
    foot: 'پشتیبانی هر کانفیگ به اپ انتخابی شما بستگی دارد. <bdi class="nw">XHTTP</bdi> در <bdi class="nw">sing-box</bdi> و <bdi class="nw">Clash</bdi> وجود ندارد.', lang: 'English', open: 'باز کردن در تلگرام', eyebrow: 'اشتراک', lede: 'وضعیت حساب، لینک اشتراک و کانفیگ‌های اختصاصی شما.', pick: 'انتخاب یکبار'
  },
  en: {
    usage: 'Used', remain: 'Remaining', expiry: 'Expires', updown: 'Upload / download', unlimited: 'Unlimited', days: 'days', fromFirst: 'days from first connection', note: 'Note',
    chart: 'Usage, last 14 days', tehran: 'Tehran time', sub: 'Subscription link', subHint: 'Add this link to your app and refresh the subscription to receive changes.',
    apps: 'Per-app formats', configs: 'Configs', copyAll: 'Copy all configs', items: 'items', copy: 'Copy', copied: '✓ Copied', none: 'No configs available (check the account status).',
    foot: 'Which configs work depends on your app. sing-box and Clash have no XHTTP.', lang: 'فارسی', open: 'Open in Telegram', eyebrow: 'Subscription', lede: 'Your account status, subscription link and configs.', pick: 'Pick once'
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
  // A link longer than a QR can hold simply gets no QR code; it must never take the whole public page
  // down with a 500. (`qrSvgOrNull` tries the lower error-correction level before giving up.)
  const svg = await qrSvgOrNull(text);
  if (!svg) return '';
  if (qrCache.size >= 4000) qrCache.delete(qrCache.keys().next().value!);
  qrCache.set(text, svg);
  return svg;
}

const ICON = {
  copy: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="3"/><path d="M5 15V6a3 3 0 0 1 3-3h9"/></svg>',
  qr: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></svg>',
  layers: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/></svg>'
};

const SUB_CSS = `
:root{--r-xs:6px;--r-sm:8px;--r-md:10px;--r-lg:12px;--r-xl:14px;--r-2xl:20px;--r-pill:999px;
--bg:8 9 11;--panel:14 16 19;--panel2:19 21 25;--field:11 13 15;--line:40 45 51;--line-soft:24 27 31;--line-strong:62 68 75;
--fg:240 243 246;--muted:145 153 162;--faint:112 120 129;--ac:57 255 136;--ac2:96 165 250;--ac3:167 139 250;
--ok:57 255 136;--warn:251 176 92;--bad:248 113 113;--on-ac:3 31 17;
--sheen:inset 0 1px 0 rgb(255 255 255/.045);color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:244 245 246;--panel:255 255 255;--panel2:247 248 249;--field:250 251 251;--line:222 225 228;--line-soft:235 237 239;--line-strong:199 203 207;--fg:17 19 23;--muted:108 114 122;--faint:148 154 161;--ac:0 138 74;--ac2:37 99 235;--ac3:124 58 237;--ok:0 138 74;--warn:173 103 0;--bad:200 30 40;--on-ac:255 255 255;--sheen:inset 0 1px 0 rgb(255 255 255/.9);color-scheme:light}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;background:rgb(var(--bg))}
body{margin:0;min-height:100vh;background:rgb(var(--bg));color:rgb(var(--fg));font-family:Vazirmatn,IRANSans,"IRANSansX","Segoe UI",Tahoma,system-ui,-apple-system,"Noto Sans Arabic",sans-serif;font-size:13.5px;line-height:1.75;overflow-wrap:break-word}
h1,h2,p{margin:0}
a{color:inherit;text-decoration:none}
button{font:inherit;color:inherit}
.nw{white-space:nowrap}
.n{font-variant-numeric:tabular-nums}
.mut{color:rgb(var(--muted))}

/* ---------- shell ---------- */
.page{max-width:1060px;margin:0 auto;padding:0 14px 36px}
@media(min-width:768px){.page{padding:0 22px 48px}}
.head{display:flex;flex-direction:column;padding:14px 0 13px;border-bottom:1px solid rgb(var(--line-soft));margin-bottom:12px}
.head-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:44px}
.head-main{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:2px}
.title{min-width:0;font-size:21px;line-height:1.4;font-weight:600;letter-spacing:-.01em;overflow-wrap:anywhere}
@media(min-width:768px){.title{font-size:22px}}
.lede{margin-top:3px;font-size:11.5px;line-height:1.8;color:rgb(var(--muted));max-width:58ch}

/* mono micro-key, the panel's section label */
.mk{flex:1 1 auto;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:9.5px;line-height:1.5;font-weight:500;letter-spacing:.1em;text-transform:uppercase;color:rgb(var(--muted)/.9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk.fix{flex:none}

/* ---------- badges ---------- */
.st{display:inline-flex;flex:none;align-items:center;gap:5px;border:1px solid rgb(var(--ok)/.3);background:rgb(var(--ok)/.1);color:rgb(var(--ok));border-radius:var(--r-pill);padding:2px 9px;font-size:10.5px;font-weight:500;line-height:1.6;white-space:nowrap}
.st i{width:5px;height:5px;border-radius:50%;background:currentColor}
.st.bad{border-color:rgb(var(--bad)/.3);background:rgb(var(--bad)/.1);color:rgb(var(--bad))}
.chip{display:inline-flex;align-items:center;border:1px solid rgb(var(--ac2)/.28);background:rgb(var(--ac2)/.1);color:rgb(var(--ac2));border-radius:var(--r-sm);padding:1px 6px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;line-height:1.7;letter-spacing:.04em;white-space:nowrap}

/* ---------- surfaces ---------- */
.board{border:1px solid rgb(var(--line-soft));border-radius:var(--r-xl);background:rgb(var(--panel));box-shadow:var(--sheen)}
.main{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;align-items:start}
@media(min-width:1000px){.main{grid-template-columns:minmax(0,1fr) 360px;grid-template-areas:"acct sub" "apps sub" "cfgs sub";column-gap:16px;row-gap:12px}.area-acct{grid-area:acct}.area-sub{grid-area:sub}.area-apps{grid-area:apps}.area-cfgs{grid-area:cfgs}.side{align-self:start;position:sticky;top:10px}}
.sec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:48px;padding:7px 8px;padding-inline-start:13px;border-bottom:1px solid rgb(var(--line-soft))}
.sec-title{display:flex;align-items:center;gap:8px;min-width:0;font-size:12.5px;font-weight:500;line-height:1.5}
.sec-title:before{content:"";flex:none;width:2px;height:10px;border-radius:var(--r-pill);background:rgb(var(--ac))}
.sec-title .cnt{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:9.5px;font-weight:400;letter-spacing:.08em;color:rgb(var(--muted));white-space:nowrap}
.sec-body{padding:12px 13px 14px}
.hint{font-size:11.5px;line-height:1.9;color:rgb(var(--muted))}

/* ---------- account ledger ---------- */
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
.stat{min-width:0;padding:11px 13px;border-bottom:1px solid rgb(var(--line-soft))}
.stat:nth-child(odd){border-inline-end:1px solid rgb(var(--line-soft))}
.stat:nth-last-child(-n+2){border-bottom:0}
.figure{display:flex;align-items:baseline;flex-wrap:wrap;gap:0 4px;min-width:0;margin-top:3px;font-size:17px;font-weight:600;line-height:1.5;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
@media(min-width:1000px){.figure{font-size:18px}}
.figure-sub{font-size:10.5px;font-weight:400;color:rgb(var(--muted))}
.usage{padding:10px 13px 12px;border-top:1px solid rgb(var(--line-soft))}
.usage-top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;color:rgb(var(--muted))}
.bar{height:5px;border-radius:var(--r-pill);background:rgb(var(--line));overflow:hidden}
.bar i{display:block;height:100%;border-radius:var(--r-pill);background:rgb(var(--ac))}
.chart-block{border-top:1px solid rgb(var(--line-soft))}
.chart{padding:8px 12px 6px}
.chart svg{display:block;width:100%;height:104px}
.chart .b{fill:rgb(var(--ac));opacity:.45}
.chart .b.now{opacity:.95}
.chart .b:hover{opacity:1}
.chart .axis{stroke:rgb(var(--line));stroke-width:1}

/* ---------- controls ---------- */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:0;min-height:44px;padding:0 12px;border:1px solid rgb(var(--line));border-radius:var(--r-md);background:rgb(var(--panel2));color:rgb(var(--fg));font-size:12.5px;font-weight:500;line-height:1.5;text-align:center;white-space:nowrap;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.btn:hover{border-color:rgb(var(--line-strong));background:rgb(var(--field))}
.btn:active{transform:translateY(.5px)}
.btn svg{width:16px;height:16px;flex:none;opacity:.75}
.btn-primary{background:rgb(var(--ac));border-color:transparent;color:rgb(var(--on-ac));font-weight:600}
.btn-primary:hover{background:rgb(var(--ac));filter:brightness(1.06)}
.btn-primary svg{opacity:.9}
.btn-ghost{background:transparent;border-color:rgb(var(--line)/.7);color:rgb(var(--muted))}
.btn-ghost:hover{background:rgb(var(--panel2));color:rgb(var(--fg))}
.btn-block{width:100%}
.btn-split{justify-content:space-between}
.lang{flex:none;min-width:44px;padding:0 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase}
.btn.ok:not(.btn-primary){border-color:rgb(var(--ok)/.5);color:rgb(var(--ok))}
.ib{display:grid;place-items:center;width:44px;height:44px;min-width:44px;padding:0;border:1px solid rgb(var(--line));border-radius:var(--r-md);background:transparent;color:rgb(var(--fg));cursor:pointer}
.ib:hover{background:rgb(var(--panel2))}
.ib svg{width:18px;height:18px}
.ib.ok{border-color:rgb(var(--ok)/.5);color:rgb(var(--ok))}

/* ---------- subscription ---------- */
.sub-body{padding:12px 13px 14px}
.qr-wrap{display:flex;justify-content:center;margin:10px 0 12px}
.qr{background:#fff;border:1px solid rgb(var(--line-soft));border-radius:var(--r-lg);padding:6px;line-height:0}
.qr svg{display:block;width:146px;height:146px}
.urls{display:flex;flex-direction:column;gap:6px}
.qrline{display:flex;margin-top:10px}
.qrline .btn{flex:1}

/* ---------- client apps ---------- */
.app-tools{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:10px}
.apps-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;margin-top:10px}
@media(min-width:620px){.apps-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.app{display:flex;flex-direction:column;gap:5px;min-width:0;padding:12px;border:1px solid rgb(var(--line-soft));border-radius:var(--r-xl);background:rgb(var(--panel));box-shadow:var(--sheen)}
.app.off{display:none}
.app-head{display:flex;align-items:center;gap:8px;min-width:0}
.app-name{min-width:0;font-size:13px;font-weight:600;line-height:1.5}
.app-fmt{margin-inline-start:auto;flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:9.5px;letter-spacing:.06em;color:rgb(var(--ac2));border:1px solid rgb(var(--ac2)/.28);background:rgb(var(--ac2)/.1);border-radius:var(--r-sm);padding:1px 5px;white-space:nowrap}
.app-sub{font-size:11.5px;line-height:1.8;color:rgb(var(--fg)/.86)}
.app-plat{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;letter-spacing:.04em;color:rgb(var(--muted))}
.app-note{font-size:10.5px;line-height:1.7;color:rgb(var(--warn))}
.app-act{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto;padding-top:8px}
.app-act .btn{flex:1 1 auto;padding:0 10px;font-size:11.5px}
.app-go,.app-manual{flex:1 1 100%}
.app-go{white-space:normal;height:auto;min-height:44px;padding:8px 10px}
.app-manual{display:flex;align-items:center;justify-content:center;min-height:44px;font-size:10.5px;color:rgb(var(--muted));border:1px dashed rgb(var(--line));border-radius:var(--r-md);margin-bottom:6px}
/* every card keeps three equal action slots, so the grid reads as a grid even when one app has no deep link */
.app-act .btn,.app-manual{flex:1 1 calc(50% - 3px)}
.app-act .app-go,.app-act .app-manual{flex:1 1 100%}

/* ---------- configs ---------- */
.cfg{display:flex;align-items:flex-start;gap:10px;padding:12px 13px;border-bottom:1px solid rgb(var(--line-soft))}
.cfg:last-child{border-bottom:0}
.cfg-main{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0}
.cfg-title{display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-size:12.5px;font-weight:600;line-height:1.6;text-align:start}
html[dir=rtl] .cfg-title,html[dir=rtl] .cfg-sub,html[dir=rtl] .cfg-link{text-align:right}
.flag{flex:none;width:20px;height:15px;border-radius:var(--r-xs);object-fit:cover;outline:1px solid rgb(var(--line))}
.dot{color:rgb(var(--muted))}
.cfg-sub{font-size:11px;line-height:1.7;color:rgb(var(--muted));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:start}
.cfg-link{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;line-height:1.7;color:rgb(var(--muted)/.75);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:start}
.pills{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.pill{display:inline-flex;align-items:center;min-height:44px;padding:0 10px;border:1px solid rgb(var(--line));border-radius:var(--r-sm);background:rgb(var(--panel2));color:rgb(var(--fg));font-size:10.5px;font-weight:500;line-height:1.4;white-space:nowrap}
.pill:hover{border-color:rgb(var(--ac)/.5);color:rgb(var(--ac))}
.cfg-act{display:flex;flex:none;gap:6px}
.qrd{position:relative}
.qrd summary{list-style:none}
.qrd summary::-webkit-details-marker{display:none}
.qrpop{position:absolute;top:50px;inset-inline-end:0;z-index:20;background:#fff;border:1px solid rgb(var(--line-soft));border-radius:var(--r-lg);padding:8px;box-shadow:0 28px 70px -24px rgb(0 0 0/.85),0 10px 28px -14px rgb(0 0 0/.65)}
.qrpop svg{display:block;width:196px;height:196px}

.notice-wrap{padding:0 13px 13px}
/* ---------- notices / footer ---------- */
.notice{margin-top:10px;padding:8px 11px;border:1px solid rgb(var(--line-soft));border-radius:var(--r-lg);background:rgb(var(--panel2));font-size:12px;line-height:1.8}
.notice b{font-weight:600}
.notice p{margin-top:2px;font-size:11.5px;color:rgb(var(--muted));white-space:pre-wrap}
.notice.bad{border-color:rgb(var(--bad)/.4);background:rgb(var(--bad)/.08)}
.notice.bad b{color:rgb(var(--bad))}
.foot{display:flex;flex-direction:column;align-items:center;gap:4px;margin-top:18px;padding-top:14px;border-top:1px solid rgb(var(--line-soft));text-align:center;font-size:11px;line-height:1.9;color:rgb(var(--muted))}
.foot .mk{flex:none;letter-spacing:.22em;color:rgb(var(--muted))}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;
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
  const bars = days.map((d, i) => `<rect class="b${i === 13 ? ' now' : ''}" x="${i * 22 + 3}" y="${(96 - (d.v / max) * 86).toFixed(1)}" width="14" height="${Math.max(2, (d.v / max) * 86).toFixed(1)}"><title>${d.day}: ${fmtB(d.v)}</title></rect>`).join('');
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
<div class="cfg-act"><button type="button" class="ib" data-copy="${esc(e.link)}" data-label="" aria-label="${t.copy}" title="${t.copy}">${ICON.copy}</button><details class="qrd"><summary class="ib" aria-label="QR">${ICON.qr}</summary><div class="qrpop">${qr}</div></details></div>
</div>`;
    })
  );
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
${deep ? `<a class="btn btn-primary app-go" href="${esc(deep)}" rel="noopener">${lang === 'fa' ? 'افزودن به' : 'Open in'} ${esc(c.name)}</a>` : `<span class="app-manual">${lang === 'fa' ? 'افزودن دستی از داخل برنامه' : 'Add manually inside the app'}</span>`}
<button type="button" class="btn" data-copy="${esc(target)}" data-label="${esc(c.name)}">${lang === 'fa' ? 'کپی لینک' : 'Copy link'}</button>
<a class="btn btn-ghost" href="${esc(c.download)}" target="_blank" rel="noopener">${lang === 'fa' ? 'دانلود' : 'Download'}</a>
</div></div>`;
  }).join('');
  const allLinks = entries.map((e) => e.link).join('\n');
  const otherLang = lang === 'fa' ? 'en' : 'fa';
  const expiry = u.expireAt ? `${Math.max(0, Math.ceil((u.expireAt - Date.now()) / 86_400_000))} ${t.days}` : u.startOnFirstUse && !u.activatedAt ? `${u.durationDays} ${t.fromFirst}` : t.unlimited;
  return `<!doctype html><html lang="${lang}" dir="${lang === 'fa' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark light"><meta name="theme-color" content="#08090b" media="(prefers-color-scheme: dark)"><meta name="theme-color" content="#f4f5f6" media="(prefers-color-scheme: light)"><title>${esc(u.username)} · ${esc(ctx.settings.general.instanceName)}</title>
<style>${SUB_CSS}</style></head><body><div class="page">
<header class="head">
<div class="head-row"><span class="mk">${esc(ctx.settings.general.instanceName)} · ${t.eyebrow}</span><a class="btn btn-ghost lang" href="?lang=${otherLang}">${t.lang}</a></div>
<div class="head-main"><h1 class="title">${esc(u.username)}</h1><span class="st ${ok ? '' : 'bad'}"><i></i>${esc(status)}</span></div>
<p class="lede">${t.lede}</p>
</header>
<main class="main">
<section class="board area-acct">
<div class="stats">
<div class="stat"><div class="mk fix">${t.usage}</div><div class="figure" dir="ltr"><span class="nw">${fmtB(u.used)}</span>${u.quotaBytes ? `<span class="figure-sub">/ ${fmtB(u.quotaBytes)}</span>` : ''}</div></div>
<div class="stat"><div class="mk fix">${t.remain}</div><div class="figure" dir="ltr"><span class="nw">${u.quotaBytes ? fmtB(Math.max(0, u.quotaBytes - u.used)) : '∞'}</span></div></div>
<div class="stat"><div class="mk fix">${t.expiry}</div><div class="figure">${esc(expiry)}</div></div>
<div class="stat"><div class="mk fix">${t.updown}</div><div class="figure" dir="ltr"><span class="nw">↑ ${fmtB(u.usedUp)}</span><span class="nw">↓ ${fmtB(u.usedDown)}</span></div></div>
</div>
${u.quotaBytes ? `<div class="usage"><div class="usage-top"><span>${t.remain} · <span dir="ltr">${fmtB(Math.max(0, u.quotaBytes - u.used))}</span></span><span dir="ltr" class="n">${pct.toFixed(0)}%</span></div><div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div></div>` : ''}
<div class="chart-block"><div class="sec-head"><h2 class="sec-title">${t.chart}</h2><span class="mk fix">${t.tehran}</span></div><div class="chart"><svg viewBox="0 0 310 100" preserveAspectRatio="none" role="img" aria-label="${t.chart}"><line class="axis" x1="0" y1="99" x2="310" y2="99"/>${bars}</svg></div></div>
${notices ? `<div class="notice-wrap">${notices}</div>` : ''}
</section>
<section class="board side area-sub">
<div class="sec-head"><h2 class="sec-title">${t.sub}</h2></div>
<div class="sub-body">
<p class="hint">${t.subHint}</p>
<div class="qr-wrap"><div class="qr">${qrSub}</div></div>
<div class="urls">${urls.map((x, i) => `<button type="button" class="btn btn-block btn-split${i === 0 ? ' btn-primary' : ''}" data-copy="${esc(x.url)}" data-label="${esc(x.name)}"><span class="nw">${esc(x.name)}</span>${ICON.copy}</button>`).join('')}</div>
</div>
</section>
<section class="board area-apps">
<div class="sec-head"><h2 class="sec-title">${lang === 'fa' ? 'افزودن به اپلیکیشن' : 'Add to an app'}</h2><span class="mk fix">${t.pick}</span></div>
<div class="sec-body">
<p class="hint">${lang === 'fa' ? 'دکمهٔ «افزودن» سابسکریپشن را با Deep Link رسمی همان برنامه باز می‌کند. اگر برنامه باز نشد، «کپی لینک» را بزن و داخل برنامه Import from URL/Clipboard.' : 'The Open button uses the app’s own documented deep link. If nothing opens, copy the link and use the app’s Import from URL/Clipboard.'}</p>
<div class="app-tools"><span class="mk fix">${lang === 'fa' ? 'پیشنهاد برای دستگاه تو' : 'Suggested for this device'}</span><span id="plat" class="chip">…</span><button class="btn btn-ghost" id="showall" type="button">${lang === 'fa' ? 'همهٔ برنامه‌ها' : 'All apps'}</button></div>
<div class="apps-grid" id="apps">${appCards}</div>
<div class="qrline">${qrSub ? `<a class="btn btn-ghost" download="subscription-qr.svg" href="${qrDownload}">${lang === 'fa' ? 'دانلود QR سابسکریپشن' : 'Download subscription QR'}</a>` : ''}</div>
</div>
</section>
<section class="board area-cfgs">
<div class="sec-head"><h2 class="sec-title">${t.configs}<span class="cnt">${entries.length} ${t.items}</span></h2>${entries.length ? `<button type="button" class="ib" data-copy="${esc(allLinks)}" data-label="" aria-label="${t.copyAll}" title="${t.copyAll}">${ICON.copy}</button>` : ''}</div>
${entries.length ? cfgs.join('') : `<div class="sec-body"><p class="hint">${t.none}</p></div>`}
</section>
</main>
<footer class="foot">${t.foot}<span class="mk">ARSHIA PANEL</span></footer>
</div><script src="../sub-assets/sub.js"></script></body></html>`;
}
