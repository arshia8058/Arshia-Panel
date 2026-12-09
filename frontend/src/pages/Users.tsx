import { useState } from 'react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi, useDebounced } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Input, Loading, Modal, NumberInput, PageHeader, Pagination, SearchInput, Select, Tabs, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, dateTime, fa } from '../lib/format';
import { CopyButton, GB, QrButton, UserStatus } from '../lib/common';
import type { Can } from '../App';

const PROTOS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'];
const RESETS: Array<[string, string]> = [['none', L('بدون بازنشانی', 'Never')], ['daily', L('روزانه', 'Daily')], ['weekly', L('هفتگی', 'Weekly')], ['monthly', L('ماهانه', 'Monthly')]];

export function UsersPage({ can }: { can: Can }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [sort, setSort] = useState('newest');
  const q = useDebounced(search, 300);
  const { data, error, reload, loading } = useApi<any>(`/api/admin/users?page=${page}&pageSize=25&search=${encodeURIComponent(q)}&status=${status}&sort=${sort}`, { interval: 30_000 });
  const [edit, setEdit] = useState<any | null>(null);
  const [view, setView] = useState<number | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');

  const bulk = async (action: string, extra: Record<string, unknown> = {}) => {
    const ids = [...sel];
    if (!(await confirm({ title: L('عملیات گروهی', 'Bulk action'), message: `${action} → ${fa(ids.length)} ${L('کاربر', 'users')}`, danger: action === 'delete' }))) return;
    try {
      const r = await post<any>('/api/admin/users/bulk', { ids, action, confirm: true, ...extra });
      toast(`${fa(r.affected)} ${L('کاربر به‌روزرسانی شد', 'users updated')}`);
      setSel(new Set());
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('مدیریت', 'Manage')} title={L('کاربران', 'Users')} desc={L('حجم و زمان ۰ یعنی نامحدود. مصرف از شمارنده‌های واقعی Xray و MTProto خوانده می‌شود.', '0 quota / 0 days = unlimited. Usage comes from real Xray and MTProto counters.')} actions={write && <Button variant="primary" icon="plus" onClick={() => setEdit({})}>{L('ساخت کاربر', 'New user')}</Button>} />
      <div className="flex flex-wrap gap-2">
        <div className="min-w-[200px] flex-1"><SearchInput value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder={L('جستجوی نام یا یادداشت', 'Search name or note')} /></div>
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} className="w-40">
          {['all', 'active', 'on_hold', 'suspended', 'expired', 'limited'].map((s) => <option key={s} value={s}>{s === 'all' ? L('همه', 'All') : s}</option>)}
        </Select>
        <Select value={sort} onChange={(e) => setSort(e.target.value)} className="w-40">
          <option value="newest">{L('جدیدترین', 'Newest')}</option>
          <option value="usage">{L('بیشترین مصرف', 'Most used')}</option>
          <option value="expiry">{L('نزدیک‌ترین انقضا', 'Expiring soon')}</option>
          <option value="activity">{L('آخرین فعالیت', 'Last activity')}</option>
          <option value="name">{L('نام', 'Name')}</option>
        </Select>
      </div>
      {sel.size > 0 && can('users.bulk') && (
        <Card bodyClass="flex flex-wrap items-center gap-2 py-2">
          <span className="text-sm">{fa(sel.size)} {L('انتخاب‌شده', 'selected')}</span>
          <Button size="sm" onClick={() => bulk('suspend')}>{L('تعلیق', 'Suspend')}</Button>
          <Button size="sm" onClick={() => bulk('reactivate')}>{L('فعال‌سازی', 'Reactivate')}</Button>
          <Button size="sm" onClick={async () => { const d = Number(prompt(L('چند روز تمدید؟', 'Renew by how many days?'), '30')); if (d > 0) bulk('renew', { days: d }); }}>{L('تمدید', 'Renew')}</Button>
          <Button size="sm" onClick={() => bulk('reset-traffic')}>{L('صفر کردن مصرف', 'Reset usage')}</Button>
          <Button size="sm" onClick={() => bulk('regenerate-token')}>{L('لینک جدید', 'New links')}</Button>
          <Button size="sm" variant="danger" onClick={() => bulk('delete')}>{L('حذف', 'Delete')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setSel(new Set())}>{L('لغو', 'Clear')}</Button>
        </Card>
      )}
      <ErrorBanner error={error} onRetry={reload} />
      {!data ? <Loading /> : !data.items.length ? (
        <EmptyState title={L('کاربری پیدا نشد', 'No users found')} desc={loading ? '' : L('اولین کاربر را بسازید.', 'Create your first user.')} />
      ) : (
        <Card bodyClass="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-muted">
                <tr className="border-b border-line">
                  <th className="w-8 p-3"><input type="checkbox" checked={data.items.every((u: any) => sel.has(u.id))} onChange={(e) => setSel(e.target.checked ? new Set(data.items.map((u: any) => u.id)) : new Set())} /></th>
                  <th className="p-3 text-start">{L('کاربر', 'User')}</th>
                  <th className="p-3 text-start">{L('وضعیت', 'Status')}</th>
                  <th className="p-3 text-start">{L('مصرف', 'Usage')}</th>
                  <th className="p-3 text-start">{L('انقضا', 'Expiry')}</th>
                  <th className="hidden p-3 text-start md:table-cell">{L('آخرین فعالیت', 'Last activity')}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((u: any) => (
                  <tr key={u.id} className="cursor-pointer border-b border-line last:border-0 hover:bg-panel2/60" onClick={() => setView(u.id)}>
                    <td className="p-3" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(u.id)} onChange={(e) => { const s = new Set(sel); e.target.checked ? s.add(u.id) : s.delete(u.id); setSel(s); }} /></td>
                    <td className="p-3">
                      <div className="ltr flex items-center gap-2 font-medium">{u.online && <span className="h-2 w-2 rounded-full bg-accent shadow shadow-accent" title="online" />}{u.username}</div>
                      <div className="ltr text-[11px] text-muted">{u.allowedProtocols.join(' · ')}</div>
                    </td>
                    <td className="p-3"><UserStatus s={u.effectiveStatus} /></td>
                    <td className="p-3">
                      <div className="ltr text-xs">{bytes(u.used)} / {u.quotaBytes ? bytes(u.quotaBytes) : '∞'}</div>
                      {u.quotaBytes > 0 && <div className="mt-1 h-1.5 w-28 overflow-hidden rounded-full bg-panel2"><div className="h-full bg-accent" style={{ width: `${Math.min(100, (u.used / u.quotaBytes) * 100)}%` }} /></div>}
                    </td>
                    <td className="p-3 text-xs">{u.expireAt ? (u.expireAt > Date.now() ? `${fa(Math.ceil((u.expireAt - Date.now()) / 86400000))} ${L('روز', 'd')}` : L('گذشته', 'past')) : u.startOnFirstUse && !u.activatedAt ? `${fa(u.durationDays)} ${L('روز از اولین اتصال', 'd from first use')}` : '∞'}</td>
                    <td className="hidden p-3 text-xs text-muted md:table-cell">{ago(u.lastActivityAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-line p-3"><Pagination page={page} pageSize={25} total={data.total} onPage={setPage} /></div>
        </Card>
      )}
      {edit && <UserForm user={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
      {view && <UserDetail id={view} can={can} onClose={() => setView(null)} onEdit={(u) => { setView(null); setEdit(u); }} onChanged={reload} />}
    </div>
  );
}

function UserForm({ user, onClose, onSaved }: { user: any; onClose: () => void; onSaved: () => void }) {
  const isNew = !user.id;
  const [f, setF] = useState(() => ({
    username: user.username ?? '',
    quotaGb: user.quotaBytes ? +(user.quotaBytes / GB).toFixed(2) : 0,
    days: user.durationDays ?? 30,
    expireAt: user.expireAt ? new Date(user.expireAt).toISOString().slice(0, 10) : '',
    startOnFirstUse: user.startOnFirstUse ?? false,
    allowedProtocols: user.allowedProtocols ?? PROTOS,
    deviceLimit: user.deviceLimit ?? 0,
    note: user.note ?? '',
    resetPeriod: user.resetPeriod ?? 'none'
  }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body: any = { username: f.username, quotaGb: f.quotaGb || 0, allowedProtocols: f.allowedProtocols, deviceLimit: f.deviceLimit || 0, note: f.note, resetPeriod: f.resetPeriod, startOnFirstUse: f.startOnFirstUse, days: f.days || 0 };
      if (!isNew) body.expireAt = f.expireAt ? new Date(f.expireAt + 'T23:59:59').getTime() : null;
      if (isNew) await post('/api/admin/users', body);
      else await put(`/api/admin/users/${user.id}`, body);
      toast(L('ذخیره شد', 'Saved'));
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={isNew ? L('ساخت کاربر', 'New user') : `${L('ویرایش', 'Edit')} ${user.username}`} footer={<><Button variant="primary" loading={busy} onClick={save}>{L('ذخیره', 'Save')}</Button><Button variant="ghost" onClick={onClose}>{L('انصراف', 'Cancel')}</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={L('نام کاربر', 'Username')}><Input className="ltr" value={f.username} onChange={(e) => set('username', e.target.value)} /></Field>
        <Field label={L('حجم (GiB، ۰ = نامحدود)', 'Quota (GiB, 0 = unlimited)')}><NumberInput value={f.quotaGb} onChange={(v) => set('quotaGb', v ?? 0)} min={0} step={0.5} /></Field>
        {isNew || f.startOnFirstUse ? (
          <Field label={L('مدت (روز، ۰ = نامحدود)', 'Duration (days, 0 = unlimited)')}><NumberInput value={f.days} onChange={(v) => set('days', v ?? 0)} min={0} /></Field>
        ) : (
          <Field label={L('تاریخ انقضا (خالی = نامحدود)', 'Expiry date (empty = never)')}><Input type="date" className="ltr" value={f.expireAt} onChange={(e) => set('expireAt', e.target.value)} /></Field>
        )}
        <Field label={L('بازنشانی دوره‌ای حجم', 'Periodic quota reset')}>
          <Select value={f.resetPeriod} onChange={(e) => set('resetPeriod', e.target.value)}>{RESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
        <Field label={L('محدودیت دستگاه (۰ = بدون محدودیت)', 'Device limit (0 = none)')} hint={L('برای MTProto اعمال می‌شود؛ برای Xray فقط پایش می‌شود.', 'Enforced for MTProto; monitored only for Xray.')}><NumberInput value={f.deviceLimit} onChange={(v) => set('deviceLimit', v ?? 0)} min={0} /></Field>
        <div className="flex items-end pb-2"><Toggle checked={f.startOnFirstUse} onChange={(v) => set('startOnFirstUse', v)} label={L('شروع اعتبار از اولین اتصال', 'Start validity on first connection')} /></div>
        <Field label={L('پروتکل‌های مجاز', 'Allowed protocols')} className="sm:col-span-2">
          <div className="flex flex-wrap gap-2">
            {PROTOS.map((p) => (
              <label key={p} className="ltr flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs">
                <input type="checkbox" checked={f.allowedProtocols.includes(p)} onChange={(e) => set('allowedProtocols', e.target.checked ? [...f.allowedProtocols, p] : f.allowedProtocols.filter((x: string) => x !== p))} />
                {p}
              </label>
            ))}
          </div>
        </Field>
        <Field label={L('یادداشت', 'Note')} className="sm:col-span-2"><Textarea rows={2} value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
      </div>
      {err && <div className="mt-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{err}</div>}
    </Modal>
  );
}

function UserDetail({ id, can, onClose, onEdit, onChanged }: { id: number; can: Can; onClose: () => void; onEdit: (u: any) => void; onChanged: () => void }) {
  const { data: u, reload } = useApi<any>(`/api/admin/users/${id}`);
  const cfgs = useApi<any>(`/api/admin/users/${id}/configs`);
  const traffic = useApi<any>(`/api/admin/users/${id}/traffic?days=30`);
  const act = useApi<any>(`/api/admin/users/${id}/activity`);
  const [tab, setTab] = useState<'overview' | 'configs' | 'traffic' | 'activity'>('overview');
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');
  const action = async (name: string, body: any = {}, danger = false, msg?: string) => {
    if (msg && !(await confirm({ title: name, message: msg, danger }))) return;
    try {
      await post(`/api/admin/users/${id}/${name}`, body);
      toast(L('انجام شد', 'Done'));
      reload();
      cfgs.reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  if (!u) return <Modal open onClose={onClose} title="…"><Loading /></Modal>;
  return (
    <Modal open wide onClose={onClose} title={u.username}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <UserStatus s={u.effectiveStatus} />
        {u.online && <Badge tone="accent">online</Badge>}
        {u.mtprotoConnections && <Badge tone="blue">MTProto: {fa(u.mtprotoConnections.conns)} conns / {fa(u.mtprotoConnections.ips)} IP</Badge>}
      </div>
      <Tabs value={tab} onChange={setTab} items={[{ value: 'overview', label: L('خلاصه', 'Overview') }, { value: 'configs', label: L('کانفیگ‌ها', 'Configs') }, { value: 'traffic', label: L('ترافیک', 'Traffic') }, { value: 'activity', label: L('فعالیت', 'Activity') }]} />
      <div className="mt-4">
        {tab === 'overview' && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <Info k={L('مصرف', 'Used')} v={`${bytes(u.used)} / ${u.quotaBytes ? bytes(u.quotaBytes) : '∞'}`} />
              <Info k={L('ارسال / دریافت', 'Up / Down')} v={`${bytes(u.usedUp)} / ${bytes(u.usedDown)}`} />
              <Info k={L('انقضا', 'Expires')} v={u.expireAt ? dateTime(u.expireAt) : u.startOnFirstUse && !u.activatedAt ? L('از اولین اتصال', 'on first use') : '∞'} />
              <Info k={L('کل مصرف', 'Lifetime')} v={bytes(u.lifetimeUsed)} />
              <Info k={L('ساخته شده', 'Created')} v={dateTime(u.createdAt)} />
              <Info k={L('آخرین فعالیت', 'Last activity')} v={ago(u.lastActivityAt)} />
              <Info k={L('بازنشانی حجم', 'Quota reset')} v={u.resetPeriod} />
              <Info k={L('محدودیت دستگاه', 'Device limit')} v={u.deviceLimit || '∞'} />
            </div>
            {u.note && <div className="rounded-lg bg-panel2 p-3 text-sm">{u.note}</div>}
            <Card title={L('لینک اشتراک', 'Subscription link')}>
              {u.subscription.urls.map((s: any) => (
                <div key={s.url} className="flex flex-wrap items-center gap-2 border-b border-line py-2 last:border-0">
                  <span className="text-xs text-muted">{s.name}</span>
                  <code className="ltr min-w-0 flex-1 truncate text-xs">{s.url}</code>
                  <CopyButton text={s.url} />
                  <QrButton text={s.url} title={u.username} />
                  <a className="text-xs text-accent" href={s.url} target="_blank" rel="noreferrer">{L('صفحهٔ کاربر', 'User page')}</a>
                </div>
              ))}
              {!u.subscription.urls.length && <div className="text-xs text-warn">{L('آدرس عمومی هنوز مشخص نیست؛ در تنظیمات شبکه آن را تعیین کنید.', 'No public address yet — set it under Settings → Network.')}</div>}
            </Card>
            {write && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" icon="edit" onClick={() => onEdit(u)}>{L('ویرایش', 'Edit')}</Button>
                {u.status === 'suspended' ? <Button size="sm" onClick={() => action('reactivate')}>{L('فعال‌سازی', 'Reactivate')}</Button> : <Button size="sm" onClick={() => action('suspend')}>{L('تعلیق', 'Suspend')}</Button>}
                <Button size="sm" onClick={async () => { const d = Number(prompt(L('چند روز تمدید؟', 'Renew by how many days?'), '30')); if (d > 0) action('renew', { days: d }); }}>{L('تمدید', 'Renew')}</Button>
                <Button size="sm" onClick={() => action('reset-traffic', {}, false, L('مصرف این کاربر صفر شود؟', 'Reset this user’s usage?'))}>{L('صفر کردن مصرف', 'Reset usage')}</Button>
                <Button size="sm" onClick={() => action('regenerate-token', {}, true, L('لینک فعلی اشتراک باطل می‌شود.', 'The current subscription link will stop working.'))}>{L('لینک اشتراک جدید', 'New sub link')}</Button>
                <Button size="sm" onClick={() => action('regenerate-credentials', {}, true, L('همهٔ کانفیگ‌های فعلی این کاربر باطل می‌شوند.', 'All current configs of this user will stop working.'))}>{L('کلیدهای جدید', 'New credentials')}</Button>
                <Button size="sm" variant="danger" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف کاربر', 'Delete user'), message: u.username, danger: true })) { await del(`/api/admin/users/${id}`); onChanged(); onClose(); } }}>{L('حذف', 'Delete')}</Button>
              </div>
            )}
          </div>
        )}
        {tab === 'configs' && (
          <div className="space-y-2">
            {!cfgs.data ? <Loading /> : !cfgs.data.items.length ? <EmptyState title={L('کانفیگی نیست', 'No configs')} desc={L('وضعیت کاربر، پروتکل‌های مجاز و سرورها را بررسی کنید.', 'Check the user status, allowed protocols and servers.')} /> : cfgs.data.items.map((c: any, i: number) => (
              <div key={i} className="flex flex-wrap items-center gap-2 rounded-xl border border-line/70 bg-panel2/40 p-2.5">
                <Badge tone="accent" className="uppercase">{c.protocol === 'shadowsocks' ? 'SS' : c.protocol}</Badge>
                {c.variant && <Badge tone="blue">{c.variant}</Badge>}
                <span className="ltr min-w-0 flex-1 truncate text-xs" title={c.profileId ? `${c.remark}\n${L('پروفایل', 'Profile')}: ${c.profileId}` : c.remark}>{c.remark}</span>
                <CopyButton text={c.link} />
                <QrButton text={c.link} title={c.remark} />
                {c.extra?.tme && <CopyButton text={c.extra.tme} label="t.me" />}
              </div>
            ))}
          </div>
        )}
        {tab === 'traffic' && (
          !traffic.data ? <Loading /> : !traffic.data.days.length ? <EmptyState title={L('هنوز مصرفی ثبت نشده', 'No traffic recorded yet')} /> : (
            <div className="ltr h-64">
              <ResponsiveContainer>
                <BarChart data={traffic.data.days}>
                  <XAxis dataKey="day" fontSize={11} stroke="#6b7a70" />
                  <YAxis tickFormatter={(v) => bytes(v)} fontSize={10} width={70} stroke="#6b7a70" />
                  <Tooltip formatter={(v: number) => bytes(v)} contentStyle={{ background: '#111412', border: '1px solid #232b25' }} />
                  <Bar dataKey="down" stackId="a" name={L('دریافت', 'Download')} fill="#39ff88" />
                  <Bar dataKey="up" stackId="a" name={L('ارسال', 'Upload')} fill="#60a5fa" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )
        )}
        {tab === 'activity' && (!act.data ? <Loading /> : !act.data.items.length ? <EmptyState title="—" /> : act.data.items.map((a: any) => (
          <div key={a.id} className="ltr flex justify-between gap-2 border-b border-line py-2 text-xs"><span>{a.actor} · {a.action}</span><span className="text-muted">{dateTime(a.ts)}</span></div>
        )))}
      </div>
    </Modal>
  );
}

function Info({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-panel2 p-2.5">
      <div className="text-[11px] text-muted">{k}</div>
      <div className="ltr mt-0.5 text-sm">{v}</div>
    </div>
  );
}
