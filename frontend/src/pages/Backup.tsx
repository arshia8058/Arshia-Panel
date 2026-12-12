import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put, withBase } from '../lib/api';
import { Button, Card, Field, Modal, PageHeader, Select, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, dateTime, fa } from '../lib/format';
import type { Can } from '../App';

/** Standalone backup page: users JSON export/import and full database snapshots. */
export function BackupPage({ can }: { can: Can }) {
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('سیستم', 'System')}
        title={L('پشتیبان و بازیابی', 'Backup & restore')}
        desc={L('دریافت و بازیابی کاربران، و نسخه‌های کامل دیتابیس. کلید رمزگذاری را جداگانه نگه دارید.', 'Export and restore users, and full database snapshots. Keep the encryption key separately.')}
      />
      {can('backup.manage') ? (
        <Backup />
      ) : (
        <Card>
          <div className="text-sm text-muted">{L('برای پشتیبان‌گیری دسترسی ندارید.', 'You do not have permission to manage backups.')}</div>
        </Card>
      )}
    </div>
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
        {snaps.data?.lastRestore && <div className={`mb-2 rounded-lg border px-2 py-1.5 text-[11px] ${snaps.data.lastRestore.ok ? 'border-ok/30 bg-ok/5 text-ok' : 'border-bad/30 bg-bad/5 text-bad'}`}>{snaps.data.lastRestore.ok ? L('آخرین بازیابی موفق بود', 'Last restore succeeded') : L('آخرین بازیابی ناموفق بود', 'Last restore failed')}: {snaps.data.lastRestore.file} {snaps.data.lastRestore.sudoku === 'not-in-backup' ? L('(بدون دادهٔ Sudoku در نسخه)', '(no Sudoku data in the snapshot)') : snaps.data.lastRestore.sudoku === 'restored' ? L('(Sudoku بازیابی شد)', '(Sudoku restored)') : ''} {snaps.data.lastRestore.error ? `— ${snaps.data.lastRestore.error}` : ''}</div>}
        <p className="mb-2 text-xs text-muted">{L('کلید رمزگذاری (data/secret.key) را هم جداگانه نگه دارید؛ بدون آن اطلاعات رمزگذاری‌شده روی سرور دیگر قابل خواندن نیست.', 'Also keep data/secret.key; without it the encrypted fields cannot be read on another server.')}</p>
        {snaps.data?.items.map((s: any) => (
          <div key={s.id} className="flex flex-wrap items-center gap-2 border-b border-line py-2 text-xs last:border-0">
            <span className="ltr min-w-0 flex-1 truncate">{s.file}</span><span className="text-muted">{bytes(s.size)} · {dateTime(s.ts)}{s.manifest?.sudokuAccounts != null ? ` · Sudoku: ${s.manifest.sudokuAccounts}` : ''}</span>
            {s.exists && <a className="text-accent" href={withBase(`/api/admin/backup/snapshots/${s.id}/download`)}>{L('دریافت', 'Download')}</a>}
            {s.exists && <Button size="sm" variant="ghost" onClick={async () => { if (await confirm({ title: L('بازیابی دیتابیس', 'Restore database'), message: L('دیتابیس و کاربران Sudoku فعلی با این نسخه جایگزین می‌شوند (نسخهٔ فعلی به‌صورت pre-restore نگه داشته می‌شود) و برنامه دوباره راه‌اندازی می‌شود.', 'The current database and Sudoku users are replaced (kept as .pre-restore) and the app restarts.'), danger: true })) { const r = await post<any>(`/api/admin/backup/snapshots/${s.id}/restore`, { confirm: true }); toast(r.restart); } }}>{L('بازیابی', 'Restore')}</Button>}
            <Button size="sm" variant="ghost" icon="trash" onClick={async () => { await del(`/api/admin/backup/snapshots/${s.id}`); snaps.reload(); }} />
          </div>
        ))}
      </Card>
      <Schedule />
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

/** Automatic snapshots: off by default, stored in the settings store, pruned to the kept count. */
type ScheduleDraft = Partial<{ enabled: boolean; everyHours: number; keep: number }>;

function Schedule() {
  const { data, reload } = useApi<any>('/api/admin/backup/schedule');
  // the form starts from the server values; `draft` holds only the fields the admin changed
  const [draft, setDraft] = useState<ScheduleDraft>({});
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const form = data ? { enabled: data.enabled, everyHours: data.everyHours, keep: data.keep, ...draft } : null;
  const save = async () => {
    if (!form) return;
    setSaving(true);
    try {
      await put('/api/admin/backup/schedule', form);
      toast(L('ذخیره شد', 'Saved'));
      setDraft({});
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card className="lg:col-span-2" title={L('پشتیبان زمان‌بندی‌شده', 'Scheduled backup')}>
      <p className="mb-3 text-xs text-muted">{L('نسخهٔ کامل دیتابیس در فاصلهٔ انتخابی ساخته می‌شود. نسخه‌های دستی هیچ‌وقت با این پاک‌سازی حذف نمی‌شوند.', 'A full database snapshot is created at the chosen interval. Snapshots you create by hand are never removed by this cleanup.')}</p>
      {!data || !form ? <div className="text-sm text-muted">…</div> : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel2/40 px-3 py-2 sm:col-span-2 lg:col-span-1">
            <span className="text-sm">{L('فعال', 'Enabled')}</span>
            <Toggle checked={form.enabled} onChange={(v) => setDraft({ ...draft, enabled: v })} label={L('پشتیبان زمان‌بندی‌شده', 'Scheduled backup')} />
          </div>
          <Field label={L('هر چند ساعت', 'Every (hours)')}>
            <Select value={String(form.everyHours)} onChange={(e) => setDraft({ ...draft, everyHours: Number(e.target.value) })}>
              {[1, 6, 12, 24, 48, 72, 168, 720].map((h) => <option key={h} value={h}>{fa(h)}</option>)}
            </Select>
          </Field>
          <Field label={L('تعداد نگه‌داری', 'Keep')} hint={L('از نسخه‌های زمان‌بندی‌شده', 'of the scheduled snapshots')}>
            <Select value={String(form.keep)} onChange={(e) => setDraft({ ...draft, keep: Number(e.target.value) })}>
              {[3, 7, 14, 30, 60].map((k) => <option key={k} value={k}>{fa(k)}</option>)}
            </Select>
          </Field>
          <div className="flex items-end">
            <Button variant="primary" disabled={saving} onClick={save}>{L('ذخیره', 'Save')}</Button>
          </div>
        </div>
      )}
      {data && (
        <div className="mt-3 grid gap-1 text-xs text-muted sm:grid-cols-2 lg:grid-cols-4">
          <div>{L('آخرین اجرا', 'Last run')}: {data.lastRunAt ? dateTime(data.lastRunAt) : '—'}</div>
          <div>{L('اجرای بعدی', 'Next run')}: {data.nextRunAt ? dateTime(data.nextRunAt) : '—'}</div>
          <div>{L('آخرین فایل', 'Latest file')}: {data.latest ? bytes(data.latest.size) : '—'}</div>
          <div>{L('وضعیت', 'State')}: {data.enabled ? (data.due ? L('در انتظار اجرا', 'due now') : L('فعال', 'active')) : L('خاموش', 'off')}</div>
        </div>
      )}
      {data?.lastError && <div className="mt-2 rounded-lg border border-bad/30 bg-bad/5 px-2 py-1.5 text-[11px] text-bad">{data.lastError}</div>}
    </Card>
  );
}
