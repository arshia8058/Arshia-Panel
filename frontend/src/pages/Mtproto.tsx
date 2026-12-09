import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { get, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, Input, Loading, PageHeader, Textarea, Toggle, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa, ms } from '../lib/format';
import { CopyButton, QrButton, StatusLabel, UserStatus } from '../lib/common';
import type { Can } from '../App';

export function MtprotoPage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/mtproto', { interval: 15_000 });
  const [dcs, setDcs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adTag, setAdTag] = useState<string | null>(null);
  const toast = useToast();
  if (!d) return <Loading />;
  const me = d.middleProxy;
  const tagVal = adTag ?? d.settings.adTag ?? '';
  const tagOk = /^([0-9a-fA-F]{32})?$/.test(tagVal.trim());
  const meState: Record<string, string> = {
    off: L('خاموش (اتصال مستقیم به دیتاسنتر)', 'Off (direct to DC)'),
    no_config: L('پیکربندی میدل‌پروکسی هنوز دریافت نشده؛ فعلاً مستقیم', 'Middle-proxy config not fetched yet; direct for now'),
    connected: L('از طریق میدل‌پروکسی تلگرام (ME) وصل است', 'Connected via Telegram middle proxy (ME)'),
    fallback_direct: L('میدل‌پروکسی در دسترس نبود؛ بازگشت به اتصال مستقیم', 'Middle proxy unreachable; falling back to direct'),
    idle: L('آماده؛ هنوز اتصالی از میدل‌پروکسی نگذشته', 'Ready; no connection through the middle proxy yet')
  };
  const manage = can('protocols.manage');
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('پروکسی تلگرام (MTProto)', 'Telegram Proxy (MTProto)')} desc={L('پیاده‌سازی Node.js روی همان IP عمومی و پورت پنل (اتصال TCP خام و مستقیم). هر کاربر سکرت «dd» اختصاصی دارد و مستقیم به دیتاسنترهای تلگرام وصل می‌شود. Fake-TLS (ee) پیاده نشده؛ با تنظیم تگ تبلیغاتی، اتصال از میدل‌پروکسی تلگرام می‌گذرد.', 'Node.js implementation on the panel public IP and port (direct raw TCP). Each user has a private "dd" secret; traffic goes to Telegram DCs. Fake-TLS ("ee") is not implemented; with an ad tag set, traffic goes via Telegram middle proxies.')} actions={manage && <Button variant="primary" icon="play" loading={busy} onClick={async () => { setBusy(true); try { const r = await post<any>('/api/admin/protocols/test', { key: 'mtproto' }); toast(r.result.ok ? `resPQ ✓ ${ms(r.result.ms)}` : r.result.error, r.result.ok ? 'ok' : 'bad'); reload(); } finally { setBusy(false); } }}>{L('آزمون واقعی', 'Real test')}</Button>} />
      <div className="grid gap-3 md:grid-cols-4">
        <Card bodyClass="space-y-2"><div className="text-xs text-muted">{L('وضعیت', 'Status')}</div>{d.status && <StatusLabel label={d.status.label} />}</Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('دسترسی به DC تلگرام', 'Telegram DC reachable')}</div><Badge tone={d.dcReachable ? 'ok' : d.dcReachable === false ? 'bad' : 'default'}>{d.dcReachable === null ? '—' : d.dcReachable ? 'yes' : 'no'}</Badge></Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('اتصال‌ها (فعال / کل / ردشده)', 'Connections (active / total / rejected)')}</div><div className="ltr text-lg">{d.health.detail.split(' ')[0]} / {fa(d.totalConnections)} / {fa(d.rejected)}</div></Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('آخرین آزمون', 'Last test')}</div>{d.test ? <div className={d.test.ok ? 'text-ok' : 'text-bad'}>{d.test.ok ? `✓ ${ms(d.test.ms)}` : `✗ ${d.test.error}`} <span className="text-xs text-muted">{ago(d.test.at)}</span></div> : '—'}</Card>
      </div>
      {d.lastError && <div className="text-xs text-warn">{L('آخرین خطا', 'Last error')}: {d.lastError}</div>}
      <Card title={L('تنظیمات', 'Settings')}>
        <div className="space-y-3">
          <Toggle checked={d.settings.enabled} disabled={!manage} onChange={async (v) => { await put('/api/admin/mtproto/settings', { enabled: v }); reload(); }} label={L('فعال', 'Enabled')} />
          <div className="text-xs text-muted">{L('آدرس دیتاسنترها (JSON، شمارهٔ DC → IP)', 'DC addresses (JSON, DC id → IP)')}</div>
          <Textarea rows={4} className="ltr font-mono text-xs" disabled={!manage} value={dcs ?? JSON.stringify(d.settings.dcs, null, 1)} onChange={(e) => setDcs(e.target.value)} />
          {manage && dcs && <Button size="sm" onClick={async () => { try { await put('/api/admin/mtproto/settings', { dcs: JSON.parse(dcs) }); setDcs(null); reload(); toast(L('ذخیره شد', 'Saved')); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ذخیره', 'Save')}</Button>}
        </div>
      </Card>
      <Card title={L('کانال اسپانسر (تگ تبلیغاتی)', 'Sponsored channel (ad tag)')}>
        <div className="space-y-2">
          <div className="text-xs text-muted">{L('تگ ۳۲ کاراکتری هگز را از ‎@MTProxybot (دستور ‎/newproxy) بگیرید. خالی = خاموش. با تگ، اتصال‌ها از میدل‌پروکسی‌های تلگرام می‌گذرند و کانال فقط به کاربرانی که عضو آن نیستند نشان داده می‌شود. IP خروجی سرور باید همان IP ثبت‌شده در ربات باشد.', '32-hex tag from @MTProxybot (/newproxy). Empty = off. With a tag, connections go through Telegram middle proxies; the channel is shown only to users not already subscribed. The server egress IP must match the host registered with the bot.')}</div>
          <Input className="ltr font-mono text-xs" disabled={!manage} placeholder="0123456789abcdef0123456789abcdef" value={tagVal} onChange={(e) => setAdTag(e.target.value)} />
          {!tagOk && <div className="text-xs text-warn">{L('تگ باید دقیقاً ۳۲ کاراکتر هگز یا خالی باشد.', 'Tag must be exactly 32 hex characters or empty.')}</div>}
          {manage && adTag !== null && <Button size="sm" disabled={!tagOk} onClick={async () => { try { await put('/api/admin/mtproto/settings', { adTag: tagVal.trim() }); setAdTag(null); reload(); toast(L('ذخیره شد', 'Saved')); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ذخیره', 'Save')}</Button>}
          {me && <div className="text-xs space-y-1">
            <div><Badge tone={me.state === 'connected' ? 'ok' : me.state === 'off' || me.state === 'idle' ? 'default' : 'warn'}>{meState[me.state] ?? me.state}</Badge></div>
            {me.enabled && <div className="ltr text-muted">ME: {fa(me.active)} active / {fa(me.total)} total / {fa(me.fallbacks)} fallbacks · {L('میدل‌پروکسی‌ها', 'proxies')}: {fa(me.proxies)}</div>}
            {me.enabled && <div className="text-muted">{L('آخرین دریافت پیکربندی', 'Last config fetch')}: {me.configFetchedAt ? ago(me.configFetchedAt) : '—'}{me.configError ? ` · ${me.configError}` : ''}</div>}
            {me.enabled && me.lastError && <div className="text-warn">{L('آخرین خطای میدل‌پروکسی', 'Last middle-proxy error')}: {me.lastError}</div>}
          </div>}
        </div>
      </Card>
      <Card title={L('آدرس‌های قابل استفاده', 'Usable endpoints')}>
        {!d.endpoints.length ? <div className="text-xs text-warn">{L('هیچ سرور مستقیم (بدون TLS) با آدرس معتبر نیست.', 'No direct (non-TLS) server with an address.')}</div> : d.endpoints.map((e: any) => <div key={e.name} className="ltr text-sm">{e.name}: {e.address}:{e.port}</div>)}
      </Card>
      <Card title={L('کاربران MTProto', 'MTProto users')} bodyClass="p-0">
        {!d.users.length ? <EmptyState title={L('کاربری با دسترسی MTProto نیست', 'No users with MTProto access')} /> : d.users.map((u: any) => <MtUser key={u.id} u={u} />)}
      </Card>
    </div>
  );
}

function MtUser({ u }: { u: any }) {
  const [links, setLinks] = useState<any[] | null>(null);
  return (
    <div className="border-b border-line p-3 last:border-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="ltr font-medium">{u.username}</span>
        <UserStatus s={u.effectiveStatus} />
        <span className="text-xs text-muted">{fa(u.active)} {L('اتصال فعال', 'active conns')} · {fa(u.ips)} IP</span>
        <Button size="sm" variant="ghost" className="ms-auto" onClick={async () => { const r = await get<any>(`/api/admin/users/${u.id}/configs`); setLinks(r.items.filter((x: any) => x.protocol === 'mtproto')); }}>{L('نمایش لینک', 'Show links')}</Button>
      </div>
      {links && links.map((l, i) => (
        <div key={i} className="mt-2 flex flex-wrap items-center gap-2">
          <code className="ltr min-w-0 flex-1 truncate text-xs">{l.link}</code>
          <CopyButton text={l.link} label="tg://" />
          {l.extra?.tme && <CopyButton text={l.extra.tme} label="t.me" />}
          <QrButton text={l.extra?.tme ?? l.link} title={u.username} />
        </div>
      ))}
    </div>
  );
}
