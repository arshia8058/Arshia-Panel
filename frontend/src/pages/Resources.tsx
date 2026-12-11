import { useApi } from '../lib/hooks';
import { Badge, Card, Loading } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, duration, fa, dateTime } from '../lib/format';

/** Percent bar used by the RAM/CPU/disk cards. */
function Bar({ pct, tone }: { pct: number; tone?: 'accent' | 'warn' | 'bad' }) {
  const color = tone === 'bad' || pct >= 90 ? 'bg-bad' : tone === 'warn' || pct >= 75 ? 'bg-warn' : 'bg-gradient-to-l from-accent to-emerald-400';
  return (
    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-line/60">
      <div className={`h-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, pct)).toFixed(1)}%` }} />
    </div>
  );
}

function KV({ k, v, hint }: { k: string; v: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line/50 py-1.5 last:border-0">
      <span className="text-xs text-muted">{k}</span>
      <span className="ltr text-end text-sm">{v}{hint && <div className="text-[11px] text-muted">{hint}</div>}</span>
    </div>
  );
}

const scopeBadge = (s: string) => (s === 'container' ? <Badge tone="accent">{L('کانتینر', 'container')}</Badge> : <Badge>{L('میزبان (بدون محدودیت)', 'host (no limit)')}</Badge>);
const limitText = (status: string, limit: number | null) =>
  status === 'set' && limit != null ? bytes(limit) : status === 'unlimited' ? L('نامحدود', 'unlimited') : L('قابل تشخیص نیست', 'not detectable');

