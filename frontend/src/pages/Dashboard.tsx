import { lazy, Suspense } from 'react';
import { useApi } from '../lib/hooks';
import { Card, ErrorBanner, Flag, Loading, PageHeader, StatCard, Badge } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, ago, duration, fa } from '../lib/format';
import { StatusLabel } from '../lib/common';
import { PortsPanel, ResourcesPanel } from './Resources';

// recharts (~370 KB) is loaded only after the numbers are on screen
const DashboardCharts = lazy(() => import('./DashboardCharts'));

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
        <StatCard label={L('اتصال‌های فعال', 'Active sessions')} value={fa(d.connections?.activeSessions ?? 0)} icon="activity" hint={L('نشست واقعی، نه تعداد IP', 'real sessions, not IPs')} />
        <StatCard label={L('IP عمومی منحصربه‌فرد', 'Unique public IPs')} value={fa(d.connections?.uniqueIps ?? 0)} />
        <StatCard label={L('ردشده بابت محدودیت (۲۴ ساعت)', 'Rejected by limit (24 h)')} value={fa(d.connections?.rejected24h ?? 0)} tone={d.connections?.rejected24h ? 'warn' : 'default'} />
        <StatCard label={L('اتصال نامشخص (IP مشترک)', 'Unattributed (shared IP)')} value={fa(d.connections?.shared ?? 0)} hint={L('هرگز حدسی قطع نمی‌شود', 'never killed on a guess')} />
        <StatCard label={L('معلق', 'Suspended')} value={fa(u.suspended)} />
        <StatCard label={L('منقضی', 'Expired')} value={fa(u.expired)} tone={u.expired ? 'bad' : 'default'} />
        <StatCard label={L('اتمام حجم', 'Limited')} value={fa(u.limited)} tone={u.limited ? 'warn' : 'default'} />
        <StatCard label={L('کانفیگ‌های فعال', 'Active configs')} value={fa(d.configs)} icon="config" />
        <StatCard label={L('ترافیک ۳۰ روز', 'Traffic (30 d)')} value={bytes(d.traffic30d.up + d.traffic30d.down)} hint={`↑ ${bytes(d.traffic30d.up)} ↓ ${bytes(d.traffic30d.down)}`} />
        <StatCard label={L('سرعت لحظه‌ای', 'Live rate')} value={`${bytes(d.liveRate.down)}/s`} hint={`↑ ${bytes(d.liveRate.up)}/s · ${fa(d.activeTunnels)} ${L('اتصال', 'conns')}`} />
        <StatCard label={L('آپتایم پنل', 'Panel uptime')} value={duration(d.system.uptimeSec)} />
        <StatCard label={L('حافظهٔ پنل', 'Panel memory')} value={bytes(d.system.rss)} hint={`${d.system.memScope === 'container' ? L('آزاد کانتینر', 'container free') : L('آزاد سیستم', 'host free')}: ${bytes(d.system.memFree)} / ${bytes(d.system.memTotal)}`} />
        <StatCard label={L('کل مصرف', 'Lifetime traffic')} value={bytes(d.lifetimeTraffic)} />
      </div>
      {d.specs && <SpecsCard s={d.specs} rss={d.system.rss} location={d.location} />}
      <ResourcesPanel />
      <PortsPanel />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title={L('وضعیت پروتکل‌ها', 'Protocol status')} className="lg:col-span-2" action={<button className="text-xs text-accent" onClick={() => navigate('protocols')}>{L('جزئیات', 'Details')}</button>}>
          <div className="divide-y divide-line">
            {d.protocols.map((p: any) => (
              <div key={p.name} className="flex items-center justify-between gap-3 py-2.5">
                <div>
                  <div className="ltr font-medium uppercase">{p.name}</div>
                  <div className="ltr text-start text-xs text-muted">{p.detail}</div>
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
      <Suspense fallback={<div className="card h-56 animate-pulse" />}>
        <DashboardCharts d={d} />
      </Suspense>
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

/** Real host specifications (read from the OS on every refresh). */
export function SpecsCard({ s, rss, location }: { s: any; rss: number; location?: any }) {
  const memUsed = s.memUsed ?? s.memTotal - s.memFree;
  const ctr = (scope: string) => (scope === 'container' ? L('کانتینر', 'container') : L('میزبان', 'host'));
  const memPct = s.memTotal ? (memUsed / s.memTotal) * 100 : 0;
  const diskPct = s.disk?.total ? ((s.disk.total - s.disk.free) / s.disk.total) * 100 : 0;
  const items: Array<[string, React.ReactNode, string?]> = [
    [L('پردازنده', 'CPU'), <span className="ltr">{s.cpuModel}</span>, `${fa(s.cores)} ${L('هسته', 'cores')} (${ctr(s.cpuScope)})${s.cpuScope === 'container' ? ` · ${L('میزبان', 'host')} ${fa(s.hostCores)}` : ''}${s.cpuMHz ? ` · ${fa(s.cpuMHz)} MHz` : ''}`],
    [L('حافظه', 'Memory'), <span className="ltr">{bytes(memUsed)} / {bytes(s.memTotal)}</span>, `${ctr(s.memScope)}${s.memScope === 'container' ? ` · ${L('رم میزبان', 'host RAM')} ${bytes(s.hostMemTotal)}` : ''} · ${L('پنل', 'panel')} ${bytes(rss)}`],
    [L('دیسک (پوشهٔ داده)', 'Disk (data dir)'), s.disk ? <span className="ltr">{bytes(s.disk.used ?? s.disk.total - s.disk.free)} / {bytes(s.disk.total)}</span> : '—', s.disk ? `${L('آزاد', 'free')} ${bytes(s.disk.free)}` : undefined],
    [L('شبکه (کل)', 'Network (total)'), s.net ? <span className="ltr">↓ {bytes(s.net.rx)} · ↑ {bytes(s.net.tx)}</span> : '—', s.net?.ifaces?.join(', ')],
    [L('آپتایم', 'Uptime'), duration(s.hostUptimeSec), `${L('پنل', 'panel')} ${duration(s.panelUptimeSec)}`],
    [L('سیستم‌عامل', 'OS'), <span className="ltr">{s.os}</span>, `${s.arch} · kernel ${s.kernel}${s.virt ? ` · ${s.virt}` : ''}`],
    ['Node.js', <span className="ltr">{s.node}</span>, s.xray ? `Xray ${s.xray}` : undefined],
    ...(location !== undefined ? [[L('موقعیت سرور', 'Server location'), <Flag c={location} withName />, location?.ip ? `GeoIP · ${location.ip}` : undefined] as [string, React.ReactNode, string?]] : [])
  ];
  return (
    <Card title={L('مشخصات سرور', 'Server specs')}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {items.map(([k, v, h]) => (
          <div key={k} className="min-w-0 rounded-xl border border-line/60 bg-panel2/40 p-3">
            <div className="text-[11px] text-muted">{k}</div>
            <div className="mt-1 truncate text-sm font-semibold" title={typeof v === 'string' ? v : undefined}>{v}</div>
            {h && <div className="mt-0.5 truncate text-[11px] text-muted">{h}</div>}
          </div>
        ))}
        <div className="min-w-0 rounded-xl border border-line/60 bg-panel2/40 p-3">
          <div className="text-[11px] text-muted">{L('مصرف منابع', 'Usage')}</div>
          <Meter label="RAM" pct={memPct} />
          {s.disk && <Meter label={L('دیسک', 'Disk')} pct={diskPct} />}
          <div className="ltr mt-1 text-[11px] text-muted">load {s.load.map((x: number) => x.toFixed(2)).join(' / ')}</div>
        </div>
      </div>
    </Card>
  );
}

function Meter({ label, pct }: { label: string; pct: number }) {
  return (
    <div className="mt-1.5">
      <div className="flex justify-between text-[11px]"><span className="text-muted">{label}</span><span className="num">{fa(Math.round(pct))}٪</span></div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line/60"><div className={pct > 90 ? 'h-full bg-bad' : pct > 75 ? 'h-full bg-warn' : 'h-full bg-gradient-to-l from-accent to-emerald-400'} style={{ width: `${Math.min(100, pct).toFixed(1)}%` }} /></div>
    </div>
  );
}
