import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { get, post, put, del } from '../lib/api';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, PageHeader, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa, ms } from '../lib/format';
import { CopyButton, StatusLabel } from '../lib/common';
import type { Can } from '../App';

export function SudokuPage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/sudoku', { interval: 15_000 });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ alias: '', bandwidthUp: 0, bandwidthDown: 0, data: 0, blocked: false, expiresAt: 0 });
  const toast = useToast();
  const confirm = useConfirm();
  const manage = can('protocols.manage');
  if (!d) return <Loading />;
  const install = async () => {
    setBusy(true);
    try {
      await post('/api/admin/sudoku/install');
      toast(L('نصب شد', 'Installed'));
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const start = async () => {
    setBusy(true);
    try { await post('/api/admin/sudoku/start'); toast(L('شروع شد', 'Started')); reload(); }
    catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const stop = async () => {
    setBusy(true);
    try { await post('/api/admin/sudoku/stop'); toast(L('متوقف شد', 'Stopped')); reload(); }
    catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const restart = async () => {
    setBusy(true);
    try { await post('/api/admin/sudoku/restart'); toast(L('راه‌اندازی مجدد شد', 'Restarted')); reload(); }
    catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const saveUser = async () => {
    setBusy(true);
    try {
      if (editing) {
        await put(`/api/admin/sudoku/users/${editing.id}`, form);
        toast(L('ذخیره شد', 'Saved'));
      } else {
        await post('/api/admin/sudoku/users', form);
        toast(L('کاربر ایجاد شد', 'User created'));
      }
      setShowNew(false);
      setEditing(null);
      setForm({ alias: '', bandwidthUp: 0, bandwidthDown: 0, data: 0, blocked: false, expiresAt: 0 });
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const delUser = async (u: any) => {
    const ok = await confirm({ title: L('حذف کاربر', 'Delete user'), message: u.alias, danger: true });
    if (!ok) return;
    try { await del(`/api/admin/sudoku/users/${u.id}`); toast(L('حذف شد', 'Deleted')); reload(); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const exportLink = async () => {
    try {
      const r = await post<any>('/api/admin/sudoku/export-link', {});
      if (r.link) {
        await navigator.clipboard.writeText(r.link).catch(() => {});
        toast(L('لینک کپی شد', 'Link copied'));
      }
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const liveUsers = d.live?.users ?? [];
  const liveMap = new Map(liveUsers.map((u: any) => [u.name, u]));
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('Sudoku', 'Sudoku')} desc={L('هستهٔ مستقل Go. مدیریت از طریق پنل؛ کاربران در config ذخیره می‌شوند و تغییرات نیاز به ری‌استارت دارند.', 'Independent Go core managed by the panel; users are stored in the config and changes require a restart.')} actions={manage && (
        <div className="flex flex-wrap gap-2">
          {!d.installed && <Button variant="primary" loading={busy} onClick={install}>{L('نصب هسته', 'Install core')}</Button>}
          {d.installed && d.state !== 'running' && <Button variant="primary" loading={busy} onClick={start}>{L('شروع', 'Start')}</Button>}
          {d.installed && d.state === 'running' && <Button loading={busy} onClick={restart}>{L('ری‌استارت', 'Restart')}</Button>}
          {d.installed && d.state === 'running' && <Button variant="danger" loading={busy} onClick={stop}>{L('توقف', 'Stop')}</Button>}
        </div>
      )} />
      <div className="grid gap-3 md:grid-cols-4">
        <Card bodyClass="space-y-2"><div className="text-xs text-muted">{L('وضعیت', 'Status')}</div>{d.status && <StatusLabel label={d.state === 'running' ? 'fully_operational' : 'service_offline'} />}</Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('نسخه', 'Version')}</div><div className="ltr">{d.version ?? '—'}</div></Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('PID', 'PID')}</div><div className="ltr">{d.pid ?? '—'}</div></Card>
        <Card bodyClass="space-y-1"><div className="text-xs text-muted">{L('پورت', 'Port')}</div><div className="ltr">{d.port} / ctrl {d.controllerPort}</div></Card>
      </div>
      {d.lastError && <div className="text-xs text-bad">{L('خطا', 'Error')}: {d.lastError}</div>}
      {d.trafficError && <div className="text-xs text-bad">{L('خطای خواندن مصرف از Controller', 'Controller traffic read failed')}: {d.trafficError}</div>}
      {!d.trafficError && d.trafficCheckedAt && <div className="text-xs text-muted">{L('آخرین خواندن موفق مصرف', 'Last valid traffic read')}: {new Date(d.trafficCheckedAt).toLocaleTimeString()}</div>}
      <Card title={L('منابع', 'Resources')}>
        <div className="grid gap-3 sm:grid-cols-3 text-sm">
          <div><div className="text-xs text-muted">Memory inuse</div><div className="ltr">{d.memory ? fa(d.memory.inuse) : '—'}</div></div>
          <div><div className="text-xs text-muted">Traffic up/down (per sec)</div><div className="ltr">{d.traffic ? `${fa(d.traffic.up)} / ${fa(d.traffic.down)}` : '—'}</div></div>
          <div><div className="text-xs text-muted">Users</div><div className="ltr">{d.live ? `${fa(d.live.active)} active / ${fa(d.live.count)} total` : fa(d.users.length)}</div></div>
        </div>
      </Card>
      <Card title={L('لینک کلاینت', 'Client link')} action={manage && <Button size="sm" onClick={exportLink}>{L('کپی لینک', 'Copy link')}</Button>}>
        <div className="text-xs text-muted">{L('لینک کوتاه سرور برای کلاینت Sudoku.', 'Server short link for Sudoku clients.')}</div>
      </Card>
      <Card title={L('کاربران', 'Users')} action={manage && <Button size="sm" icon="plus" onClick={() => { setEditing(null); setForm({ alias: '', bandwidthUp: 0, bandwidthDown: 0, data: 0, blocked: false, expiresAt: 0 }); setShowNew(true); }}>{L('کاربر جدید', 'New user')}</Button>} bodyClass="p-0">
        {!d.users.length ? <EmptyState title={L('کاربری نیست', 'No users')} /> : d.users.map((u: any) => {
          const live = liveMap.get(u.alias) as any;
          return (
            <div key={u.id} className="border-b border-line p-3 last:border-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="ltr font-medium">{u.alias}</span>
                <Badge tone={u.blocked ? 'bad' : 'ok'}>{u.blocked ? L('مسدود', 'blocked') : L('فعال', 'active')}</Badge>
                {u.origin === 'panel' && <Badge tone="blue">{L('متصل به پنل', 'panel-managed')}</Badge>}
                {live && <span className="text-xs text-muted">{fa(live.conns)} {L('اتصال', 'conns')} · {fa(live.up)}/{fa(live.down)} B/s · used {fa(live.used)}/{fa(live.limit)}</span>}
                {u.expiresAt ? <span className={`text-xs ${u.expiresAt < Date.now() ? 'text-bad' : 'text-muted'}`}>{L('انقضا', 'Expires')}: {new Date(u.expiresAt).toLocaleDateString()} {u.expiresAt < Date.now() ? L('(منقضی)', '(expired)') : ''}</span> : <span className="text-xs text-muted">{L('بدون انقضا', 'No expiry')}</span>}
                <div className="ms-auto flex gap-1">
                  {manage && <Button size="sm" variant="ghost" onClick={async () => {
                  try {
                    const r = await post<any>(`/api/admin/sudoku/users/${u.id}/export-link`, { publicHost: window.location.hostname });
                    if (r.link) { await navigator.clipboard.writeText(r.link).catch(() => {}); toast(L('لینک Native کپی شد', 'Native link copied')); }
                  } catch (e) { toast((e as Error).message, 'bad'); }
                }}>{L('Native', 'Native')}</Button>}
                {manage && <Button size="sm" variant="ghost" onClick={async () => {
                  try {
                    const r = await post<any>(`/api/admin/sudoku/users/${u.id}/export-yaml`, { publicHost: window.location.hostname });
                    if (r.yaml) { await navigator.clipboard.writeText(r.yaml).catch(() => {}); toast(L('YAML کپی شد', 'YAML copied')); }
                  } catch (e) { toast((e as Error).message, 'bad'); }
                }}>{L('YAML', 'YAML')}</Button>}
                {manage && <Button size="sm" variant="ghost" icon="edit" onClick={() => { setEditing(u); setForm({ alias: u.alias, bandwidthUp: u.bandwidth?.[0] ?? 0, bandwidthDown: u.bandwidth?.[1] ?? 0, data: u.data ?? 0, blocked: !!u.blocked, expiresAt: u.expiresAt ?? 0 }); setShowNew(true); }} />}
                  {manage && <Button size="sm" variant="ghost" icon="trash" onClick={() => delUser(u)} />}
                </div>
              </div>
              <div className="mt-1 text-xs text-muted ltr">key: {u.key.slice(0, 12)}… · bandwidth {u.bandwidth?.[0] ?? 0}/{u.bandwidth?.[1] ?? 0} Mbps · data {u.data ?? 0} GB</div>
            </div>
          );
        })}
      </Card>
      <Card title={L('لاگ‌ها', 'Logs')}>
        <pre className="ltr max-h-60 overflow-auto rounded-lg bg-panel2 p-2 text-[11px]">{(d.logs ?? []).join('\n') || '—'}</pre>
      </Card>
      {showNew && (
        <Modal open onClose={() => { setShowNew(false); setEditing(null); }} title={editing ? L('ویرایش کاربر', 'Edit user') : L('کاربر جدید', 'New user')} footer={<Button variant="primary" loading={busy} onClick={saveUser}>{L('ذخیره', 'Save')}</Button>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={L('نام', 'Alias')} hint={editing?.origin === 'panel' ? L('نام این حساب از نام کاربر پنل پیروی می‌کند', 'The alias follows the panel username') : undefined}><Input value={form.alias} disabled={editing?.origin === 'panel'} onChange={(e) => setForm({ ...form, alias: e.target.value })} /></Field>
            <Field label={L('حجم (GB)', 'Data (GB)')}><Input type="number" value={form.data} onChange={(e) => setForm({ ...form, data: Number(e.target.value) })} /></Field>
            <Field label={L('تاریخ انقضا', 'Expiry date')}><Input type="date" value={form.expiresAt ? new Date(form.expiresAt).toISOString().slice(0, 10) : ''} onChange={(e) => setForm({ ...form, expiresAt: e.target.value ? new Date(e.target.value + 'T23:59:59').getTime() : 0 })} /></Field>
            <Field label={L('پهنای‌باند بالا (Mbps)', 'Bandwidth up (Mbps)')}><Input type="number" value={form.bandwidthUp} onChange={(e) => setForm({ ...form, bandwidthUp: Number(e.target.value) })} /></Field>
            <Field label={L('پهنای‌باند پایین (Mbps)', 'Bandwidth down (Mbps)')}><Input type="number" value={form.bandwidthDown} onChange={(e) => setForm({ ...form, bandwidthDown: Number(e.target.value) })} /></Field>
            <div className="sm:col-span-2"><Toggle checked={form.blocked} onChange={(v) => setForm({ ...form, blocked: v })} label={L('مسدود', 'Blocked')} /></div>
          </div>
        </Modal>
      )}
    </div>
  );
}
