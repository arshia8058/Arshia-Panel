import { useState } from 'react';
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi } from '../lib/hooks';
import { post } from '../lib/api';
import { Badge, Button, Card, Loading, PageHeader, Tabs } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, dateTime, duration, fa, timeOnly } from '../lib/format';
import { Row } from './Dashboard';
import type { Can } from '../App';

const yes = (v: boolean | null | undefined) => <Badge tone={v ? 'ok' : v === false ? 'bad' : 'default'}>{v == null ? '—' : v ? L('بله', 'yes') : L('خیر', 'no')}</Badge>;

const RANGES = [
  { value: '1', label: L('۱ ساعت', '1 h') },
  { value: '6', label: L('۶ ساعت', '6 h') },
  { value: '24', label: L('۲۴ ساعت', '24 h') },
  { value: '168', label: L('۷ روز', '7 d') }
];

const CHECK_LABEL: Record<string, [string, string]> = {
  memory: ['حافظه', 'Memory'],
  disk: ['دیسک', 'Disk'],
  xray: ['Xray', 'Xray'],
  mtproto: ['MTProto', 'MTProto'],
  errors: ['خطای یک ساعت اخیر', 'Errors, last hour'],
  backup: ['پشتیبان زمان‌بندی‌شده', 'Scheduled backup']
};

const STATUS: Record<string, { tone: 'ok' | 'warn' | 'bad' | 'default'; label: [string, string] }> = {
  ok: { tone: 'ok', label: ['سالم', 'ok'] },
  warn: { tone: 'warn', label: ['هشدار', 'warn'] },
  bad: { tone: 'bad', label: ['مشکل', 'bad'] },
  off: { tone: 'default', label: ['خاموش', 'off'] }
};

function checkValue(c: any): string {
  if (c.value == null) return '—';
  if (c.id === 'memory' || c.id === 'disk') return `${fa(c.value)}%`;
  if (c.id === 'errors') return fa(c.value);
  if (c.id === 'backup') return ago(c.value);
  return '—';
}

