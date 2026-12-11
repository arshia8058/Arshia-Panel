import { useState } from 'react';
import { del, post, put } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, PageHeader, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { dateTime } from '../lib/format';

const PROTOS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'];

/** Owner announcements: shown on the user's own page, optionally for a list of users and one or more protocols. */
export function AnnouncementsPage() {
  const { data, reload, error } = useApi<any>('/api/admin/announcements', { interval: 60_000 });
  const [edit, setEdit] = useState<any | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  const remove = async (a: any) => {
    if (!(await confirm({ title: L('حذف اطلاعیه', 'Delete announcement'), message: a.title, danger: true }))) return;
    try {
      await del(`/api/admin/announcements/${a.id}`);
      toast(L('حذف شد', 'Deleted'));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('مدیریت', 'Manage')}
        title={L('اطلاعیه‌ها', 'Announcements')}
        desc={L('این پیام‌ها در صفحهٔ کاربر نمایش داده می‌شوند. اپراتور نمی‌تواند آن‌ها را تغییر دهد.', 'These messages appear on the user page. An operator cannot change them.')}
        actions={<Button variant="primary" icon="plus" onClick={() => setEdit({})}>{L('اطلاعیهٔ جدید', 'New announcement')}</Button>}
      />
      {error && <div className="rounded-xl border border-bad/30 bg-bad/5 p-3 text-xs text-bad">{error}</div>}
      {!data ? <Loading /> : !data.items.length ? (
        <EmptyState title={L('اطلاعیه‌ای نیست', 'No announcements')} />
      ) : (
        <div className="space-y-2">
          {data.items.map((a: any) => (
            <Card key={a.id} bodyClass="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-semibold">{a.title}</div>
                  <div className="text-[11px] text-muted">{dateTime(a.updatedAt)}</div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={a.enabled ? 'ok' : 'bad'}>{a.enabled ? L('فعال', 'Enabled') : L('خاموش', 'Off')}</Badge>
                  {a.protocols.map((p: string) => <Badge key={p} className="ltr">{p}</Badge>)}
                  {!a.protocols.length && <Badge>{(a.userIds.length ? L('کاربران انتخابی', 'selected users') : L('همهٔ کاربران', 'all users'))}</Badge>}
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => setEdit(a)} />
                  <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(a)} />
                </div>
              </div>
              {a.body && <div className="whitespace-pre-wrap text-xs leading-6 text-muted">{a.body}</div>}
            </Card>
          ))}
        </div>
      )}
      {edit && <AnnouncementForm a={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
    </div>
  );
}

function AnnouncementForm({ a, onClose, onSaved }: { a: any; onClose: () => void; onSaved: () => void }) {
  const isNew = !a.id;
  const [f, setF] = useState({
    title: a.title ?? '',
    body: a.body ?? '',
    protocols: (a.protocols ?? []) as string[],
    userIds: (a.userIds ?? []).join(', '),
    enabled: a.enabled ?? true
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = {
        title: f.title,
        body: f.body,
        protocols: f.protocols,
        userIds: f.userIds.split(',').map((s: string) => Number(s.trim())).filter((n: number) => Number.isInteger(n) && n > 0),
        enabled: f.enabled
      };
      if (isNew) await post('/api/admin/announcements', body);
      else await put(`/api/admin/announcements/${a.id}`, body);
      toast(L('ذخیره شد', 'Saved'));
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={isNew ? L('اطلاعیهٔ جدید', 'New announcement') : L('ویرایش اطلاعیه', 'Edit announcement')} footer={<><Button variant="primary" loading={busy} disabled={!f.title} onClick={save}>{L('ذخیره', 'Save')}</Button><Button variant="ghost" onClick={onClose}>{L('انصراف', 'Cancel')}</Button></>}>
      <div className="space-y-3">
        <Field label={L('عنوان', 'Title')}><Input value={f.title} onChange={(e) => set('title', e.target.value)} /></Field>
        <Field label={L('متن', 'Body')}><Textarea rows={4} value={f.body} onChange={(e) => set('body', e.target.value)} /></Field>
        <Field label={L('پروتکل‌های هدف (خالی = همه)', 'Target protocols (empty = all)')}>
          <div className="flex flex-wrap gap-1.5">
            {PROTOS.map((p) => (
              <button key={p} type="button" onClick={() => set('protocols', f.protocols.includes(p) ? f.protocols.filter((x) => x !== p) : [...f.protocols, p])}
                className={`ltr rounded-lg border px-2.5 py-1 text-xs ${f.protocols.includes(p) ? 'border-accent/70 bg-accent/10 text-accent' : 'border-line text-muted'}`}>{p}</button>
            ))}
          </div>
        </Field>
        <Field label={L('شناسهٔ کاربران هدف (خالی = همه)', 'Target user ids (empty = all)')} hint={L('با ویرگول جدا کنید.', 'Separate ids with commas.')}>
          <Input className="ltr" value={f.userIds} onChange={(e) => set('userIds', e.target.value)} placeholder="12, 34" />
        </Field>
        <Toggle checked={f.enabled} onChange={(v) => set('enabled', v)} label={L('فعال', 'Enabled')} />
        {err && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{err}</div>}
      </div>
    </Modal>
  );
}
