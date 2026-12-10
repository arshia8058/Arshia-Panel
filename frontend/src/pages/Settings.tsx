import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put, withBase } from '../lib/api';
import { Badge, Button, Card, Field, Input, Loading, Modal, NumberInput, PageHeader, Select, Tabs, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, dateTime, fa } from '../lib/format';
import { UpdatePanel } from './UpdatePanel';
import type { Can } from '../App';

type Tab = 'general' | 'network' | 'security' | 'admins' | 'backup' | 'maintenance' | 'update';

export function SettingsPage({ can, onChanged }: { can: Can; onChanged: () => void }) {
  const [tab, setTab] = useState<Tab>('general');
  const items: Array<{ value: Tab; label: string }> = [
    { value: 'general', label: L('عمومی', 'General') },
    { value: 'network', label: L('شبکه و لینک‌ها', 'Network & links') },
    { value: 'security', label: L('امنیت حساب', 'Account security') },
    ...(can('admins.manage') ? [{ value: 'admins' as Tab, label: L('مدیران', 'Admins') }] : []),
    ...(can('backup.manage') ? [{ value: 'backup' as Tab, label: L('پشتیبان', 'Backup') }] : []),
    ...(can('system.manage') ? [{ value: 'maintenance' as Tab, label: L('نگهداری', 'Maintenance') }, { value: 'update' as Tab, label: L('به‌روزرسانی', 'Update') }] : [])
  ];
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('سیستم', 'System')} title={L('تنظیمات', 'Settings')} />
      <div className="overflow-x-auto"><Tabs value={tab} onChange={setTab} items={items} /></div>
      {tab === 'general' && <SectionForm section="general" can={can} onSaved={onChanged} fields={[['instanceName', L('نام پنل', 'Panel name'), 'text'], ['defaultLanguage', L('زبان پیش‌فرض', 'Default language'), ['fa', 'en']], ['sessionTtlHours', L('مدت نشست (ساعت)', 'Session lifetime (hours)'), 'number'], ['adminRateLimitPerMin', L('سقف درخواست API در دقیقه', 'Admin API requests/min per IP'), 'number'], ['eventRetentionDays', L('نگهداری رخدادها (روز)', 'Event retention (days)'), 'number'], ['trafficRetentionDays', L('نگهداری آمار ترافیک (روز)', 'Traffic retention (days)'), 'number'], ['connectionLimitDefaultEnabled', L('محدودیت اتصال برای کاربران جدید پیش‌فرض روشن باشد', 'Connection limit on by default for new users'), 'bool'], ['connectionLimitDefault', L('سقف اتصال هم‌زمان پیش‌فرض کاربران جدید (۰ = نامحدود)', 'Default simultaneous-connection limit for new users (0 = unlimited)'), 'number'], ['geoLookupEnabled', L('تشخیص ISP / ASN / کشور IP کاربران (کش محلی)', 'Detect ISP / ASN / country of user IPs (local cache)'), 'bool'], ['connectionHistoryDays', L('نگهداری تاریخچهٔ اتصال (روز)', 'Connection history retention (days)'), 'number']]} />}
      {tab === 'network' && <SectionForm section="network" can={can} fields={[['publicDomain', L('دامنهٔ HTTPS (Altare: Network → Domains → HTTPS، مثل panel.example.com) — پنل، لینک اشتراک و کانفیگ‌های WS/HU روی https و پورت ۴۴۳', 'HTTPS name (Altare: Network → Domains → HTTPS, e.g. panel.example.com) — panel, subscription and WS/HU configs on https :443'), 'text'], ['xhttpOnEdge', L('XHTTP روی دامنهٔ HTTPS (HTTP/2 + packet-up، پیش‌فرض روشن؛ XHTTP همیشه روی IP:پورت مستقیم هم هست)', 'XHTTP on HTTPS domain (HTTP/2 + packet-up, default on; XHTTP is always on direct IP:port too)'), 'bool'], ['directDomain', L('نام مستقیم (رکورد A، مثل direct.example.com؛ در Altare: <name>.go.tryaltare.ai) — به جای IP برای کانفیگ‌های مستقیم و پروکسی تلگرام', 'Direct name (A record, e.g. direct.example.com; on Altare: <name>.go.tryaltare.ai) — used instead of the IP for direct configs and the Telegram proxy'), 'text'], ['supportUrl', L('لینک پشتیبانی برای اپ‌ها (اختیاری)', 'Support link for client apps (optional)'), 'text'], ['linkHost', L('آدرس عمومی در لینک‌ها (خالی = تشخیص خودکار)', 'Public host in links (empty = auto)'), 'text'], ['linkPort', L('پورت عمومی (۰ = خودکار)', 'Public port (0 = auto)'), 'number'], ['linkTls', L('آدرس عمومی TLS دارد (پشت HTTPS)', 'Public address uses TLS (behind HTTPS)'), 'bool'], ['remarkPrefix', L('پیشوند نام کانفیگ', 'Config name prefix'), 'text'], ['remarkFlag', L('پرچم کشور سرور در ابتدای نام کانفیگ (از روی IP سرور)', 'Server country flag at the start of config names (from the server IP)'), 'bool'], ['smartOrder', L('اتصال هوشمند: مرتب‌سازی کانفیگ‌های اشتراک بر اساس امتیاز بنچمارک (پیش‌فرض خاموش)', 'Smart Connection: order subscription configs by benchmark score (default off)'), 'bool'], ['benchTarget', L('هدف بنچمارک (خالی = https://speed.cloudflare.com)', 'Benchmark target (empty = https://speed.cloudflare.com)'), 'text'], ['subUpdateHours', L('بازهٔ به‌روزرسانی اشتراک در اپ (ساعت)', 'Client refresh interval (hours)'), 'number'], ['fragmentPackets', L('Fragment: بسته‌ها (packets)', 'Fragment packets'), 'text'], ['fragmentLength', L('Fragment: طول (length)', 'Fragment length'), 'text'], ['fragmentInterval', L('Fragment: فاصله (interval)', 'Fragment interval'), 'text']]} />}
      {tab === 'security' && <Security />}
      {tab === 'admins' && <Admins />}
      {tab === 'backup' && <Backup />}
      {tab === 'maintenance' && <Maintenance />}
      {tab === 'update' && <UpdatePanel />}
    </div>
  );
}

