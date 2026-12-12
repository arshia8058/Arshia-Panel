import { useApi } from '../lib/hooks';
import { Badge, Button, Card, Loading, PageHeader } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, fa } from '../lib/format';
import { OperatorBotCard } from '../components/OperatorBotCard';

/** The operator's own dashboard. It shows only its credit and its users; the owner dashboard stays separate. */
export function OperatorDashboard({ navigate }: { navigate: (r: string) => void }) {
  const { data } = useApi<any>('/api/admin/my/summary', { interval: 30_000 });
  if (!data) return <Loading />;
  const c = data.credit;
  const pct = c.total > 0 ? Math.min(100, (c.reserved / c.total) * 100) : 0;
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('داشبورد اپراتور', 'Operator dashboard')}
        title={L(`سلام ${data.username}`, `Hello ${data.username}`)}
        desc={L('اعتبار حجم، کاربران و مصرف شما. اعتبار را فقط مدیر اصلی تغییر می‌دهد.', 'Your credit, users and usage. Only the owner changes the credit.')}
        actions={<Button variant="primary" icon="plus" onClick={() => navigate('users')}>{L('ساخت کاربر', 'New user')}</Button>}
      />
      {data.nearLimit && (
        <div className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">
          {L('اعتبار آزاد شما کم است. برای افزایش اعتبار با مدیر اصلی تماس بگیرید.', 'Your free credit is low. Ask the owner to add credit.')}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card bodyClass="space-y-1">
          <div className="text-xs text-muted">{L('اعتبار کل', 'Total credit')}</div>
          <div className="ltr text-xl font-bold">{bytes(c.total)}</div>
        </Card>
        <Card bodyClass="space-y-1">
          <div className="text-xs text-muted">{L('اعتبار رزروشده', 'Reserved')}</div>
          <div className="ltr text-xl font-bold">{bytes(c.reserved)}</div>
        </Card>
        <Card bodyClass="space-y-1">
          <div className="text-xs text-muted">{L('اعتبار آزاد', 'Free')}</div>
          <div className={`ltr text-xl font-bold ${c.free <= 0 ? 'text-bad' : 'text-ok'}`}>{bytes(c.free)}</div>
        </Card>
        <Card bodyClass="space-y-1">
          <div className="text-xs text-muted">{L('مصرف واقعی کاربران', 'Real usage')}</div>
          <div className="ltr text-xl font-bold">{bytes(data.used)}</div>
        </Card>
      </div>
      <Card title={L('اعتبار', 'Credit')}>
        <div className="h-2.5 overflow-hidden rounded-full bg-panel2">
          <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
        </div>
        <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-muted">
          <span>{L('رزروشده', 'Reserved')}: {bytes(c.reserved)}</span>
          <span>{L('آزاد', 'Free')}: {bytes(c.free)}</span>
        </div>
      </Card>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat k={L('کل کاربران', 'All users')} v={data.counts.total} onClick={() => navigate('users')} />
        <Stat k={L('فعال', 'Active')} v={data.counts.active} tone="ok" />
        <Stat k={L('منقضی', 'Expired')} v={data.counts.expired} tone="bad" />
        <Stat k={L('حجم تمام‌شده', 'Quota used up')} v={data.counts.limited} tone="bad" />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => navigate('users')}>{L('کاربران من', 'My users')}</Button>
        <Button variant="ghost" onClick={() => navigate('my-history')}>{L('تاریخچه فعالیت', 'Activity history')}</Button>
      </div>
      <OperatorBotCard self />
    </div>
  );
}

function Stat({ k, v, tone, onClick }: { k: string; v: number; tone?: 'ok' | 'bad'; onClick?: () => void }) {
  return (
    <Card bodyClass="flex items-center justify-between" className={onClick ? 'cursor-pointer' : ''}>
      <span className="text-xs text-muted" onClick={onClick}>{k}</span>
      <Badge tone={tone ?? 'accent'}>{fa(v)}</Badge>
    </Card>
  );
}
