import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { Badge, Card, EmptyState, Loading, PageHeader, Pagination, Select, Tabs } from '../components/ui';
import { L } from '../lib/i18n';
import { dateTime } from '../lib/format';
import type { Can } from '../App';

export function LogsPage({ can }: { can: Can }) {
  const [tab, setTab] = useState<'activity' | 'events' | 'logins'>('activity');
  const [page, setPage] = useState(1);
  const [level, setLevel] = useState('');
  const url = tab === 'activity' ? `/api/admin/activity?page=${page}&pageSize=50` : tab === 'events' ? `/api/admin/events?page=${page}&pageSize=50${level ? `&level=${level}` : ''}` : can('admins.manage') ? '/api/admin/login-history' : '/api/auth/login-history';
  const { data } = useApi<any>(url, { interval: 30_000 });
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('پایش', 'Monitor')} title={L('گزارش فعالیت', 'Activity logs')} desc={L('هر اقدام مدیر، ربات و سیستم ثبت می‌شود. رمزها، توکن‌ها و UUIDها در گزارش‌ها حذف می‌شوند.', 'Every admin, bot and system action is recorded. Passwords, tokens and UUIDs are redacted.')} />
      <div className="flex flex-wrap gap-2">
        <Tabs value={tab} onChange={(v) => { setTab(v); setPage(1); }} items={[{ value: 'activity', label: L('ممیزی', 'Audit') }, { value: 'events', label: L('رخدادهای سیستم', 'System events') }, { value: 'logins', label: L('تاریخچهٔ ورود', 'Login history') }]} />
        {tab === 'events' && <Select value={level} onChange={(e) => setLevel(e.target.value)} className="w-32"><option value="">{L('همه', 'All')}</option><option value="error">error</option><option value="warn">warn</option><option value="info">info</option></Select>}
      </div>
      {!data ? <Loading /> : !data.items.length ? <EmptyState title={L('موردی نیست', 'Nothing yet')} /> : (
        <Card bodyClass="p-0">
          {data.items.map((r: any) => (
            <div key={r.id} className="ltr flex flex-wrap items-start gap-2 border-b border-line px-3 py-2 text-xs last:border-0">
              <span className="w-36 shrink-0 text-muted">{dateTime(r.ts)}</span>
              {tab === 'activity' && <><Badge>{r.actor_type}</Badge><b>{r.actor}</b><span>{r.action}</span>{r.target && <span className="text-accent">{r.target}</span>}{r.details && <span className="min-w-0 flex-1 truncate text-muted">{r.details}</span>}{r.ip && <span className="text-muted">{r.ip}</span>}</>}
              {tab === 'events' && <><Badge tone={r.level === 'error' ? 'bad' : r.level === 'warn' ? 'warn' : 'default'}>{r.level}</Badge><span className="text-muted">{r.category}</span><span className="min-w-0 flex-1 break-all">{r.message}</span></>}
              {tab === 'logins' && <><Badge tone={r.success ? 'ok' : 'bad'}>{r.success ? 'ok' : r.reason}</Badge><b>{r.username}</b><span className="text-muted">{r.ip}</span><span className="min-w-0 flex-1 truncate text-muted">{r.user_agent}</span></>}
            </div>
          ))}
          {data.total != null && <div className="border-t border-line p-3"><Pagination page={page} pageSize={50} total={data.total} onPage={setPage} /></div>}
        </Card>
      )}
    </div>
  );
}