function SectionForm({ section, fields, can, onSaved }: { section: string; fields: Array<[string, string, string | string[]]>; can: Can; onSaved?: () => void }) {
  const { data, reload } = useApi<any>('/api/admin/settings');
  const [patch, setPatch] = useState<Record<string, unknown>>({});
  const toast = useToast();
  if (!data) return <Loading />;
  const cur = { ...data[section], ...patch };
  const ro = !can('settings.write');
  return (
    <Card>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(([k, label, type]) => (
          <Field key={k} label={label}>
            {Array.isArray(type) ? <Select disabled={ro} value={String(cur[k])} onChange={(e) => setPatch({ ...patch, [k]: e.target.value })}>{type.map((o) => <option key={o}>{o}</option>)}</Select>
              : type === 'bool' ? <Toggle disabled={ro} checked={!!cur[k]} onChange={(v) => setPatch({ ...patch, [k]: v })} />
              : type === 'number' ? <NumberInput value={cur[k] as number} onChange={(v) => setPatch({ ...patch, [k]: v ?? 0 })} />
              : <Input disabled={ro} className="ltr" value={String(cur[k] ?? '')} onChange={(e) => setPatch({ ...patch, [k]: e.target.value })} />}
          </Field>
        ))}
      </div>
      {!ro && <div className="mt-4"><Button variant="primary" disabled={!Object.keys(patch).length} onClick={async () => { try { await put(`/api/admin/settings/${section}`, patch); setPatch({}); reload(); onSaved?.(); toast(L('ذخیره شد', 'Saved')); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ذخیره', 'Save')}</Button></div>}
    </Card>
  );
}

/**
 * Raw VLESS + TLS: the panel terminates TLS itself with this certificate (no HTTPS edge needed). The key is
 * written to <data>/tls with 0600 and never returned by the API; the SNI must be covered by the certificate.
 */
function DirectTlsCard({ canManage }: { canManage: boolean }) {
  const { data, reload } = useApi<any>('/api/admin/system/direct-tls');
  const [form, setForm] = useState({ sni: '', certPem: '', keyPem: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await post('/api/admin/system/direct-tls', form);
      toast(L('گواهی ذخیره شد؛ VLESS TCP-TLS فعال است', 'Certificate saved; VLESS TCP-TLS is enabled'));
      setForm({ sni: '', certPem: '', keyPem: '' });
      reload();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const clear = async () => {
    setBusy(true); setErr(null);
    try { await del('/api/admin/system/direct-tls'); toast(L('حذف شد', 'Removed')); reload(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card
      title={L('VLESS خام + TLS (گواهی خود پنل)', 'Raw VLESS + TLS (panel certificate)')}
      className="lg:col-span-2"
      action={data?.enabled ? <Badge tone="ok">{L('فعال', 'enabled')}</Badge> : <Badge>{L('غیرفعال', 'disabled')}</Badge>}
    >
      <p className="mb-3 text-xs text-muted">
        {L('Xray خودش TLS را روی همان پورت پنل پایان می‌دهد و کانفیگ با SNI مسیریابی می‌شود؛ نیازی به لبهٔ HTTPS نیست. گواهی باید برای همین نام معتبر باشد (Let’s Encrypt یا گواهی خودامضا). با گواهی خودامضا کلاینت باید «allow insecure» یا پین اثر انگشت را روشن کند.',
           'Xray terminates TLS itself on the panel port and the ClientHello is routed by SNI — no HTTPS edge involved. The certificate must be valid for this name (Let’s Encrypt or self-signed). With a self-signed certificate the client must allow insecure / pin the fingerprint.')}
      </p>
      {data?.enabled && (
        <div className="mb-3 space-y-1 text-xs">
          <div className="ltr">SNI: <code>{data.sni}</code></div>
          <div className="ltr text-muted">{L('انقضا', 'expires')}: {data.notAfter ?? '—'}</div>
        </div>
      )}
      {canManage && (
        <div className="space-y-2">
          <Field label="SNI"><Input className="ltr" placeholder="panel.example.com" value={form.sni} onChange={(e) => setForm({ ...form, sni: e.target.value })} /></Field>
          <Field label={L('گواهی (PEM)', 'Certificate (PEM)')}><Textarea rows={3} className="ltr" placeholder="-----BEGIN CERTIFICATE-----" value={form.certPem} onChange={(e) => setForm({ ...form, certPem: e.target.value })} /></Field>
          <Field label={L('کلید خصوصی (PEM، بدون رمز)', 'Private key (PEM, unencrypted)')}><Textarea rows={3} className="ltr" placeholder="-----BEGIN PRIVATE KEY-----" value={form.keyPem} onChange={(e) => setForm({ ...form, keyPem: e.target.value })} /></Field>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={busy} disabled={!form.sni.trim() || !form.certPem.trim() || !form.keyPem.trim()} onClick={save}>{data?.enabled ? L('جایگزینی گواهی', 'Replace certificate') : L('فعال‌سازی', 'Enable')}</Button>
            {data?.enabled && <Button variant="danger" loading={busy} onClick={clear}>{L('حذف و غیرفعال‌سازی', 'Remove & disable')}</Button>}
          </div>
          {err && <div className="text-xs text-bad">{err}</div>}
        </div>
      )}
    </Card>
  );
}

function Security() {
  const me = useApi<any>('/api/auth/me');
  const sessions = useApi<any>('/api/auth/sessions');
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '' });
  const [tfa, setTfa] = useState<any>(null);
  const [code, setCode] = useState('');
  const toast = useToast();
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast(ok); me.reload(); sessions.reload(); } catch (e) { toast((e as Error).message, 'bad'); } };
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={L('تغییر رمز عبور', 'Change password')}>
        <div className="space-y-3">
          <Field label={L('رمز فعلی', 'Current password')}><Input type="password" className="ltr" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} /></Field>
          <Field label={L('رمز جدید', 'New password')}><Input type="password" className="ltr" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} /></Field>
          <Button variant="primary" onClick={() => run(() => post('/api/auth/password', pw), L('رمز تغییر کرد؛ نشست‌های دیگر بسته شدند', 'Password changed; other sessions revoked'))}>{L('تغییر رمز', 'Change')}</Button>
        </div>
      </Card>
      <Card title={L('تأیید دومرحله‌ای (TOTP)', 'Two-factor authentication (TOTP)')}>
        {!me.data ? <Loading /> : me.data.totpEnabled ? (
          <div className="space-y-3"><Badge tone="ok">{L('فعال', 'Enabled')}</Badge><Field label={L('برای غیرفعال‌کردن رمز را وارد کنید', 'Password to disable')}><Input type="password" className="ltr" value={code} onChange={(e) => setCode(e.target.value)} /></Field><Button variant="danger" onClick={() => run(() => post('/api/auth/2fa/disable', { password: code }), L('غیرفعال شد', 'Disabled'))}>{L('غیرفعال‌سازی', 'Disable')}</Button></div>
        ) : tfa ? (
          <div className="space-y-3">
            <div className="mx-auto w-48 rounded-xl bg-white p-2 [&_svg]:h-auto [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: tfa.qr }} />
            <code className="ltr block break-all text-center text-xs">{tfa.secret}</code>
            <Field label={L('کد ۶ رقمی اپ', '6-digit code from the app')}><Input className="ltr" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
            <Button variant="primary" onClick={() => run(async () => { await post('/api/auth/2fa/enable', { code }); setTfa(null); setCode(''); }, L('فعال شد', 'Enabled'))}>{L('تأیید و فعال‌سازی', 'Verify & enable')}</Button>
          </div>
        ) : <Button onClick={async () => setTfa(await post('/api/auth/2fa/setup'))}>{L('راه‌اندازی 2FA', 'Set up 2FA')}</Button>}
      </Card>
      <DirectTlsCard canManage={me.data?.role === 'owner'} />
      <Card title={L('نشست‌های فعال', 'Active sessions')} className="lg:col-span-2" action={<Button size="sm" onClick={() => run(() => post('/api/auth/sessions/revoke-others'), L('بسته شد', 'Revoked'))}>{L('بستن بقیه', 'Revoke others')}</Button>}>
        {sessions.data?.items.map((s: any) => (
          <div key={s.id} className="ltr flex flex-wrap items-center gap-2 border-b border-line py-2 text-xs last:border-0">
            <span>{s.ip}</span><span className="min-w-0 flex-1 truncate text-muted">{s.userAgent}</span><span className="text-muted">{ago(s.lastSeenAt)}</span>
            {s.id === sessions.data.current ? <Badge tone="ok">{L('این نشست', 'current')}</Badge> : <Button size="sm" variant="ghost" onClick={() => run(() => post('/api/auth/sessions/revoke', { id: s.id }), 'OK')}>{L('بستن', 'Revoke')}</Button>}
          </div>
        ))}
      </Card>
    </div>
  );
}

