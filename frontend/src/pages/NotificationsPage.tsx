import { useState } from 'react';
import { post } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, EmptyState, Loading, PageHeader, Tabs, cx, useToast } from '../components/ui';
import { Icon } from '../components/icons';
import { L } from '../lib/i18n';
import { ago, dateTime, fa } from '../lib/format';

type Level = 'info' | 'warn' | 'error';
const LEVELS: Array<{ value: Level; label: string; tone: 'accent' | 'warn' | 'bad' }> = [
  { value: 'info', label: L('اطلاع', 'Info'), tone: 'accent' },
  { value: 'warn', label: L('هشدار', 'Warning'), tone: 'warn' },
  { value: 'error', label: L('خطا', 'Error'), tone: 'bad' }
];

export function NotificationsPage() {
  const [level, setLevel] = useState<'' | Level>('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const url = `/api/admin/notifications?limit=200${level ? `&level=${level}` : ''}`;
  const { data, reload } = useApi<any>(url, { interval: 60_000 });

  const readOne = async (id: number) => {
    try {
      await post(`/api/admin/notifications/${id}/read`);
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const retry = async (id: number) => {
    setBusy(true);
    try {
      await post(`/api/admin/notifications/${id}/retry`);
      toast(L('ارسال مجدد انجام شد', 'Retry sent'));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const readAll = async () => {
    setBusy(true);
    try {
      await post('/api/admin/notifications/read');
      toast(L('همه خوانده شد', 'All marked as read'));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const unread = data?.unread ?? 0;
  const items: any[] = data?.items ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('پایش', 'Monitor')}
        title={L('اعلان‌ها', 'Notifications')}
        desc={L('هشدارها و رویدادهای مهم پنل. هر مورد را می‌توانید جداگانه یا یک‌جا خوانده‌شده کنید.', 'Panel alerts and important events. Mark each one as read, or all at once.')}
        actions={
          <Button variant="secondary" icon="check" loading={busy} disabled={!unread} onClick={readAll}>
            {L('خواندن همه', 'Mark all read')}
          </Button>
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Tabs
          value={level || 'all'}
          onChange={(v) => setLevel(v === 'all' ? '' : (v as Level))}
          items={[{ value: 'all', label: L('همه', 'All') }, ...LEVELS.map((l) => ({ value: l.value, label: l.label }))]}
        />
        {!!unread && <Badge tone="accent">{L(`${fa(unread)} خوانده‌نشده`, `${fa(unread)} unread`)}</Badge>}
      </div>
      {!data ? (
        <Loading />
      ) : !items.length ? (
        <EmptyState title={L('اعلانی نیست', 'No notifications')} />
      ) : (
        <Card bodyClass="p-0">
          {items.map((n: any) => {
            const tone = LEVELS.find((l) => l.value === n.level)?.tone ?? 'accent';
            return (
              <div key={n.id} className={cx('flex flex-wrap items-start gap-3 border-b border-line px-4 py-3 last:border-0', !n.read_at && 'bg-accent/5')}>
                <span className={cx('mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl', tone === 'bad' ? 'bg-bad/15 text-bad' : tone === 'warn' ? 'bg-warn/15 text-warn' : 'bg-accent/15 text-accent')}>
                  <Icon name={tone === 'bad' || tone === 'warn' ? 'alert' : 'activity'} className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={tone}>{n.level}</Badge>
                    <span className="min-w-0 break-words text-sm font-medium">{n.title}</span>
                    {!n.read_at && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" title={L('خوانده‌نشده', 'unread')} />}
                  </div>
                  {n.body && <div className="mt-1 whitespace-pre-wrap break-words text-xs leading-6 text-muted">{n.body}</div>}
                  <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-muted">
                    <span className="ltr">{n.kind}</span>
                    <span>·</span>
                    <span title={dateTime(n.ts)}>{ago(n.ts)}</span>
                    <span className="ltr">· {dateTime(n.ts)}</span>
                  </div>
                </div>
                <Button size="sm" variant="ghost" onClick={() => retry(n.id)}>
                  {L('ارسال مجدد', 'Retry')}
                </Button>
                {!n.read_at && (
                  <Button size="sm" variant="ghost" onClick={() => readOne(n.id)}>
                    {L('خوانده شد', 'Mark read')}
                  </Button>
                )}
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}