export function ResourcesPanel() {
  const { data: r, error, reload } = useApi<any>('/api/admin/system/resources', { interval: 10_000 });
  if (error && !r) return <Card title={L('منابع کانتینر', 'Container resources')}><div className="text-xs text-bad">{error}</div><button className="mt-2 text-xs text-accent" onClick={reload}>{L('تلاش مجدد', 'Retry')}</button></Card>;
  if (!r) return <Loading />;
  const m = r.memory;
  const c = r.cpu;
  const d = r.disk;
  const ct = r.container;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-3">
        {/* RAM */}
        <Card title={L('حافظه (RAM)', 'Memory (RAM)')} action={scopeBadge(m.scope)}>
          <div className="text-2xl font-bold">{bytes(m.used)} <span className="text-sm font-normal text-muted">/ {bytes(m.total)}</span></div>
          <Bar pct={m.pct} />
          <div className="mt-1 flex justify-between text-[11px] text-muted"><span>{L('مصرف', 'used')} {fa(m.pct)}٪</span><span>{L('آزاد', 'free')} {bytes(m.free)}</span></div>
          <div className="mt-2">
            <KV k={L('محدودیت حافظه', 'memory limit')} v={limitText(m.limitStatus, m.limit)} hint={m.cgroupVersion ? `cgroup ${m.cgroupVersion}` : L('cgroup خوانده نشد', 'cgroup not readable')} />
            <KV k={L('Cache قابل بازپس‌گیری', 'reclaimable cache')} v={m.cache != null ? bytes(m.cache) : L('قابل تشخیص نیست', 'not detectable')} />
            <KV k={L('Working set', 'working set')} v={m.workingSet != null ? bytes(m.workingSet) : '—'} />
            {m.swapLimit != null && <KV k="Swap" v={`${bytes(m.swapUsed ?? 0)} / ${bytes(m.swapLimit)}`} />}
            <KV k={L('رم میزبان (مرجع)', 'host RAM (reference)')} v={bytes(m.hostTotal)} />
          </div>
        </Card>

        {/* CPU */}
        <Card title={L('پردازنده (CPU)', 'CPU')} action={scopeBadge(c.scope)}>
          <div className="text-2xl font-bold">{c.pct != null ? `${fa(c.pct)}٪` : '—'} <span className="text-sm font-normal text-muted">{fa(c.effective)} {L('هسته', 'cores')}</span></div>
          <Bar pct={c.pct ?? 0} />
          <div className="mt-1 flex justify-between text-[11px] text-muted"><span>{L('میزبان', 'host')}: {fa(c.hostCores)} {L('هسته', 'cores')}</span><span className="ltr">load {c.load.map((x: number) => x.toFixed(2)).join(' / ')}</span></div>
          <div className="mt-2">
            <KV k={L('سهمیهٔ CPU', 'CPU quota')} v={c.quota != null ? `${fa(c.quota)} ${L('هسته', 'cores')}` : L('نامحدود', 'unlimited')} hint={c.quotaUs != null && c.periodUs ? `cpu.max ${c.quotaUs}/${c.periodUs}` : undefined} />
            <KV k={L('وزن / Shares', 'weight / shares')} v={c.weight != null ? String(c.weight) : L('پیش‌فرض', 'default')} />
            <KV k="cpuset" v={<code className="text-xs">{c.cpusetList ?? L('همهٔ هسته‌ها', 'all host cores')}</code>} />
            <KV k={L('مدل CPU', 'CPU model')} v={c.model ? <span className="ltr text-xs">{c.model}</span> : L('قابل تشخیص نیست', 'not detectable')} hint={c.mhz ? `${fa(c.mhz)} MHz` : undefined} />
          </div>
          {c.perCore.some((x: number | null) => x != null) && (
            <div className="mt-2 flex flex-wrap gap-1">
              {c.perCore.map((p: number | null, i: number) => (
                <div key={i} className="w-10 rounded border border-line/60 px-1 py-0.5 text-center text-[10px]" title={`cpu${i}: ${p ?? '—'}%`}>
                  <div className="text-muted">c{i}</div>
                  <div>{p != null ? `${Math.round(p)}` : '—'}</div>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Disk */}
        <Card
          title={L('فضای ذخیره‌سازی', 'Storage')}
          action={d.scope === 'host-shared' ? <Badge tone="warn">{L('مشترک با میزبان', 'shared with host')}</Badge> : d.scope === 'container' ? <Badge tone="accent">{L('اختصاصی کانتینر', 'container')}</Badge> : <Badge>{L('دامنه نامشخص', 'scope unknown')}</Badge>}
        >
          <div className="text-2xl font-bold">{bytes(d.used)} <span className="text-sm font-normal text-muted">/ {bytes(d.total)}</span></div>
          <Bar pct={d.pct} />
          <div className="mt-1 flex justify-between text-[11px] text-muted"><span>{L('مصرف', 'used')} {fa(d.pct)}٪</span><span>{L('آزاد', 'free')} {bytes(d.free)}</span></div>
          <div className="mt-2">
            <KV k={L('مسیر', 'path')} v={<code className="text-xs">{d.path}</code>} />
            <KV k={L('فایل‌سیستم', 'filesystem')} v={d.fstype ?? L('قابل تشخیص نیست', 'not detectable')} hint={d.device ? `${d.device} · ${d.mount}` : undefined} />
            <KV k={L('فضای واقعاً قابل نوشتن', 'actually writable')} v={bytes(d.usableFree ?? d.free)} hint={d.reservedBytes ? `${L('ذخیره‌شده برای root', 'reserved for root')}: ${bytes(d.reservedBytes)}` : undefined} />
            {d.inodes ? <KV k={L('Inode', 'inodes')} v={`${fa(d.inodes.used)} / ${fa(d.inodes.total)} · ${fa(d.inodes.pct)}٪`} hint={L('مصرف جدول inode', 'inode table usage')} /> : <KV k="Inode" v={L('گزارش نمی‌شود', 'not reported')} />}
            {d.allocatedBytes != null && <KV k={L('فضای اختصاص‌یافته به کانتینر', 'allocated to container')} v={bytes(d.allocatedBytes)} hint={d.allocatedSource ?? undefined} />}
            {d.hostTotal != null && d.hostTotal !== d.total && <KV k={L('کل دیسک میزبان (مرجع)', 'host disk (reference)')} v={bytes(d.hostTotal)} />}
            {(d.notes ?? []).map((n: string) => <div key={n} className="mt-1 text-[11px] leading-relaxed text-muted">{n}</div>)}
          </div>
          <div className="mt-2 max-h-40 overflow-auto">
            {d.breakdown.length === 0 && <div className="py-2 text-[11px] text-muted">{d.breakdownScanning ? L('در حال اندازه‌گیری…', 'measuring…') : L('اندازه‌ای ثبت نشده', 'nothing measured yet')}</div>}
            {d.breakdown.map((b: any) => (
              <div key={b.label} className="flex justify-between border-b border-line/40 py-1 text-xs last:border-0">
                <span className="ltr text-muted">{b.label}</span>
                <span className="ltr">{bytes(b.bytes)} <span className="text-muted">· {fa(b.files)}</span></span>
              </div>
            ))}
          </div>
          {d.breakdownAt && <div className="mt-1 text-[10px] text-muted">{L('اندازه‌گیری', 'measured')}: {ago(d.breakdownAt)}{d.breakdownScanning ? ` · ${L('در حال به‌روزرسانی', 'refreshing')}` : ''}</div>}
        </Card>
      </div>

      {/* container info */}
      <Card title={L('اطلاعات محیط اجرا', 'Runtime & container')} action={<span className="text-[11px] text-muted">{L('به‌روزرسانی', 'updated')} {ago(r.at)}</span>}>
        <div className="grid gap-x-6 md:grid-cols-2 xl:grid-cols-3">
          <div>
            <KV k={L('نوع محیط', 'runtime')} v={ct.runtime ? <Badge tone="accent">{ct.runtime}</Badge> : L('قابل تشخیص نیست', 'not detectable')} hint={ct.runtimeDetail[0]} />
            <KV k={L('سیستم‌عامل', 'OS')} v={<span className="ltr text-xs">{ct.os}</span>} />
            <KV k={L('کرنل', 'kernel')} v={<code className="text-xs">{ct.kernel}</code>} />
            <KV k={L('معماری', 'architecture')} v={<span className="ltr">{ct.arch}</span>} />
            <KV k={L('نام میزبان', 'hostname')} v={<span className="ltr">{ct.hostname}</span>} />
          </div>
          <div>
            <KV k={L('آپتایم سیستم', 'host uptime')} v={duration(ct.hostUptimeSec)} />
            <KV k={L('آپتایم پنل', 'panel uptime')} v={duration(ct.panelUptimeSec)} />
            <KV k={L('شروع کانتینر (PID 1)', 'container start (PID 1)')} v={ct.startedAt ? dateTime(ct.startedAt) : L('قابل تشخیص نیست', 'not detectable')} hint={ct.startedAt ? ago(ct.startedAt) : undefined} />
            <KV k={L('پردازش‌های فعال', 'processes')} v={ct.processes != null ? fa(ct.processes) : '—'} hint={ct.pidsMax != null ? `${L('سقف', 'limit')} ${fa(ct.pidsMax)}` : undefined} />
            <KV k={L('فایل‌های باز', 'open files')} v={ct.openFiles != null ? fa(ct.openFiles) : '—'} hint={ct.openFilesMax != null ? `${L('سقف', 'limit')} ${fa(ct.openFilesMax)}` : undefined} />
          </div>
          <div>
            <KV k={L('نسخهٔ cgroups', 'cgroup version')} v={ct.cgroupVersion ?? L('شناسایی نشد', 'not detected')} />
            <KV k={L('کاربر', 'uid')} v={`${ct.uid ?? '—'}${ct.root ? ' (root)' : ''}`} />
            <KV k={L('کل RAM کانتینر', 'container RAM')} v={bytes(m.total)} hint={m.scope === 'container' ? undefined : L('محدودیتی اعمال نشده', 'no limit applied')} />
            {ct.allocation?.memoryBytes != null && <KV k={L('RAM اختصاص‌یافته', 'allocated RAM')} v={bytes(ct.allocation.memoryBytes)} hint={ct.allocation.source} />}
            {ct.allocation?.cpuPercent != null && <KV k={L('CPU اختصاص‌یافته', 'allocated CPU')} v={`${fa(ct.allocation.cpuPercent)}٪`} hint={ct.allocation.source} />}
            <KV k={L('هسته‌های مؤثر', 'effective cores')} v={fa(c.effective)} />
          </div>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-muted"><tr className="border-b border-line"><th className="p-1.5 text-start">{L('محدودیت', 'limit')}</th><th className="p-1.5 text-start">{L('مقدار', 'value')}</th><th className="p-1.5 text-start">{L('منبع', 'source')}</th></tr></thead>
            <tbody>
              {ct.limits.map((l: any) => (
                <tr key={l.name} className="border-b border-line/50 last:border-0">
                  <td className="p-1.5"><code className="ltr">{l.name}</code></td>
                  <td className="p-1.5 ltr">{l.value}</td>
                  <td className="p-1.5 text-muted">{l.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {ct.runtimeDetail.length > 1 && <ul className="mt-2 list-disc ps-5 text-[11px] text-muted">{ct.runtimeDetail.slice(1).map((x: string) => <li key={x}>{x}</li>)}</ul>}
      </Card>
    </div>
  );
}

const reachBadge = (r: string) => {
  switch (r) {
    case 'external_confirmed':
      return <Badge tone="ok">{L('دسترسی خارجی تأیید شد', 'external: confirmed')}</Badge>;
    case 'external_failed':
      return <Badge tone="bad">{L('دسترسی خارجی ناموفق', 'external: failed')}</Badge>;
    case 'unverified':
      return <Badge tone="warn">{L('تأییدنشده', 'unverified')}</Badge>;
    default:
      return <Badge>{L('غیرقابل بررسی', 'uncheckable')}</Badge>;
  }
};

function PortTable({ rows, empty }: { rows: any[]; empty: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs text-muted">
          <tr className="border-b border-line">
            <th className="p-2 text-start">{L('پورت', 'port')}</th>
            <th className="p-2 text-start">{L('آدرس', 'address')}</th>
            <th className="p-2 text-start">{L('سرویس / پردازش', 'service / process')}</th>
            <th className="p-2 text-start">{L('وضعیت', 'status')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={4} className="p-4 text-center text-xs text-muted">{empty}</td></tr>}
          {rows.map((p) => (
            <tr key={`${p.protocol}-${p.address}-${p.port}`} className="border-b border-line/60 last:border-0">
              <td className="p-2"><span className="ltr font-semibold">{p.port}</span><span className="ms-1 text-[10px] text-muted">{p.protocol.toUpperCase()}</span></td>
              <td className="p-2"><code className="ltr text-xs">{p.address}</code>{p.wildcard && <span className="ms-1 text-[10px] text-muted">{L('همهٔ اینترفیس‌ها', 'all interfaces')}</span>}</td>
              <td className="p-2"><div className="ltr text-xs">{p.service ?? '—'}</div>{p.process && <div className="ltr text-[11px] text-muted">{p.process}{p.pid ? ` (${p.pid})` : ''}</div>}</td>
              <td className="p-2">{reachBadge(p.reach)}<div className="mt-0.5 max-w-[260px] text-[11px] text-muted">{p.reachDetail}</div></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PortsPanel() {
  const { data: p, error, reload } = useApi<any>('/api/admin/ports', { interval: 30_000 });
  if (error && !p) return <Card title={L('وضعیت شبکه و پورت‌ها', 'Network & ports')}><div className="text-xs text-bad">{error}</div><button className="mt-2 text-xs text-accent" onClick={reload}>{L('تلاش مجدد', 'Retry')}</button></Card>;
  if (!p) return <Loading />;
  const tcp = p.listening.filter((x: any) => x.protocol === 'tcp');
  const udp = p.udp.filter((x: any) => x.protocol === 'udp');
  const ok = tcp.filter((x: any) => x.reach === 'external_confirmed').length;
  return (
    <Card
      title={L('وضعیت شبکه و پورت‌های سرور', 'Network & server ports')}
      action={<span className="text-[11px] text-muted">{L('به‌روزرسانی', 'updated')} {ago(p.at)} · {L('عمومی', 'public')}: <code className="ltr">{p.publicHost ?? '—'}</code></span>}
    >
      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        <Badge tone={p.tcpSupported ? 'ok' : 'bad'}>TCP {p.tcpSupported ? L('پشتیبانی می‌شود', 'supported') : L('قابل خواندن نیست', 'unreadable')}: {fa(tcp.length)} {L('پورت', 'ports')}</Badge>
        <Badge tone={p.udpSupported ? 'ok' : 'bad'}>UDP {p.udpSupported ? L('پشتیبانی می‌شود', 'supported') : L('قابل خواندن نیست', 'unreadable')}: {fa(udp.length)} {L('سوکت', 'sockets')}</Badge>
        <Badge tone={p.checkerConfigured ? 'ok' : 'warn'}>{p.checkerConfigured ? L('تست خارجی فعال', 'external checker on') : L('تست خارجی تنظیم نشده', 'no external checker')}</Badge>
        {p.refreshing && <Badge tone="warn">{L('در حال به‌روزرسانی', 'refreshing')}</Badge>}
        {ok > 0 && <Badge tone="ok">{fa(ok)} {L('تأییدشده از اینترنت', 'confirmed from internet')}</Badge>}
      </div>
      <div className="space-y-3">
        <div>
          <div className="mb-1 text-xs font-medium text-muted">TCP — {L('پورت‌های Listen', 'listening ports')}</div>
          <PortTable rows={tcp} empty={L('هیچ پورت TCP در حال Listen نیست.', 'No TCP port is listening.')} />
        </div>
        <div>
          <div className="mb-1 text-xs font-medium text-muted">UDP — {L('سوکت‌های فعال', 'active sockets')}</div>
          <PortTable rows={udp} empty={L('هیچ سوکت UDP فعالی خوانده نشد.', 'No UDP socket was read.')} />
        </div>
      </div>
      <ul className="mt-3 list-disc space-y-1 ps-5 text-[11px] text-muted">{p.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
    </Card>
  );
}