export function HealthPage({ can }: { can: Can }) {
  const [hours, setHours] = useState(24);
  const { data: d, reload } = useApi<any>(`/api/admin/system?hours=${hours}`, { interval: 30_000 });
  if (!d) return <Loading />;
  const c = d.capabilities;
  const overall = STATUS[d.healthStatus] ?? STATUS.ok;
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('سیستم', 'System')} title={L('سلامت سیستم', 'System health')} desc={L('قابلیت‌های میزبان در زمان اجرا اندازه‌گیری می‌شوند، نه فرض.', 'Host capabilities are measured at runtime, not assumed.')} actions={can('system.manage') && <Button icon="refresh" onClick={async () => { await post('/api/admin/system/capabilities'); reload(); }}>{L('بررسی مجدد', 'Re-detect')}</Button>} />
      <Card title={L('بررسی‌های سلامت', 'Health checks')} action={<Badge tone={overall.tone}>{L(...overall.label)}</Badge>}>
        <div className="space-y-2 text-sm">
          {(d.checks ?? []).map((ck: any) => {
            const st = STATUS[ck.status] ?? STATUS.off;
            const label = CHECK_LABEL[ck.id] ?? [ck.id, ck.id];
            return (
              <div key={ck.id} className="flex items-center justify-between gap-3 border-b border-line/50 py-1.5 last:border-0">
                <span className="text-muted">{L(...label)}</span>
                <span className="flex items-center gap-3">
                  <span className="ltr text-xs text-muted">{checkValue(ck)}</span>
                  <Badge tone={st.tone}>{L(...st.label)}</Badge>
                </span>
              </div>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] text-muted">{L('آستانه‌ها: حافظه ۸۵٪ هشدار و ۹۵٪ مشکل، دیسک ۹۰٪ و ۹۵٪، خطاها ۵ و ۲۰ در ساعت. مقدارها اندازه‌گیری واقعی همین سرور هستند.', 'Thresholds: memory 85 % warn / 95 % bad, disk 90 % / 95 %, errors 5 / 20 per hour. Every value is measured on this server.')}</p>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={L('قابلیت‌های میزبان', 'Host capabilities')}>
          {!c ? '—' : (
            <div className="space-y-2 text-sm">
              <Row k="Node.js" v={<span className="ltr">{c.node} · {c.platform}</span>} />
              <Row k="UID" v={<span className="ltr">{c.uid}{c.root ? ' (root)' : ''}</span>} />
              <Row k={L('محیط', 'Environment')} v={c.container ?? '—'} />
              <Row k={L('پورت اختصاصی', 'Allocated port')} v={c.allocatedPort ?? '—'} />
              <Row k={L('حافظه / CPU', 'Memory / CPUs')} v={`${bytes(c.memTotal)} / ${c.cpus}`} />
              <Row k={L('فضای آزاد دیسک', 'Free disk')} v={c.diskFreeBytes != null ? bytes(c.diskFreeBytes) : '—'} />
              <Row k={L('پوشهٔ داده قابل نوشتن', 'Data dir writable')} v={yes(c.dataDirWritable)} />
              <Row k={L('اجرای باینری در پوشهٔ داده', 'Exec binaries in data dir')} v={yes(c.execInDataDir)} />
              <Row k={L('دسترسی HTTPS خروجی', 'Outbound HTTPS')} v={yes(c.outboundHttps)} />
              <Row k={L('دسترسی به DC تلگرام', 'Telegram DC reachable')} v={yes(c.telegramDc)} />
              <Row k="/dev/net/tun" v={yes(c.tunDevice)} />
              <Row k="CAP_NET_ADMIN" v={yes(c.capNetAdmin)} />
              <ul className="list-disc space-y-1 ps-5 pt-2 text-xs text-muted">{c.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
              <div className="text-[11px] text-muted">{dateTime(c.checkedAt)}</div>
            </div>
          )}
        </Card>
        <Card title={L('سرویس‌ها و نسخه', 'Services & version')}>
          <div className="space-y-2 text-sm">
            <Row k={L('نسخه', 'Version')} v={<span className="ltr">v{d.version}</span>} />
            <Row k={L('دیتابیس', 'Database')} v={<span className="ltr">{d.dbDriver === 'node' ? 'node:sqlite' : 'sql.js (WASM)'} · schema {d.schemaVersion}</span>} />
            <Row k={L('کلید رمزگذاری', 'Encryption key')} v={d.keySource} />
            <Row k={L('آدرس پنل', 'Panel URL')} v={<span className="ltr text-xs">{d.panelUrl}</span>} />
            <Row k={L('آپتایم', 'Uptime')} v={duration((Date.now() - d.startedAt) / 1000)} />
            <Row k="Xray" v={<Badge tone={d.services.xray.state === 'running' ? 'ok' : 'bad'}>{d.services.xray.state} {d.services.xray.version ?? ''}</Badge>} />
            <Row k="MTProto" v={<Badge tone={d.services.mtproto.running ? 'ok' : 'default'}>{d.services.mtproto.detail}</Badge>} />
            <Row k={L('آدرس عمومی', 'Public address')} v={d.services.publicAddress.url ? <code className="ltr text-xs">{d.services.publicAddress.url}</code> : '—'} />
            <Row k={L('اتصال‌های فعال درگاه', 'Active gateway connections')} v={d.services.gateway.activeTunnels} />
            <Row k={L('بایت ورودی / خروجی درگاه', 'Gateway bytes in / out')} v={<span className="ltr">{bytes(d.services.gateway.bytesIn)} / {bytes(d.services.gateway.bytesOut)}</span>} />
            <Row k={L('پشتیبان زمان‌بندی‌شده', 'Scheduled backup')} v={d.backup?.enabled ? `${L('هر', 'every')} ${fa(d.backup.everyHours)} h · ${L('نگه‌داری', 'keep')} ${fa(d.backup.keep)}` : L('خاموش', 'off')} />
            <Row k={L('آخرین پشتیبان زمان‌بندی‌شده', 'Last scheduled backup')} v={d.backup?.lastRunAt ? ago(d.backup.lastRunAt) : '—'} />
            <Row k={L('پشتیبان بعدی', 'Next backup')} v={d.backup?.nextRunAt ? dateTime(d.backup.nextRunAt) : '—'} />
            {d.backup?.lastError && <div className="rounded-lg border border-bad/30 bg-bad/5 px-2 py-1.5 text-[11px] text-bad">{d.backup.lastError}</div>}
            <Row k={L('حافظهٔ پنل (RSS)', 'Panel RSS')} v={bytes(d.memory.rss)} />
            <Row k={L('بار سیستم', 'Load avg')} v={<span className="ltr">{d.os.load.map((x: number) => x.toFixed(2)).join(' / ')}</span>} />
          </div>
        </Card>
      </div>
      <Card title={L('منابع', 'Resources')} action={<Tabs value={String(hours)} onChange={(v) => setHours(Number(v))} items={RANGES} />}>
        {d.health.length < 2 ? <div className="py-8 text-center text-sm text-muted">{L('نمونه‌ها هر دقیقه ثبت می‌شوند…', 'Samples are recorded every minute…')}</div> : (
          <div className="ltr h-56"><ResponsiveContainer><AreaChart data={d.health.map((h: any) => ({ ...h, rssMb: Math.round(h.rss_bytes / 1048576) }))}><XAxis dataKey="ts" tickFormatter={timeOnly} fontSize={11} stroke="#6b7a70" /><YAxis fontSize={11} width={36} stroke="#6b7a70" /><Tooltip labelFormatter={(t) => timeOnly(Number(t))} contentStyle={{ background: '#111412', border: '1px solid #232b25' }} /><Area dataKey="cpu_pct" name="CPU %" stroke="#39ff88" fill="#39ff8833" /><Area dataKey="rssMb" name="RSS MB" stroke="#a78bfa" fill="#a78bfa22" /></AreaChart></ResponsiveContainer></div>
        )}
      </Card>
    </div>
  );
}
