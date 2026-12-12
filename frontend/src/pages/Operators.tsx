import { useEffect, useState } from 'react';
import { del, post, put } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, NumberInput, PageHeader, Select, Tabs, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, dateTime, fa } from '../lib/format';
import { UserStatus } from '../lib/common';
import { OperatorBotCard } from '../components/OperatorBotCard';

/**
 * Owner-only view: operator accounts, their credit and their ledger.
 * Every number comes from the backend (OperatorService.credit); nothing here is computed client-side.
 */
export function OperatorsPage() {
  const { data, reload, error } = useApi<any>('/api/admin/operators', { interval: 30_000 });
  const [create, setCreate] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const [view, setView] = useState<{ op: any; tab: 'users' | 'ledger' } | null>(null);
  const confirm = useConfirm();
  const toast = useToast();

  const toggle = async (op: any) => {
    if (!(await confirm({ title: op.disabled ? L('فعال‌سازی اپراتور', 'Enable operator') : L('غیرفعال‌سازی اپراتور', 'Disable operator'), message: op.username, danger: !op.disabled }))) return;
    try {
      await put(`/api/admin/operators/${op.id}`, { disabled: !op.disabled });
      toast(L('انجام شد', 'Done'));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('مدیریت', 'Manage')}
        title={L('اپراتورها', 'Operators')}
        desc={L('هر اپراتور اعتبار حجمی دارد. مجموع حجم کاربرانش نمی‌تواند از این اعتبار بیشتر شود.', 'Each operator has a byte credit. The quotas of its users can never exceed it.')}
        actions={<Button variant="primary" icon="plus" onClick={() => setCreate(true)}>{L('اپراتور جدید', 'New operator')}</Button>}
      />
      {error && <div className="rounded-xl border border-bad/30 bg-bad/5 p-3 text-xs text-bad">{error}</div>}
      {!data ? <Loading /> : !data.items.length ? (
        <EmptyState title={L('اپراتوری نیست', 'No operators')} desc={L('اولین اپراتور را بسازید.', 'Create your first operator.')} />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {data.items.map((o: any) => (
            <Card key={o.id} bodyClass="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="ltr truncate text-sm font-semibold">{o.username}</div>
                  <div className="text-[11px] text-muted">{L('آخرین ورود', 'Last login')}: {o.lastLoginAt ? ago(o.lastLoginAt) : '—'}</div>
                </div>
                <Badge tone={o.disabled ? 'bad' : 'ok'}>{o.disabled ? L('غیرفعال', 'Disabled') : L('فعال', 'Active')}</Badge>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <Metric k={L('اعتبار کل', 'Total')} v={bytes(o.credit.total)} />
                <Metric k={L('رزروشده', 'Reserved')} v={bytes(o.credit.reserved)} />
                <Metric k={L('آزاد', 'Free')} v={bytes(o.credit.free)} tone={o.credit.free > 0 ? 'ok' : 'bad'} />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                <span>{fa(o.users)} {L('کاربر', 'users')} · {fa(o.activeUsers)} {L('فعال', 'active')}</span>
                <span>{L('ساخته‌شده', 'Created')} {dateTime(o.createdAt)}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setEdit(o)}>{L('ویرایش اعتبار', 'Edit credit')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setView({ op: o, tab: 'users' })}>{L('کاربران', 'Users')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setView({ op: o, tab: 'ledger' })}>{L('تاریخچه', 'History')}</Button>
                <Button size="sm" variant={o.disabled ? 'ghost' : 'danger'} onClick={() => toggle(o)}>{o.disabled ? L('فعال', 'Enable') : L('غیرفعال', 'Disable')}</Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      <MessageDefaults />
      {create && <OperatorForm onClose={() => setCreate(false)} onSaved={() => { setCreate(false); reload(); }} />}
      {edit && <OperatorForm op={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
      {view && <OperatorDetail op={view.op} tab={view.tab} onClose={() => setView(null)} />}
    </div>
  );
}

/** The one message every user sees when the subscription ends (quota or date). */
function MessageDefaults() {
  const { data } = useApi<any>('/api/admin/operator/defaults');
  const [f, setF] = useState<{ title: string; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    if (data?.messages && !f) setF({ title: data.messages.title ?? '', body: data.messages.body ?? '' });
  }, [data, f]);
  if (!f) return null;
  const save = async () => {
    setBusy(true);
    try {
      await put('/api/admin/operator/defaults', f);
      toast(L('ذخیره شد', 'Saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={L('پیام پایان اشتراک', 'End-of-subscription message')} bodyClass="space-y-3">
      <div className="text-xs text-muted">{L('وقتی حجم یا تاریخ اشتراک کاربر تمام می‌شود، همین پیام در صفحهٔ کاربر نمایش داده می‌شود. اگر کاربر متن اختصاصی داشته باشد، متن او نمایش داده می‌شود.', 'Every user sees this message when the quota or the date ends. A per-user text takes priority.')}</div>
      <Field label={L('عنوان (اختیاری)', 'Title (optional)')}><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
      <Field label={L('متن پیام', 'Message body')}><Textarea rows={2} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></Field>
      <div><Button variant="primary" loading={busy} onClick={save}>{L('ذخیره پیام', 'Save message')}</Button></div>
    </Card>
  );
}

function Metric({ k, v, tone }: { k: string; v: string; tone?: 'ok' | 'bad' }) {
  return (
    <div className="rounded-xl bg-panel2/60 p-2">
      <div className="text-[10px] text-muted">{k}</div>
      <div className={`ltr mt-0.5 text-xs font-semibold ${tone === 'bad' ? 'text-bad' : tone === 'ok' ? 'text-ok' : ''}`}>{v}</div>
    </div>
  );
}

function OperatorForm({ op, onClose, onSaved }: { op?: any; onClose: () => void; onSaved: () => void }) {
  const isNew = !op;
  const [f, setF] = useState({ username: op?.username ?? '', password: '', quotaGb: op ? +(op.credit.total / 1024 ** 3).toFixed(2) : 10, disabled: op?.disabled ?? false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (isNew) await post('/api/admin/operators', { username: f.username, password: f.password, quotaGb: f.quotaGb || 0 });
      else {
        const body: any = { quotaGb: f.quotaGb || 0, disabled: f.disabled };
        if (f.password) body.password = f.password;
        await put(`/api/admin/operators/${op.id}`, body);
      }
      toast(L('ذخیره شد', 'Saved'));
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={isNew ? L('اپراتور جدید', 'New operator') : `${L('ویرایش', 'Edit')} ${op.username}`}
      footer={<><Button variant="primary" loading={busy} onClick={save} disabled={!f.username || (isNew && f.password.length < 8)}>{L('ذخیره', 'Save')}</Button><Button variant="ghost" onClick={onClose}>{L('انصراف', 'Cancel')}</Button></>}
    >
      <div className="space-y-3">
        <Field label={L('نام کاربری', 'Username')}><Input className="ltr" value={f.username} disabled={!isNew} onChange={(e) => set('username', e.target.value)} /></Field>
        <Field label={isNew ? L('رمز عبور', 'Password') : L('رمز جدید (خالی = بدون تغییر)', 'New password (empty = unchanged)')}>
          <Input type="password" value={f.password} onChange={(e) => set('password', e.target.value)} />
        </Field>
        <Field label={L('اعتبار کل (GiB)', 'Total credit (GiB)')} hint={L('نمی‌تواند از اعتبار رزروشده کم‌تر باشد.', 'It can never be below the reserved credit.')}>
          <NumberInput value={f.quotaGb} onChange={(v) => set('quotaGb', v ?? 0)} min={0} step={1} />
        </Field>
        {!isNew && <Toggle checked={!f.disabled} onChange={(v) => set('disabled', !v)} label={L('فعال', 'Active')} />}
        {err && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{err}</div>}
      </div>
    </Modal>
  );
}

function OperatorDetail({ op, tab, onClose }: { op: any; tab: 'users' | 'ledger'; onClose: () => void }) {
  const [t, setT] = useState(tab);
  const users = useApi<any>(t === 'users' ? `/api/admin/operators/${op.id}/users?pageSize=100` : null, { interval: 0 });
  const ledger = useApi<any>(t === 'ledger' ? `/api/admin/operators/${op.id}/ledger?pageSize=100` : null, { interval: 0 });
  const confirm = useConfirm();
  const toast = useToast();
  const remove = async (id: number, name: string) => {
    if (!(await confirm({ title: L('حذف کاربر', 'Delete user'), message: name, danger: true }))) return;
    try {
      await del(`/api/admin/users/${id}`);
      toast(L('حذف شد', 'Deleted'));
      users.reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  return (
    <Modal open wide onClose={onClose} title={`${op.username} · ${L('اعتبار', 'credit')} ${bytes(op.credit.total)}`}>
      <Tabs value={t} onChange={setT} items={[{ value: 'users', label: L('کاربران', 'Users') }, { value: 'ledger', label: L('تاریخچه فعالیت', 'Activity history') }]} />
      <div className="mt-4 max-h-[60vh] overflow-auto text-sm">
        {t === 'users' ? (
          !users.data ? <Loading /> : !users.data.items.length ? <EmptyState title={L('کاربری نیست', 'No users')} /> : (
            <table className="w-full text-xs">
              <thead className="text-muted"><tr className="border-b border-line"><th className="p-2 text-start">{L('کاربر', 'User')}</th><th className="p-2 text-start">{L('حجم', 'Quota')}</th><th className="p-2 text-start">{L('وضعیت', 'Status')}</th><th className="p-2" /></tr></thead>
              <tbody>
                {users.data.items.map((u: any) => (
                  <tr key={u.id} className="border-b border-line/50">
                    <td className="ltr p-2">{u.username}</td>
                    <td className="ltr p-2">{u.quotaBytes ? bytes(u.quotaBytes) : '∞'}</td>
                    <td className="p-2"><UserStatus s={u.effectiveStatus} /></td>
                    <td className="p-2 text-end"><Button size="sm" variant="ghost" icon="trash" onClick={() => remove(u.id, u.username)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : !ledger.data ? <Loading /> : !ledger.data.items.length ? <EmptyState title={L('تاریخچه‌ای نیست', 'No history')} /> : (
          ledger.data.items.map((e: any) => (
            <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line/50 py-1.5 text-xs">
              <span className="ltr font-medium">{e.action}</span>
              <span className="ltr text-muted">{bytes(e.bytesBefore)} → {bytes(e.bytesAfter)}</span>
              <span className="text-muted">{e.actor} · {dateTime(e.ts)}</span>
              {e.detail && <span className="w-full text-muted">{e.detail}</span>}
            </div>
          ))
        )}
      </div>
      <div className="mt-4"><OperatorBotCard adminId={op.id} /></div>
    </Modal>
  );
}
