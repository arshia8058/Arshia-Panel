import { Area, AreaChart, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi } from '../lib/hooks';
import { Card, ErrorBanner, Loading, PageHeader, StatCard, Badge } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, ago, duration, fa, timeOnly } from '../lib/format';
import { StatusLabel } from '../lib/common';

const COLORS = ['#39ff88', '#22c55e', '#60a5fa', '#f59e0b', '#a78bfa', '#f472b6'];

export function DashboardPage({ navigate }: { navigate: (r: string) => void }) {
  const { data: d, error, reload } = useApi<any>('/api/admin/dashboard', { interval: 15_000 });
  if (error && !d) return <ErrorBanner error={error} onRetry={reload} />;
  if (!d) return <Loading />;
  const u = d.users;
  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Arshia-Panel" title={L('داشبورد', 'Dashboard')} desc={L('همهٔ اعداد از داده‌های واقعی همین سرور خوانده می‌شوند.', 'Every number below is measured on this server.')} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
        <StatCard label={L('کل کاربران', 'Total users')} value={fa(u.total)} icon="users" />
        <StatCard label={L('فعال', 'Active')} value={fa(u.active + u.on_hold)} tone="ok" hint={u.on_hold ? `${fa(u.on_hold)} ${L('در انتظار اتصال', 'on hold')}` : undefined} />
        <StatCard label={L('آنلاین', 'Online now')} value={fa(d.online.count)} tone="accent" hint={d.online.measuredAt ? ago(d.online.measuredAt) : L('هنوز اندازه‌گیری نشده', 'not measured yet')} />
        <StatCard label={L('معلق', 'Suspended')} value={fa(u.suspended)} />
        <StatCard label={L('منقضی', 'Expired')} value={fa(u.expired)} tone={u.expired ? 'bad' : 'default'} />
        <StatCard label={L('اتمام حجم', 'Limited')} value={fa(u.limited)} tone={u.limited ? 'warn' : 'default'} />
        <StatCard label={L('کانفیگ‌های فعال', 'Active configs')} value={fa(d.configs)} icon="config" />
        <StatCard label={L('ترافیک ۳۰ روز', 'Traffic (30 d)')} value={bytes(d.traffic30d.up + d.traffic30d.down)} hint={`↑ ${bytes(d.traffic30d.up)} ↓ ${bytes(d.traffic30d.down)}`} />
        <StatCard label={L('سرعت لحظه‌ای', 'Live rate')} value={`${bytes(d.liveRate.down)}/s`} hint={`↑ ${bytes(d.liveRate.up)}/s · ${fa(d.activeTunnels)} ${L('اتصال', 'conns')}`} />
        <StatCard label={L('آپتایم پنل', 'Panel uptime')} value={duration(d.system.uptimeSec)} />
        <StatCard label={L('حافظهٔ پنل', 'Panel memory')} value={bytes(d.system.rss)} hint={`${L('آزاد سیستم', 'host free')}: ${bytes(d.system.memFree)}`} />
        <StatCard label={L('کل مصرف', 'Lifetime traffic')} value={bytes(d.lifetimeTraffic)} />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title={L('وضعیت پروتکل‌ها', 'Protocol status')} className="lg:col-span-2" action={<button className="text-xs text-accent" onClick={() => navigate('protocols')}>{L('جزئیات', 'Details')}</button>}>
          <div className="divide-y divide-line">
            {d.protocols.map((p: any) => (
              <div key={p.name} className="flex items-center justify-between gap-3 py-2.5">
                <div>
                  <div className="ltr font-medium uppercase">{p.name}</div>
                  <div className="text-xs text-muted">{p.detail}</div>
                </div>
                <StatusLabel label={p.label} />
              </div>
            ))}
          </div>
        </Card>
        <Card title={L('سرویس‌ها', 'Services')}>
          <div className="space-y-3 text-sm">
            <Row k="Xray-core" v={<Badge tone={d.services.xray.state === 'running' ? 'ok' : 'bad'}>{d.services.xray.state}{d.services.xray.version ? ` v${d.services.xray.version}` : ''}</Badge>} />
            {d.services.xray.error && <div className="text-xs text-bad">{d.services.xray.error}</div>}
            <Row k="MTProto" v={<Badge tone={d.services.mtproto.running ? 'ok' : 'default'}>{d.services.mtproto.detail}</Badge>} />
            <Row k={L('آدرس عمومی (IP:پورت مستقیم)', 'Public address (direct IP:port)')} v={d.services.publicAddress.url && d.services.publicAddress.source !== 'fallback' ? <code className="ltr text-xs">{d.services.publicAddress.url}</code> : <Badge tone="warn">{L('تشخیص داده نشد', 'not detected')}</Badge>} />
            <Row k={L('ربات تلگرام', 'Telegram bot')} v={<Badge tone={d.services.bot.enabled ? (d.services.bot.lastError ? 'warn' : 'ok') : 'default'}>{d.services.bot.enabled ? L('فعال', 'on') : L('خاموش', 'off')}</Badge>} />
            <Row k={L('بار سیستم', 'Load')} v={<span className="ltr">{d.system.load.map((x: number) => x.toFixed(2)).join(' / ')}</span>} />
          </div>
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title={L('CPU و اتصال‌ها (۶ ساعت)', 'CPU & connections (6 h)')} className="lg:col-span-2">
          {d.health.length < 2 ? (
            <div className="py-10 text-center text-sm text-muted">{L('نمونه‌ها هر دقیقه ثبت می‌شوند…', 'Samples are recorded every minute…')}</div>
          ) : (
            <div className="ltr h-48">
              <ResponsiveContainer>
                <AreaChart data={d.health}>
                  <XAxis dataKey="ts" tickFormatter={timeOnly} fontSize={11} stroke="#6b7a70" />
                  <YAxis fontSize={11} stroke="#6b7a70" width={32} />
                  <Tooltip labelFormatter={(t) => timeOnly(Number(t))} contentStyle={{ background: '#111412', border: '1px solid #232b25' }} />
                  <Area type="monotone" dataKey="cpu_pct" name="CPU %" stroke="#39ff88" fill="#39ff8833" />
                  <Area type="monotone" dataKey="conns" name={L('اتصال', 'conns')} stroke="#60a5fa" fill="#60a5fa22" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
        <Card title={L('توزیع پروتکل (کاربران)', 'Protocol distribution (users)')}>
          {!d.protocolDistribution.length ? (
            <div className="py-10 text-center text-sm text-muted">{L('هنوز کاربری نیست', 'No users yet')}</div>
          ) : (
            <div className="ltr h-48">
              <ResponsiveContainer>
                <PieChart>
                  <Pie data={d.protocolDistribution} dataKey="users" nameKey="protocol" innerRadius={45} outerRadius={70} paddingAngle={2}>
                    {d.protocolDistribution.map((_: any, i: number) => (
                      <Cell key={i} fill={COLORS[i % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={{ background: '#111412', border: '1px solid #232b25' }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={L('فعالیت‌های اخیر', 'Recent activity')} action={<button className="text-xs text-accent" onClick={() => navigate('logs')}>{L('همه', 'All')}</button>}>
          {!d.recentActivity.length ? <div className="text-sm text-muted">—</div> : d.recentActivity.map((a: any) => (
            <div key={a.id} className="flex justify-between gap-2 border-b border-line py-2 text-xs last:border-0">
              <span className="ltr truncate">{a.actor} · {a.action}{a.target ? ` · ${a.target}` : ''}</span>
              <span className="shrink-0 text-muted">{ago(a.ts)}</span>
            </div>
          ))}
        </Card>
        <Card title={`${L('اعلان‌ها', 'Notifications')}${d.notifications.unread ? ` (${fa(d.notifications.unread)})` : ''}`}>
          {!d.notifications.items.length ? <div className="text-sm text-muted">{L('اعلانی نیست', 'No notifications')}</div> : d.notifications.items.map((n: any) => (
            <div key={n.id} className="flex justify-between gap-2 border-b border-line py-2 text-xs last:border-0">
              <span className={n.level === 'error' ? 'text-bad' : n.level === 'warn' ? 'text-warn' : ''}>{n.title}</span>
              <span className="shrink-0 text-muted">{ago(n.ts)}</span>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}

export function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted">{k}</span>
      <span>{v}</span>
    </div>
  );
}
