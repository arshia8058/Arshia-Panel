import { useApi } from '../lib/hooks';
import { Card, EmptyState, Loading, PageHeader } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, dateTime } from '../lib/format';

const LABELS: Record<string, [string, string]> = {
  'credit.add': ['افزایش اعتبار', 'Credit added'],
  'credit.reduce': ['کاهش اعتبار', 'Credit reduced'],
  'credit.set': ['تعیین اعتبار', 'Credit set'],
  'quota.reserve': ['رزرو اعتبار برای کاربر', 'Credit reserved'],
  'quota.release': ['آزادسازی اعتبار منقضی', 'Credit released on expiry'],
  'user.create': ['ساخت کاربر', 'User created'],
  'user.delete': ['حذف کاربر', 'User deleted'],
  'user.quota_add': ['افزایش حجم کاربر', 'User quota added'],
  'user.quota_cut': ['کاهش حجم کاربر', 'User quota reduced'],
  'operator.disable': ['غیرفعال‌شدن اپراتور', 'Operator disabled'],
  'operator.enable': ['فعال‌شدن اپراتور', 'Operator enabled']
};

/** The operator's own append-only history. It cannot be edited or deleted from here. */
export function MyHistoryPage() {
  const { data } = useApi<any>('/api/admin/my/ledger?pageSize=200', { interval: 60_000 });
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('اپراتور', 'Operator')} title={L('تاریخچهٔ فعالیت', 'Activity history')} desc={L('همهٔ تغییرات اعتبار و کاربران شما، فقط خواندنی.', 'Every credit and user change of your account. Read-only.')} />
      {!data ? <Loading /> : !data.items.length ? <EmptyState title={L('تاریخچه‌ای نیست', 'No history')} /> : (
        <Card bodyClass="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-muted"><tr className="border-b border-line"><th className="p-3 text-start">{L('عملیات', 'Action')}</th><th className="p-3 text-start">{L('حجم قبل', 'Before')}</th><th className="p-3 text-start">{L('حجم بعد', 'After')}</th><th className="p-3 text-start">{L('توضیح', 'Detail')}</th><th className="p-3 text-start">{L('زمان', 'Time')}</th></tr></thead>
              <tbody>
                {data.items.map((e: any) => (
                  <tr key={e.id} className="border-b border-line/50 last:border-0">
                    <td className="p-3">{L(...(LABELS[e.action] ?? [e.action, e.action]))}</td>
                    <td className="ltr p-3">{e.bytesBefore ? bytes(e.bytesBefore) : '—'}</td>
                    <td className="ltr p-3">{e.bytesAfter ? bytes(e.bytesAfter) : '—'}</td>
                    <td className="p-3 text-muted">{e.detail || '—'}</td>
                    <td className="p-3 text-muted">{dateTime(e.ts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
