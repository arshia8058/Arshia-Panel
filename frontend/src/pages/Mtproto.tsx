import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { get, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, Input, Loading, PageHeader, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa, ms } from '../lib/format';
import { CopyButton, QrButton, StatusLabel, UserStatus } from '../lib/common';
import type { Can } from '../App';

/** Uptime as "2h 14m" — measured from the adapter's start, never estimated. */
function fmtUptime(msValue: number): string {
  const total = Math.max(0, Math.floor(msValue / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${total % 60}s`;
}

export function MtprotoPage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/mtproto', { interval: 15_000 });
  const [dcs, setDcs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [adTag, setAdTag] = useState('');
  const [channel, setChannel] = useState('');
  const [savingTag, setSavingTag] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; stages: Array<{ name: string; ok: boolean; detail: string }>; egressIp: string | null } | null>(null);
  const [checking, setChecking] = useState(false);
  const [switching, setSwitching] = useState(false);
  const toast = useToast();
  const confirm = useConfirm();
  if (!d) return <Loading />;
  const me = d.middleProxy;
  const storedTag: string = d.settings.adTag ?? '';
  const hasTag = /^[0-9a-f]{32}$/i.test(storedTag.trim());
  const tagOn = d.settings.adTagEnabled !== false;
  const active = hasTag && tagOn;
  const tagVal = adTag;
  const tagOk = /^[0-9a-fA-F]{32}$/.test(tagVal.trim());
  const openEditor = () => {
    setAdTag(storedTag);
    setChannel(d.settings.adTagChannel ?? '');
    setEditing(true);
  };
  const closeEditor = () => {
    setEditing(false);
    setAdTag('');
    setChannel('');
  };
  const saveTag = async () => {
    setSavingTag(true);
    try {
      await put('/api/admin/mtproto/settings', { adTag: tagVal.trim().toLowerCase(), adTagChannel: channel.trim() });
      closeEditor();
      reload();
      toast(L('کانال اسپانسر ذخیره شد', 'Sponsored channel saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setSavingTag(false);
    }
  };
  const setTagOn = async (v: boolean) => {
    setSwitching(true);
    try {
      await put('/api/admin/mtproto/settings', { adTagEnabled: v });
      reload();
      toast(v ? L('کانال اسپانسر فعال شد', 'Sponsored channel enabled') : L('کانال اسپانسر غیرفعال شد', 'Sponsored channel disabled'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setSwitching(false);
    }
  };
  const deleteTag = async () => {
    const ok = await confirm({
      title: L('حذف کانال اسپانسر', 'Delete sponsored channel'),
      message: L('تگ ذخیره‌شده و نام کانال پاک می‌شوند و اتصال‌ها دوباره مستقیم به دیتاسنتر تلگرام می‌روند. این کار قابل بازگشت نیست؛ تگ را باید دوباره از ‎@MTProxybot بگیرید.', 'The stored tag and channel name are removed and connections go direct to Telegram DCs again. This cannot be undone; you must get the tag from @MTProxybot again.'),
      danger: true
    });
    if (!ok) return;
    try {
      await put('/api/admin/mtproto/settings', { adTag: '', adTagChannel: '', adTagEnabled: true });
      closeEditor();
      reload();
      toast(L('کانال اسپانسر حذف شد', 'Sponsored channel deleted'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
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
      {d.stats && (
        <Card title={L('پایداری', 'Stability')}>
          <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs text-muted">{L('مدت فعالیت', 'Uptime')}</div>
              <div className="ltr text-lg">{fmtUptime(d.stats.uptimeMs)}</div>
            </div>
            <div>
              <div className="text-xs text-muted">{L('فعال / سقف', 'Active / peak')}</div>
              <div className="ltr text-lg">{fa(d.stats.active)} / {fa(d.stats.peak)}</div>
            </div>
            <div>
              <div className="text-xs text-muted">{L('بسته‌شده به‌خاطر سکوت', 'Closed for silence')}</div>
              <div className="ltr text-lg">{fa(d.stats.idleClosed)}</div>
              <div className="text-[11px] text-muted">{L('کلاینت رفته، نه اتصال سالم', 'a vanished client, not a live one')}</div>
            </div>
            <div>
              <div className="text-xs text-muted">{L('جای‌گیری نشست مرده', 'Dead sessions evicted')}</div>
              <div className="ltr text-lg">{fa(d.stats.staleEvicted)}</div>
              <div className="text-[11px] text-muted">{L('تا اتصال جدید کاربر رد نشود', 'so a live reconnect is never refused')}</div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11.5px] text-muted">
            <span>{L('آستانهٔ سکوت', 'Idle cutoff')}: <span className="ltr">{Math.round(d.stats.idleTimeoutMs / 1000)}s</span></span>
            <span>{L('مهلت جای‌گیری', 'Evict grace')}: <span className="ltr">{Math.round(d.stats.staleGraceMs / 1000)}s</span></span>
            <span>{L('ردشده به‌خاطر سقف دستگاه', 'Refused by device limit')}: <span className="ltr">{fa(d.stats.rejectedByLimit)}</span></span>
            <span>{L('بسته‌شدهٔ عادی', 'Ordinary closes')}: <span className="ltr">{fa(d.stats.ordinaryCloses)}</span></span>
          </div>
        </Card>
      )}
      {d.lastError && <div className="text-xs text-warn">{L('آخرین خطا', 'Last error')}: {d.lastError}</div>}
      <Card title={L('تنظیمات', 'Settings')}>
        <div className="space-y-3">
          <Toggle checked={d.settings.enabled} disabled={!manage} onChange={async (v) => { await put('/api/admin/mtproto/settings', { enabled: v }); reload(); }} label={L('فعال', 'Enabled')} />
          <div className="text-xs text-muted">{L('آدرس دیتاسنترها (JSON، شمارهٔ DC → IP)', 'DC addresses (JSON, DC id → IP)')}</div>
          <Textarea rows={4} className="ltr font-mono text-xs" disabled={!manage} value={dcs ?? JSON.stringify(d.settings.dcs, null, 1)} onChange={(e) => setDcs(e.target.value)} />
          {manage && dcs && <Button size="sm" onClick={async () => { try { await put('/api/admin/mtproto/settings', { dcs: JSON.parse(dcs) }); setDcs(null); reload(); toast(L('ذخیره شد', 'Saved')); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ذخیره', 'Save')}</Button>}
        </div>
      </Card>
      <Card
        title={L('کانال اسپانسر تلگرام (Telegram Sponsored Channel)', 'Telegram Sponsored Channel')}
        action={<Badge tone={active ? 'ok' : hasTag ? 'warn' : 'default'}>{active ? L('فعال', 'Enabled') : hasTag ? L('غیرفعال', 'Disabled') : L('تنظیم‌نشده', 'Not set')}</Badge>}
      >
        <div className="space-y-3">
          <div className="text-xs text-muted">{L('تگ ۳۲ کاراکتری هگز را از ‎@MTProxybot (دستور ‎/newproxy) بگیرید. با تگ فعال، اتصال‌ها از میدل‌پروکسی‌های تلگرام می‌گذرند و کانال فقط به کاربرانی که عضو آن نیستند نشان داده می‌شود. IP خروجی سرور باید همان IP ثبت‌شده در ربات باشد.', 'Get a 32-hex tag from @MTProxybot (/newproxy). With the tag on, connections go through Telegram middle proxies; the channel is shown only to users not already subscribed. The server egress IP must match the host registered with the bot.')}</div>
          {manage && !editing && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" icon="plus" variant={hasTag ? undefined : 'primary'} onClick={openEditor}>{hasTag ? L('ویرایش', 'Edit') : L('افزودن تگ', 'Add tag')}</Button>
              {hasTag && (
                <>
                  <div className="flex items-center gap-2 rounded-xl border border-line px-3 py-1.5">
                    <Toggle checked={tagOn} disabled={switching} onChange={(v) => void setTagOn(v)} label={L('فعال', 'On')} />
                  </div>
                  <Button size="sm" variant="danger" icon="trash" onClick={() => void deleteTag()}>{L('حذف', 'Delete')}</Button>
                </>
              )}
            </div>
          )}
          {!editing && (
            <div className="grid gap-2 rounded-xl border border-line/70 bg-panel2/40 p-3 text-xs sm:grid-cols-2">
              <div>
                <div className="text-muted">{L('تگ تبلیغاتی', 'Ad tag')}</div>
                <div className="ltr truncate font-mono">{hasTag ? storedTag : '—'}</div>
              </div>
              <div>
                <div className="text-muted">{L('نام کانال', 'Channel name')}</div>
                <div className="truncate">{d.settings.adTagChannel || '—'}</div>
              </div>
              <div>
                <div className="text-muted">{L('آخرین به‌روزرسانی', 'Last updated')}</div>
                <div>{d.settings.adTagUpdatedAt ? `${ago(d.settings.adTagUpdatedAt)} · ${new Date(d.settings.adTagUpdatedAt).toLocaleString()}` : '—'}</div>
              </div>
              <div>
                <div className="text-muted">{L('مسیر اتصال', 'Connection path')}</div>
                <div>{active ? L('از میدل‌پروکسی تلگرام (ME)', 'Through Telegram middle proxy (ME)') : L('مستقیم به دیتاسنتر تلگرام', 'Direct to Telegram DCs')}</div>
              </div>
            </div>
          )}
          {(editing || !hasTag) && manage && (
            <div className="space-y-2">
              <div className="text-xs text-muted">{L('تگ ۳۲ کاراکتری هگز', '32-hex ad tag')}</div>
              <Input className="ltr font-mono text-xs" placeholder="0123456789abcdef0123456789abcdef" value={tagVal} onChange={(e) => setAdTag(e.target.value)} />
              {!tagOk && <div className="text-xs text-warn">{L('تگ باید دقیقاً ۳۲ کاراکتر هگز باشد.', 'Tag must be exactly 32 hex characters.')}</div>}
              <div className="text-xs text-muted">{L('نام کانال (اختیاری، فقط برای نمایش در پنل)', 'Channel name (optional, shown in the panel only)')}</div>
              <Input className="text-xs" maxLength={64} value={channel} onChange={(e) => setChannel(e.target.value)} />
              <div className="flex gap-2">
                <Button size="sm" variant="primary" disabled={!tagOk} loading={savingTag} onClick={() => void saveTag()}>{L('ذخیره', 'Save')}</Button>
                {hasTag && <Button size="sm" variant="ghost" disabled={savingTag} onClick={closeEditor}>{L('انصراف', 'Cancel')}</Button>}
              </div>
            </div>
          )}
          {manage && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" icon="refresh" loading={checking} onClick={async () => {
                setChecking(true);
                try {
                  setCheck(await post('/api/admin/mtproto/sponsored-check', {}));
                  reload();
                } catch (e) {
                  toast((e as Error).message, 'bad');
                } finally {
                  setChecking(false);
                }
              }}>{L('بررسی کانال اسپانسری', 'Check sponsored channel')}</Button>
              <span className="text-xs text-muted">{L('تگ ← پیکربندی میدل‌پروکسی ← انتخاب سرور ← دست‌دادن (handshake) واقعی', 'tag → ME config → pick → real handshake')}</span>
            </div>
          )}
          {check && (
            <div className="space-y-1 rounded-xl border border-line/70 bg-panel2/40 p-3 text-xs">
              <div className={check.ok ? 'text-ok' : 'text-bad'}>{check.ok ? L('کانال اسپانسری از سمت پنل سالم است: میدل‌پروکسی تلگرام نشست را پذیرفت.', 'The sponsored path works: Telegram’s middle proxy accepted the session.') : L('یک مرحله شکست خورد؛ جزئیات پایین.', 'A stage failed; details below.')}</div>
              {check.stages.map((st) => (
                <div key={st.name} className="flex gap-2">
                  <Badge tone={st.ok ? 'ok' : 'bad'} className="shrink-0">{st.name}</Badge>
                  <span className="ltr min-w-0 flex-1 break-words text-muted">{st.detail}</span>
                </div>
              ))}
              {check.egressIp ? <div className="text-muted">{L('IP خروجی استفاده‌شده', 'Egress IP used')}: <span className="ltr">{check.egressIp}</span></div> : null}
            </div>
          )}
          <details className="rounded-xl border border-line/70 bg-panel2/40 p-3 text-xs">
            <summary className="cursor-pointer font-medium">{L('راهنمای راه‌اندازی (۴ مرحله)', 'Setup guide (4 steps)')}</summary>
            <ol className="mt-2 list-decimal space-y-1 ps-5 text-muted">
              <li>{L('در ‎@MTProxybot دستور ‎/newproxy را بزنید و IP و پورت همین سرور را ثبت کنید؛ ربات یک secret می‌دهد (آن را در این کارت وارد نکنید).', 'In @MTProxybot run /newproxy and register this server’s IP and port; the bot returns a secret (do NOT paste it here).')}</li>
              <li>{L('همان پروکسی را در ربات برای کانال تبلیغاتی ثبت کنید؛ ربات یک «tag» ۳۲ کاراکتری هگز می‌دهد. برای هر تغییر کانال، تگ عوض می‌شود.', 'Register that proxy for your channel in the bot; it returns a 32-hex “tag”. The tag changes whenever the channel changes.')}</li>
              <li>{L('تگ را اینجا ذخیره کنید و «بررسی کانال اسپانسری» را بزنید؛ باید همهٔ مراحل سبز و وضعیت «متصل» شود.', 'Save the tag and press “Check sponsored channel”; every stage must be green and the state “connected”.')}</li>
              <li>{L('با تلگرام یک کاربر تازه (که عضو کانال نیست) تست کنید؛ کانال فقط به کسانی که عضو نیستند نشان داده می‌شود و ممکن است تا چند ساعت کش شود.', 'Test with a Telegram account that is not a member; the channel is only shown to non-members and can be cached for hours.')}</li>
            </ol>
            <div className="mt-2 text-muted">{L('اگر مرحلهٔ fetch شکست خورد یعنی سرور به core.telegram.org دسترسی ندارد؛ اگر handshake شکست خورد یعنی IP خروجی با IP ثبت‌شده در ربات یکی نیست (NAT) یا secret کهنه است.', 'A failed “fetch” means the server cannot reach core.telegram.org; a failed “handshake” means the egress IP differs from the one registered with the bot (NAT) or the cached secret is stale.')}</div>
          </details>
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
