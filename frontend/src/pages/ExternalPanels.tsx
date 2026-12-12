import { useEffect, useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, get, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, PageHeader, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa } from '../lib/format';
import type { Can } from '../App';

const tone = (s: string) => (s === 'ONLINE' ? 'ok' : s === 'AUTH_ERROR' ? 'bad' : s === 'DEGRADED' || s === 'SYNC_ERROR' ? 'warn' : 'default');

export function ExternalPanelsPage({ can }: { can: Can }) {
  const { data, reload } = useApi<any>('/api/admin/external-panels', { interval: 30_000 });
  const [busy, setBusy] = useState<number | 'new' | null>(null);
  const [form, setForm] = useState<any | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [users, setUsers] = useState<any | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  const manage = can('protocols.manage');
  if (!data) return <Loading />;

  const items: any[] = data.items ?? [];
  const save = async () => {
    if (!form) return;
    setBusy('new');
    try {
      if (form.id) await put(`/api/admin/external-panels/${form.id}`, { name: form.name, url: form.url, enabled: form.enabled, ...(form.username ? { username: form.username } : {}), ...(form.password ? { password: form.password } : {}) });
      else await post('/api/admin/external-panels', { name: form.name, url: form.url, username: form.username, password: form.password });
      toast(L('ذخیره شد', 'Saved'));
      setForm(null);
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(null); }
  };
  const test = async (p: any) => {
    setBusy(p.id);
    try {
      const r = await post<any>(`/api/admin/external-panels/${p.id}/test`);
      toast(r.ok ? L(`اتصال برقرار است (${fa(r.users ?? 0)} کاربر، ${fa(r.latencyMs ?? 0)}ms)`, `Connected (${r.users ?? 0} users, ${r.latencyMs ?? 0}ms)`) : r.error || L('اتصال ناموفق', 'Connection failed'), r.ok ? 'ok' : 'bad');
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(null); }
  };
  const sync = async (p: any) => {
    setBusy(p.id);
    try {
      const r = await post<any>(`/api/admin/external-panels/${p.id}/sync`);
      toast(r.status === 'ok' ? L(`همگام شد: ${fa(r.users)} کاربر، ${fa(r.configs)} کانفیگ`, `Synced: ${r.users} users, ${r.configs} configs`) : r.error || L('همگام‌سازی ناموفق', 'Sync failed'), r.status === 'ok' ? 'ok' : 'bad');
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(null); }
  };
  const remove = async (p: any) => {
    if (!(await confirm({ title: L('حذف پنل خارجی', 'Remove external panel'), message: L('کانفیگ‌های این پنل از سابسکریپشن‌ها حذف می‌شوند. پنل اصلی دست‌نخورده می‌ماند.', 'Its configs disappear from subscriptions. The main panel is untouched.'), danger: true }))) return;
    try { await del(`/api/admin/external-panels/${p.id}`); toast(L('حذف شد', 'Removed')); reload(); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const openUsers = async (p: any) => {
    setUsers({ panel: p, items: [] });
    try {
      const r = await get<any>(`/api/admin/external-panels/${p.id}/users`);
      setUsers({ panel: p, items: r.items ?? [] });
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const openDetail = async (p: any) => {
    setDetail({ panel: p, health: [], logs: [] });
    try { const r = await get<any>(`/api/admin/external-panels/${p.id}`); setDetail({ panel: r.panel, health: r.health ?? [], jobs: r.jobs ?? [] }); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const openLogs = async (p: any) => {
    setDetail({ panel: p, health: [], logs: [] });
    try { const r = await get<any>(`/api/admin/external-panels/${p.id}/logs`); setDetail({ panel: p, health: [], logs: r.items ?? [] }); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };

  const autoMap = async (p: any) => {
    try { const r = await post<any>(`/api/admin/external-panels/${p.id}/automap`); toast(L(`${fa(r.mapped)} کاربر متصل شد`, `${r.mapped} users linked`)); reload(); openUsers(p); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };

  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('پنل‌های خارجی', 'External Panels')}
        desc={L('یک نمونهٔ دوم Arshia-Panel را وصل کن؛ کاربرانش همگام می‌شوند و کانفیگ‌هایش داخل همان سابسکریپشن دامنهٔ اصلی ارائه می‌شود.', 'Attach a second Arshia-Panel instance: its users are synced and its configs are served inside the main domain’s subscription.')}
        actions={manage && <Button variant="primary" icon="plus" onClick={() => setForm({ name: '', url: '', username: '', password: '', enabled: true })}>{L('افزودن پنل', 'Add panel')}</Button>} />

      {!items.length ? <EmptyState title={L('پنلی اضافه نشده', 'No external panel yet')} /> : (
        <div className="grid gap-3 lg:grid-cols-2">
          {items.map((p: any) => (
            <Card key={p.id} bodyClass="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{p.name}</span>
                <Badge tone={tone(p.status)}>{p.status}</Badge>
                {!p.enabled && <Badge tone="default">{L('غیرفعال', 'disabled')}</Badge>}
                <span className="ltr ms-auto truncate text-[11px] text-muted">{p.url}</span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <div><div className="text-muted">{L('کاربر خارجی', 'External users')}</div><div className="ltr">{fa(p.users ?? 0)}</div></div>
                <div><div className="text-muted">{L('اسنپ‌شات', 'Snapshots')}</div><div className="ltr">{fa(p.snapshots ?? 0)}</div></div>
                <div><div className="text-muted">{L('آخرین Sync', 'Last sync')}</div><div className="ltr">{p.lastSyncOkAt ? ago(p.lastSyncOkAt) : '—'}</div></div>
                <div><div className="text-muted">{L('آخرین سلامت', 'Last check')}</div><div className="ltr">{p.lastOkAt ? ago(p.lastOkAt) : '—'}</div></div>
              </div>
              {p.lastError && <div className="text-[11px] text-bad">{L('آخرین خطا', 'Last error')}: {p.lastError}</div>}
              <div className="flex flex-wrap gap-2">
                {manage && <Button size="sm" loading={busy === p.id} onClick={() => test(p)}>{L('تست اتصال', 'Test')}</Button>}
                {manage && <Button size="sm" onClick={() => sync(p)} loading={busy === p.id}>{L('همگام‌سازی', 'Sync now')}</Button>}
                {manage && <Button size="sm" variant="ghost" onClick={() => setForm({ ...p, username: p.username ?? '', password: '' })}>{L('ویرایش', 'Edit')}</Button>}
                <Button size="sm" variant="ghost" onClick={() => openUsers(p)}>{L('کاربران', 'Users')}</Button>
                <Button size="sm" variant="ghost" onClick={() => openLogs(p)}>{L('لاگ‌ها', 'Logs')}</Button>
                {manage && <Button size="sm" variant="ghost" onClick={() => remove(p)}>{L('حذف', 'Remove')}</Button>}
              </div>
            </Card>
          ))}
        </div>
      )}

      {form && (
        <Modal open onClose={() => setForm(null)} title={form.id ? L('ویرایش پنل', 'Edit panel') : L('افزودن پنل خارجی', 'Add external panel')}
          footer={<Button variant="primary" loading={busy === 'new'} onClick={save}>{L('ذخیره اتصال', 'Save connection')}</Button>}>
          <div className="grid gap-3">
            <Field label={L('نام پنل', 'Panel name')}><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label={L('آدرس پنل', 'Panel URL')} hint={L('فقط https و بدون مسیر؛ مخصوص نمونهٔ دوم Arshia-Panel', 'https origin only; a second Arshia-Panel instance')}><Input dir="ltr" placeholder="https://panel2.example" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} /></Field>
            <Field label={L('نام کاربری ادمین', 'Admin username')}><Input dir="ltr" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field>
            <Field label={form.id ? L('رمز جدید (خالی = بدون تغییر)', 'New password (empty = unchanged)') : L('رمز عبور', 'Password')}>
              <Input dir="ltr" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </Field>
            <div className="text-[11px] text-muted">{L('حساب پنل دوم باید 2FA نداشته باشد؛ در غیر این صورت ورود API ممکن نیست و وضعیت AUTH_ERROR نمایش داده می‌شود.', 'The second panel’s admin must not use 2FA; otherwise the API login cannot succeed and AUTH_ERROR is shown.')}</div>
            {form.id && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={!!form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />{L('اتصال فعال باشد', 'Connection enabled')}</label>}
          </div>
        </Modal>
      )}

      {users && (
        <Modal open onClose={() => setUsers(null)} title={`${users.panel.name} · ${L('کاربران خارجی', 'External users')}`}
          footer={manage ? <Button onClick={() => autoMap(users.panel)}>{L('اتصال خودکار بر اساس نام', 'Auto-link by username')}</Button> : undefined}>
          {!users.items.length ? <div className="text-xs text-muted">{L('هنوز کاربری همگام نشده؛ اول Sync بزن.', 'No users synced yet — run Sync first.')}</div> : (
            <div className="max-h-[60vh] space-y-1 overflow-auto">
              {users.items.map((u: any) => (
                <div key={u.id} className="flex flex-wrap items-center gap-2 border-b border-line py-1.5 text-xs last:border-0">
                  <span className="ltr font-medium">{u.username}</span>
                  <Badge tone={u.removedAt ? 'bad' : u.status === 'active' ? 'ok' : 'default'}>{u.removedAt ? L('حذف‌شده', 'removed') : u.status}</Badge>
                  <span className="text-muted">{fa(u.snapshotCount)} {L('اسنپ‌شات', 'snapshots')}</span>
                  <span className="ms-auto text-muted">{u.mappedUsername ? L(`متصل به ${u.mappedUsername}`, `linked to ${u.mappedUsername}`) : L('بدون اتصال', 'not linked')}</span>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {detail && (
        <Modal open onClose={() => setDetail(null)} title={`${detail.panel.name} · ${L('سلامت و لاگ', 'Health & logs')}`}>
          <div className="max-h-[60vh] space-y-2 overflow-auto text-[11px]">
            {!!detail.health?.length && <div className="font-medium">{L('سلامت', 'Health')}</div>}
            {(detail.health ?? []).map((h: any, i: number) => (
              <div key={i} className="flex flex-wrap gap-2 border-b border-line py-1 last:border-0">
                <Badge tone={tone(h.status)}>{h.status}</Badge>
                <span className="text-muted">{new Date(h.ts).toLocaleString()}</span>
                <span className="ltr">{h.latency_ms ?? '—'}ms · {fa(h.users ?? 0)} users</span>
                {h.error && <span className="text-bad">{h.error}</span>}
              </div>
            ))}
            {!!detail.jobs?.length && <div className="pt-2 font-medium">{L('اجراهای Sync', 'Sync jobs')}</div>}
            {(detail.jobs ?? []).map((j: any) => (
              <div key={j.id} className="flex flex-wrap gap-2 border-b border-line py-1 last:border-0">
                <Badge tone={j.status === 'ok' ? 'ok' : j.status === 'running' ? 'warn' : 'bad'}>{j.status}</Badge>
                <span className="text-muted">{new Date(j.started_at).toLocaleString()}</span>
                <span className="ltr">{fa(j.users_seen)}/{fa(j.configs)}</span>
              </div>
            ))}
            {(detail.logs ?? []).map((l: any) => (
              <div key={l.id} className={`border-b border-line py-1 last:border-0 ${l.level === 'error' ? 'text-bad' : l.level === 'warn' ? 'text-warn' : ''}`}>
                <span className="text-muted">{new Date(l.ts).toLocaleTimeString()} </span>{l.message}
              </div>
            ))}
            {!detail.health?.length && !detail.logs?.length && !detail.jobs?.length && <div className="text-muted">{L('رکوردی نیست', 'Nothing recorded yet')}</div>}
          </div>
        </Modal>
      )}
    </div>
  );
}
