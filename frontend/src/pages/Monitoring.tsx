import { useApi } from '../lib/hooks';
import { Badge, Card, Loading, PageHeader, StatCard } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes, dateTime } from '../lib/format';
import { Row } from './Dashboard';

const rate = (b: number) => `${bytes(b)}/s`;

export function MonitoringPage() {
  const { data: m } = useApi<any>('/api/admin/monitor', { interval: 5000 });
  if (!m) return <Loading />;
  const per = Object.entries(m.network.perProtocol as Record<string, any>);
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('سیستم', 'System')} title={L('مانیتورینگ', 'Monitoring')} desc={L('مقادیر زنده از سوکت‌ها و سیستم‌عامل؛ وضعیت پروتکل‌ها از آخرین تست واقعی. هیچ عددی تخمینی نیست.', 'Live values from sockets and the OS; protocol health from the last real test. No number is estimated.')} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="CPU" value={m.cpu.pct == null ? '—' : `${m.cpu.pct}%`} hint={<span className="ltr">load {m.cpu.load.map((x: number) => x.toFixed(2)).join(' / ')} · {m.cpu.cores} {m.cpu.scope === 'container' ? `cores (container; host ${m.cpu.hostCores})` : 'cores (host)'}</span>} />
        <StatCard label={L('حافظه', 'Memory')} value={<span className="ltr">{bytes(m.memory.used)} / {bytes(m.memory.total)}</span>} hint={`${m.memory.scope === 'container' ? L('سقف کانتینر', 'container limit') : L('میزبان', 'host')} · ${L('آزاد', 'free')} ${bytes(m.memory.free)} · ${L('پنل', 'panel')} ${bytes(m.memory.rss)}`} />
        <StatCard label={L('پهنای باند', 'Bandwidth')} value={m.network.rate ? <span className="ltr">↓ {rate(m.network.rate.down)}</span> : '—'} hint={m.network.rate ? <span className="ltr">↑ {rate(m.network.rate.up)}</span> : undefined} />
        <StatCard label={L('اتصال‌های فعال', 'Active connections')} value={m.network.activeTunnels + m.network.mtprotoActive} hint={`MTProto ${m.network.mtprotoActive}`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={L('سرویس‌ها', 'Services')}>
          <div className="space-y-2 text-sm">
            <Row k="Xray" v={<Badge tone={m.services.xray.state === 'running' ? 'ok' : 'bad'}>{m.services.xray.state === 'running' ? 'Fully Operational' : 'Service Offline'} · {m.services.xray.state}</Badge>} />
            <Row k={L('ری‌استارت Xray', 'Xray restarts')} v={m.services.xray.restarts} />
            <Row k="MTProto" v={<Badge tone={m.services.mtproto.running ? 'ok' : 'default'}>{m.services.mtproto.running ? 'Fully Operational' : 'Service Offline'}</Badge>} />
            <Row k={L('ربات', 'Bot')} v={<Badge tone={m.services.bot.enabled ? (m.services.bot.lastError ? 'warn' : 'ok') : 'default'}>{m.services.bot.enabled ? (m.services.bot.lastError || 'on') : 'off'}</Badge>} />
            <Row k={L('خطاها / هشدارها (۱ ساعت)', 'Errors / warnings (1 h)')} v={<span className="ltr">{m.errors.lastHour} / {m.errors.warnLastHour}</span>} />
          </div>
        </Card>
        <Card title={L('ترافیک هر پروتکل (از شروع پنل)', 'Per-protocol traffic (since start)')}>
          {!per.length ? <div className="py-4 text-center text-sm text-muted">{L('هنوز اتصالی نیست', 'No connections yet')}</div> : (
            <div className="space-y-2 text-sm">{per.map(([k, v]) => <Row key={k} k={k} v={<span className="ltr text-xs">{v.active} active · {v.total} total · ↓ {bytes(v.out)} · ↑ {bytes(v.in)}</span>} />)}</div>
          )}
        </Card>
      </div>
      <Card title={L('سلامت هر اینباند (آخرین تست واقعی)', 'Per-inbound health (last real test)')}>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          {m.inbounds.map((ib: any) => (
            <div key={ib.tag} className="flex items-center justify-between rounded border border-line p-2">
              <span className="ltr">{ib.protocol} · {ib.transport}</span>
              {!ib.enabled ? <Badge>{L('غیرفعال', 'disabled')}</Badge> : !ib.lastTest ? <Badge>Not Tested</Badge> : <Badge tone={ib.lastTest.ok ? 'ok' : 'bad'}>{ib.lastTest.ok ? `OK ${ib.lastTest.ms ?? ''} ms` : 'FAIL'} · {dateTime(ib.lastTest.at)}</Badge>}
            </div>
          ))}
        </div>
      </Card>
      <Card title={L('خطاهای اخیر', 'Recent errors')}>
        {!m.errors.recent.length ? <div className="py-4 text-center text-sm text-muted">{L('خطایی ثبت نشده', 'No errors recorded')}</div> : (
          <ul className="space-y-1 text-xs">{m.errors.recent.map((e: any, i: number) => <li key={i} className="ltr"><Badge tone={e.level === 'error' ? 'bad' : 'warn'}>{e.level}</Badge> {dateTime(e.ts)} [{e.category}] {e.message}</li>)}</ul>
        )}
      </Card>
    </div>
  );
}