function Admins() {
  const { data, reload } = useApi<any>('/api/admin/admins');
  const [add, setAdd] = useState<any>(null);
  const toast = useToast();
  const confirm = useConfirm();
  if (!data) return <Loading />;
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); reload(); } catch (e) { toast((e as Error).message, 'bad'); } };
  return (
    <Card title={L('مدیران و نقش‌ها', 'Admins & roles')}      action={<div className="flex gap-2"><Button size="sm" variant="ghost" icon="refresh" onClick={() => act(async () => { const r = await post<any>('/api/admin/config-recount'); toast(`${fa(r.configs)} ${L('کانفیگ بازشماری شد', 'configs recounted')}`); })}>{L('بازشماری سهمیه', 'Recount quotas')}</Button><Button size="sm" icon="plus" onClick={() => setAdd({ username: '', password: '', role: 'operator', configLimit: 10 })}>{L('مدیر جدید', 'New admin')}</Button></div>}>
      <p className="mb-2 text-xs text-muted">{L('owner: همه‌چیز · admin: همه‌چیز جز مدیریت مدیران · operator: کاربران، اشتراک‌ها و کانفیگ‌ها · viewer: فقط مشاهده. سهمیهٔ کانفیگ را فقط owner تعیین می‌کند و اپراتور نمی‌تواند آن را تغییر دهد.', 'owner: everything · admin: all but admin management · operator: users, subscriptions, configs · viewer: read-only. The config quota is set by the owner only; an operator cannot change it.')}</p>
      {data.items.map((a: any) => (
        <div key={a.id} className="flex flex-wrap items-center gap-2 border-b border-line py-2 text-sm last:border-0">
          <span className="ltr font-medium">{a.username}</span>
          {a.totpEnabled && <Badge tone="ok">2FA</Badge>}
          {a.disabled && <Badge tone="bad">{L('غیرفعال', 'disabled')}</Badge>}
          <Badge tone={a.role !== 'owner' && a.configLimit >= 0 && a.configUsed >= a.configLimit ? 'bad' : 'default'}>
            {L('کانفیگ', 'configs')}: {a.role === 'owner' || a.configLimit < 0 ? L('نامحدود', 'unlimited') : `${fa(a.configUsed)} / ${fa(a.configLimit)}`}
          </Badge>
          {a.role !== 'owner' && a.configLimit > 0 && (
            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-panel2"><div className={`h-full ${a.configUsed >= a.configLimit ? 'bg-bad' : 'bg-accent'}`} style={{ width: `${Math.min(100, (a.configUsed / a.configLimit) * 100)}%` }} /></div>
          )}
          <span className="text-xs text-muted">{L('آخرین ورود', 'last login')}: {ago(a.lastLoginAt)}</span>
          <Select className="ms-auto w-32" value={a.role} onChange={(e) => act(() => put(`/api/admin/admins/${a.id}`, { role: e.target.value }))}>{data.roles.map((r: string) => <option key={r}>{r}</option>)}</Select>
          {a.role !== 'owner' && (
            <Button size="sm" variant="ghost" onClick={() => { const v = prompt(L('سقف کانفیگ (-1 = نامحدود)', 'Config limit (-1 = unlimited)'), String(a.configLimit)); if (v !== null && v !== '') act(() => put(`/api/admin/admins/${a.id}`, { configLimit: Number(v) })); }}>{L('سقف', 'Limit')}</Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => act(() => put(`/api/admin/admins/${a.id}`, { disabled: !a.disabled }))}>{a.disabled ? L('فعال', 'Enable') : L('غیرفعال', 'Disable')}</Button>
          <Button size="sm" variant="ghost" onClick={() => { const p = prompt(L('رمز جدید', 'New password')); if (p) act(() => put(`/api/admin/admins/${a.id}`, { password: p })); }}>{L('رمز جدید', 'Reset password')}</Button>
          <Button size="sm" variant="ghost" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف مدیر', 'Delete admin'), message: a.username, danger: true })) act(() => del(`/api/admin/admins/${a.id}`)); }} />
        </div>
      ))}
      {add && (
        <Modal open onClose={() => setAdd(null)} title={L('مدیر جدید', 'New admin')} footer={<Button variant="primary" onClick={() => act(async () => { await post('/api/admin/admins', add); setAdd(null); })}>{L('ساخت', 'Create')}</Button>}>
          <div className="space-y-3">
            <Field label={L('نام کاربری', 'Username')}><Input className="ltr" value={add.username} onChange={(e) => setAdd({ ...add, username: e.target.value })} /></Field>
            <Field label={L('رمز', 'Password')}><Input type="password" className="ltr" value={add.password} onChange={(e) => setAdd({ ...add, password: e.target.value })} /></Field>
            <Field label={L('نقش', 'Role')}><Select value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value })}>{data.roles.map((r: string) => <option key={r}>{r}</option>)}</Select></Field>
            {add.role !== 'owner' && add.role !== 'viewer' && (
              <Field label={L('سقف کانفیگ', 'Config limit')} hint={L('-1 = نامحدود (فقط با انتخاب صریح شما). مصرف بر اساس کانفیگ‌های واقعی است، نه تعداد کاربران.', '-1 = unlimited (only by your explicit choice). Usage counts real configs, not users.')}>
                <NumberInput value={add.configLimit} onChange={(v) => setAdd({ ...add, configLimit: v ?? 0 })} min={-1} />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </Card>
  );
}

function Backup() {
  const snaps = useApi<any>('/api/admin/backup/snapshots');
  const [imp, setImp] = useState<{ file: any; preview: any } | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={L('پشتیبان کاربران (JSON)', 'Users backup (JSON)')}>
        <p className="mb-3 text-xs text-muted">{L('شامل اطلاعات دسترسی کاربران است؛ فایل را خصوصی نگه دارید. در بازیابی، کاربران موجود بدون تأیید شما جایگزین نمی‌شوند.', 'Contains user credentials — keep it private. On restore, existing users are never replaced without your choice.')}</p>
        <div className="flex flex-wrap gap-2">
          <a className="inline-flex h-10 items-center gap-2 rounded-xl border border-line bg-panel2 px-3.5 text-sm" href={withBase('/api/admin/backup/users')}>{L('دریافت فایل', 'Download')}</a>
          <label className="inline-flex h-10 cursor-pointer items-center rounded-xl border border-line bg-panel2 px-3.5 text-sm">{L('بازیابی از فایل…', 'Restore from file…')}<input type="file" accept="application/json" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; try { const file = JSON.parse(await f.text()); setImp({ file, preview: await post('/api/admin/backup/users/preview', file) }); } catch (err) { toast((err as Error).message, 'bad'); } e.target.value = ''; }} /></label>
        </div>
      </Card>
      <Card title={L('نسخه‌های کامل دیتابیس', 'Full database snapshots')} action={<Button size="sm" icon="plus" onClick={async () => { await post('/api/admin/backup/snapshots', {}); snaps.reload(); toast(L('ساخته شد', 'Created')); }}>{L('ساخت نسخه', 'Create snapshot')}</Button>}>
        <p className="mb-2 text-xs text-muted">{L('کلید رمزگذاری (data/secret.key) را هم جداگانه نگه دارید؛ بدون آن اطلاعات رمزگذاری‌شده روی سرور دیگر قابل خواندن نیست.', 'Also keep data/secret.key; without it the encrypted fields cannot be read on another server.')}</p>
        {snaps.data?.items.map((s: any) => (
          <div key={s.id} className="flex flex-wrap items-center gap-2 border-b border-line py-2 text-xs last:border-0">
            <span className="ltr min-w-0 flex-1 truncate">{s.file}</span><span className="text-muted">{bytes(s.size)} · {dateTime(s.ts)}</span>
            {s.exists && <a className="text-accent" href={withBase(`/api/admin/backup/snapshots/${s.id}/download`)}>{L('دریافت', 'Download')}</a>}
            {s.exists && <Button size="sm" variant="ghost" onClick={async () => { if (await confirm({ title: L('بازیابی دیتابیس', 'Restore database'), message: L('دیتابیس فعلی با این نسخه جایگزین می‌شود (نسخهٔ فعلی به‌صورت pre-restore نگه داشته می‌شود) و برنامه دوباره راه‌اندازی می‌شود.', 'The current database will be replaced (kept as .pre-restore) and the app restarts.'), danger: true })) { const r = await post<any>(`/api/admin/backup/snapshots/${s.id}/restore`, { confirm: true }); toast(r.restart); } }}>{L('بازیابی', 'Restore')}</Button>}
            <Button size="sm" variant="ghost" icon="trash" onClick={async () => { await del(`/api/admin/backup/snapshots/${s.id}`); snaps.reload(); }} />
          </div>
        ))}
      </Card>
      {imp && (
        <Modal open onClose={() => setImp(null)} title={L('پیش‌نمایش بازیابی', 'Restore preview')} footer={<><Button variant="primary" onClick={async () => { const r = await post<any>('/api/admin/backup/users/import', { backup: imp.file, mode: 'merge', confirm: true }); toast(`+${r.added} · ${r.skipped} skipped`); setImp(null); }}>{L('ادغام (فقط کاربران جدید)', 'Merge (new users only)')}</Button><Button variant="danger" onClick={async () => { const r = await post<any>('/api/admin/backup/users/import', { backup: imp.file, mode: 'overwrite', confirm: true }); toast(`+${r.added} · ${r.replaced} replaced`); setImp(null); }}>{L('جایگزینی تکراری‌ها', 'Also replace duplicates')}</Button></>}>
          <div className="space-y-2 text-sm">
            <div>{L('کل', 'Total')}: {imp.preview.total} · {L('جدید', 'new')}: {imp.preview.new.length} · {L('تکراری', 'duplicates')}: {imp.preview.duplicates.length} · {L('نامعتبر', 'invalid')}: {imp.preview.invalid.length}</div>
            {!!imp.preview.duplicates.length && <div className="ltr text-xs text-muted">{imp.preview.duplicates.map((d: any) => `${d.username}${d.sameCredentials ? ' (same creds)' : ''}`).join(', ')}</div>}
          </div>
        </Modal>
      )}
    </div>
  );
}

function Maintenance() {
  const [out, setOut] = useState<string>('');
  const run = async (op: string) => setOut(JSON.stringify((await post<any>(`/api/admin/maintenance/${op}`)).result, null, 1));
  return (
    <Card title={L('نگهداری دیتابیس', 'Database maintenance')}>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => run('integrity')}>{L('بررسی سلامت', 'Integrity check')}</Button>
        <Button onClick={() => run('prune')}>{L('پاک‌سازی سوابق قدیمی', 'Prune old records')}</Button>
        <Button onClick={() => run('vacuum')}>VACUUM</Button>
      </div>
      {out && <pre className="ltr mt-3 max-h-60 overflow-auto rounded-lg bg-panel2 p-2 text-xs">{out}</pre>}
    </Card>
  );
}
