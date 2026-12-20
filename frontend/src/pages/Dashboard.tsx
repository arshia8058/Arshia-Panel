import { Suspense, lazy, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useApi } from '../lib/hooks';
import { Badge, ErrorBanner, Loading, PageHeader, cx } from '../components/ui';
import { Icon } from '../components/icons';
import { AreaChart, BarList } from '../components/charts';
import { L } from '../lib/i18n';
import { bytes, ago, duration, fa, timeOnly } from '../lib/format';
import { StatusLabel } from '../lib/common';

// Resources/ports are heavy and poll on their own; they load (and start polling) only when
// their collapsible section is first opened, not on every dashboard visit.
const ResourcesPanel = lazy(() => import('./Resources').then((m) => ({ default: m.ResourcesPanel })));
const PortsPanel = lazy(() => import('./Resources').then((m) => ({ default: m.PortsPanel })));

const formatFa = (n: number) => fa(n);

/**
 * A collapsed-by-default details section. The summary line keeps the key numbers visible so
 * decluttering never hides information; children mount only while open (so lazy panels inside
 * neither download nor poll until asked). Nothing is remembered between visits.
 */
function Collapsible({ title, summary, children }: { title: string; summary?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="card overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-3 px-4 py-3 text-start transition-colors hover:bg-s2/50"
      >
        <span className="min-w-0 truncate text-[13px] font-semibold text-fg">{title}</span>
        {summary ? <span className="ms-auto shrink-0 truncate text-[11.5px] text-fg3 num">{summary}</span> : null}
        <Icon name="down" className={cx('h-4 w-4 shrink-0 text-fg4 transition-transform duration-200', open && 'rotate-180')} />
      </button>
      {open && <div className="space-y-4 border-t border-line-soft p-4">{children}</div>}
    </section>
  );
}

export function DashboardPage({ navigate }: { navigate: (r: string) => void }) {
  const { data: d, error, reload } = useApi<any>('/api/admin/dashboard', { interval: 15_000 });
  // Hooks stay above the early returns below (hook order must not change when data arrives).
  const health = useMemo(() => (d?.health ?? []).map((h: any) => ({ t: h.ts, cpu: h.cpu_pct, conns: h.conns })), [d?.health]);
  const mix = useMemo(() => (d?.protocolDistribution ?? []).map((p: any) => ({ label: p.protocol, value: p.users })), [d?.protocolDistribution]);
  const chartSeries = useMemo(
    () => [
      { key: 'cpu', label: 'CPU %', color: 'rgb(var(--accent))' },
      { key: 'conns', label: L('اتصال', 'conns'), color: 'rgb(var(--accent2))' }
    ],
    []
  );
  // Each protocol keeps one recognisable colour. The neon green stays the product identity, so these are
  // category markers only — the reading order of the chart is still "green first, then everything else".
  const protocolColor = useMemo(
    () => (label: string) =>
      (({ vless: 'rgb(var(--accent))', vmess: 'rgb(var(--accent2))', trojan: 'rgb(var(--accent3))', shadowsocks: 'rgb(var(--accent4))', mtproto: 'rgb(var(--warn))', sudoku: 'rgb(var(--accent3))' } as Record<string, string>)[
        String(label).toLowerCase()
      ] ?? 'rgb(var(--line-strong))'),
    []
  );
  if (error && !d) return <ErrorBanner error={error} onRetry={reload} />;
  if (!d) return <Loading />;
  const u = d.users;
  const traffic = bytes(d.traffic30d.up + d.traffic30d.down);
  const xrayState = d.services?.xray?.state;
  // Services count from the real states (was a hardcoded 3/4): xray running, mtproto running,
  // bot enabled, public address actually detected (not the fallback).
  const servicesUp = [
    xrayState === 'running',
    !!d.services?.mtproto?.running,
    !!d.services?.bot?.enabled,
    !!(d.services?.publicAddress?.url && d.services.publicAddress.source !== 'fallback')
  ].filter(Boolean).length;
  const total = Math.max(1, u.total);
  const seg = (n: number) => `${(n / total) * 100}%`;

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="Overview · Arshia-Panel"
        title={L('داشبورد', 'Dashboard')}
        desc={L('همهٔ اعداد از داده‌های واقعی همین سرور خوانده می‌شوند.', 'Every number below is measured on this server.')}
      />

      {/* status strip: the one question a dashboard must answer first — is the service healthy? */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          {
            k: L('هستهٔ Xray', 'Xray core'),
            v: xrayState === 'running' ? L('در حال اجرا', 'Running') : xrayState === 'stopped' ? L('متوقف', 'Stopped') : L('نامشخص', 'Unknown'),
            tone: xrayState === 'running' ? 'ok' : xrayState === 'stopped' ? 'bad' : 'warn',
            hint: d.version ? `v${d.version}` : ''
          },
          { k: L('اتصال‌های فعال', 'Active connections'), v: fa(d.activeTunnels ?? 0), tone: 'accent', hint: L(`${fa(d.online?.count ?? 0)} کاربر آنلاین`, `${fa(d.online?.count ?? 0)} users online`) },
          { k: L('نرخ زنده', 'Live rate'), v: `${bytes(d.liveRate.down)}/s`, hint: `↑ ${bytes(d.liveRate.up)}/s`, ltr: true },
          { k: L('کاربران', 'Users'), v: fa(u.total), tone: 'default', hint: L(`${fa(u.active)} فعال`, `${fa(u.active)} active`) }
        ].map((it) => (
          <div key={it.k} className="relative flex min-w-0 flex-col gap-1 overflow-hidden rounded-lg border border-line-soft bg-s1 px-4 py-3.5">
            <span className={cx('absolute inset-y-0 start-0 w-[2px]', it.tone === 'ok' ? 'bg-ok' : it.tone === 'bad' ? 'bg-bad' : it.tone === 'warn' ? 'bg-warn' : it.tone === 'accent' ? 'bg-accent' : 'bg-line')} aria-hidden />
            <span className="truncate text-[11px] font-medium uppercase tracking-[0.06em] text-fg4">{it.k}</span>
            <span className="truncate text-[19px] font-semibold leading-tight tracking-tight text-fg num" dir={(it as any).ltr ? 'ltr' : undefined}>{it.v}</span>
            {it.hint && <span className="truncate text-[11.5px] text-fg3 num" dir={(it as any).ltr ? 'ltr' : undefined}>{it.hint}</span>}
          </div>
        ))}
      </div>

      <div className="board">
        {/* ---------- band 1: traffic + users ---------- */}
        <div className="band lg:grid-cols-[1.62fr_1fr]">
          <section className="cell">
            <div className="flex items-start justify-between gap-3">
              <div>
                <span className="mk">Traffic · 30d</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('مصرف ترافیک', 'Traffic')}</h2>
              </div>
              <div className="text-end">
                <span className="mk">Live rate</span>
                <div className="mt-0.5 font-mono text-[11.5px] text-fg2" dir="ltr">
                  {bytes(d.liveRate.down)}/s ↓ · {bytes(d.liveRate.up)}/s ↑
                </div>
              </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-end gap-x-4 gap-y-1">
              <div className="figure">{traffic}</div>
              <div className="flex items-center gap-2.5 pb-1 font-mono text-[11px] text-fg3">
                <span>↓ {bytes(d.traffic30d.down)}</span>
                <span>↑ {bytes(d.traffic30d.up)}</span>
                <span className="text-muted/40">·</span>
                <span>
                  {fa(d.activeTunnels)} {L('اتصال', 'conns')}
                </span>
              </div>
            </div>

            <div className="mt-3">
              <AreaChart data={health} series={chartSeries} height={172} xLabel={timeOnly} />
            </div>
          </section>

          <section className="cell">
            <div className="flex items-start justify-between gap-3">
              <div>
                <span className="mk">Users</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('کاربران', 'Users')}</h2>
              </div>
              <button className="inline-flex min-h-[30px] items-center text-[11px] text-accent hover:underline" onClick={() => navigate('users')}>
                {L('مدیریت', 'Manage')}
              </button>
            </div>

            <div className="mt-2.5 flex items-end justify-between gap-3">
              <div className="figure">{fa(u.total)}</div>
              <div className="pb-1 text-end">
                <span className="mk">Online</span>
                <div className="font-mono text-[11px] text-fg/80">{fa(d.online.count)}</div>
              </div>
            </div>

            <div className="stackbar mt-3" aria-hidden>
              <i style={{ width: seg(u.active), background: 'rgb(var(--accent))' }} />
              <i style={{ width: seg(u.on_hold), background: 'rgb(var(--accent2))' }} />
              <i style={{ width: seg(u.suspended), background: 'rgb(var(--muted) / .45)' }} />
              <i style={{ width: seg(u.expired), background: 'rgb(var(--bad) / .7)' }} />
              <i style={{ width: seg(u.limited), background: 'rgb(var(--warn) / .7)' }} />
            </div>

            <div className="ledger mt-1">
              <div>
                <span className="k">
                  <i className="h-1 w-1 rounded-full bg-accent" aria-hidden />
                  {L('فعال', 'Active')}
                </span>
                <span className="v">{fa(u.active)}</span>
              </div>
              <div>
                <span className="k">
                  <i className="h-1 w-1 rounded-full bg-accent2" aria-hidden />
                  {L('در انتظار اتصال', 'On hold')}
                </span>
                <span className="v">{fa(u.on_hold)}</span>
              </div>
              <div>
                <span className="k">
                  <i className="h-1 w-1 rounded-full bg-muted/50" aria-hidden />
                  {L('معلق', 'Suspended')}
                </span>
                <span className="v">{fa(u.suspended)}</span>
              </div>
              <div>
                <span className="k">
                  <i className="h-1 w-1 rounded-full bg-bad" aria-hidden />
                  {L('منقضی', 'Expired')}
                </span>
                <span className="v text-bad">{fa(u.expired)}</span>
              </div>
              <div>
                <span className="k">
                  <i className="h-1 w-1 rounded-full bg-warn" aria-hidden />
                  {L('اتمام حجم', 'Limited')}
                </span>
                <span className="v text-warn">{fa(u.limited)}</span>
              </div>
            </div>
          </section>
        </div>
      </div>

      <Collapsible
        title={L('جزئیات بیشتر · نشست‌ها، سرویس‌ها و پروتکل‌ها', 'More details · sessions, services & protocols')}
        summary={L(`سرویس‌ها ${fa(servicesUp)}/۴ · ${fa(d.configs)} کانفیگ`, `services ${fa(servicesUp)}/4 · ${fa(d.configs)} configs`)}
      >
        <div className="board">
        {/* ---------- band 1b: live sessions ---------- */}
        <div className="band">
          <section className="cell">
            <div className="grid grid-cols-2 gap-y-3 sm:grid-cols-4">
              <div className="min-w-0 [&:not(:first-child)]:border-s [&:not(:first-child)]:border-line/70 [&:not(:first-child)]:ps-4">
                <span className="mk">Sessions</span>
                <div className="figure-sm mt-1.5">{fa(d.connections?.activeSessions ?? 0)}</div>
                <div className="mt-0.5 text-[10.5px] text-muted/80">{L('نشست واقعی، نه تعداد IP', 'real sessions, not IPs')}</div>
              </div>
              <div className="min-w-0 [&:not(:first-child)]:border-s [&:not(:first-child)]:border-line/70 [&:not(:first-child)]:ps-4">
                <span className="mk">Unique IPs</span>
                <div className="figure-sm mt-1.5">{fa(d.connections?.uniqueIps ?? 0)}</div>
                <div className="mt-0.5 text-[10.5px] text-muted/80">{L('آی‌پی عمومی منحصربه‌فرد', 'unique public IPs')}</div>
              </div>
              <div className="min-w-0 [&:not(:first-child)]:border-s [&:not(:first-child)]:border-line/70 [&:not(:first-child)]:ps-4">
                <span className="mk">Rejected 24h</span>
                <div className={cx('figure-sm mt-1.5', (d.connections?.rejected24h ?? 0) > 0 && 'text-warn')}>{fa(d.connections?.rejected24h ?? 0)}</div>
                <div className="mt-0.5 text-[10.5px] text-muted/80">{L('ردشده بابت محدودیت', 'rejected by limit')}</div>
              </div>
              <div className="min-w-0 [&:not(:first-child)]:border-s [&:not(:first-child)]:border-line/70 [&:not(:first-child)]:ps-4">
                <span className="mk">Unattributed</span>
                <div className="figure-sm mt-1.5">{fa(d.connections?.shared ?? 0)}</div>
                <div className="mt-0.5 text-[10.5px] text-muted/80">{L('IP مشترک — هرگز حدسی قطع نمی‌شود', 'shared IP — never killed on a guess')}</div>
              </div>
            </div>
          </section>
        </div>

        {/* ---------- band 2: configs · services · protocol mix ---------- */}
        <div className="band md:grid-cols-2 xl:grid-cols-[1fr_1.15fr_1fr]">
          <section className="cell">
            <span className="mk">Configs</span>
            <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('کانفیگ‌ها و عمر پنل', 'Configs & panel')}</h2>
            <div className="figure mt-2.5">{fa(d.configs)}</div>
            <div className="ledger mt-2">
              <div>
                <span className="k">{L('کل مصرف', 'Lifetime traffic')}</span>
                <span className="v">{bytes(d.lifetimeTraffic)}</span>
              </div>
              <div>
                <span className="k">{L('آپتایم پنل', 'Panel uptime')}</span>
                <span className="v">{duration(d.system.uptimeSec)}</span>
              </div>
              <div>
                <span className="k">{L('حافظهٔ پنل', 'Panel memory')}</span>
                <span className="v">{bytes(d.system.rss)}</span>
              </div>
              <div>
                <span className="k">{L('بار سیستم', 'Load')}</span>
                <span className="v font-mono text-[11px]">{(d.system.load ?? []).map((x: number) => x.toFixed(2)).join(' / ')}</span>
              </div>
            </div>
          </section>

          <section className="cell">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="mk">Vitals</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('سرویس‌ها', 'Services')}</h2>
              </div>
              <span className="font-mono text-[11px] text-fg3/70">{servicesUp}/4</span>
            </div>
            <div className="ledger mt-2">
              <div>
                <span className="k">Xray-core</span>
                <span className="v">
                  <Badge tone={d.services.xray.state === 'running' ? 'ok' : 'bad'}>
                    {d.services.xray.state}
                    {d.services.xray.version ? ` v${d.services.xray.version}` : ''}
                  </Badge>
                </span>
              </div>
              <div>
                <span className="k">MTProto</span>
                <span className="v">
                  <Badge tone={d.services.mtproto.running ? 'ok' : 'default'}>{d.services.mtproto.detail}</Badge>
                </span>
              </div>
              <div>
                <span className="k">{L('ربات تلگرام', 'Telegram bot')}</span>
                <span className="v">
                  <Badge tone={d.services.bot.enabled ? (d.services.bot.lastError ? 'warn' : 'ok') : 'default'}>
                    {d.services.bot.enabled ? L('فعال', 'on') : L('خاموش', 'off')}
                  </Badge>
                </span>
              </div>
              <div>
                <span className="k">{L('آدرس عمومی', 'Public address')}</span>
                <span className="v max-w-[62%] truncate">
                  {d.services.publicAddress.url && d.services.publicAddress.source !== 'fallback' ? (
                    <code className="ltr font-mono text-[10.5px]">{d.services.publicAddress.url}</code>
                  ) : (
                    <Badge tone="warn">{L('تشخیص داده نشد', 'not detected')}</Badge>
                  )}
                </span>
              </div>
            </div>
            {d.services.xray.error && <div className="mt-2 text-[10.5px] text-bad">{d.services.xray.error}</div>}
          </section>

          <section className="cell md:col-span-2 xl:col-span-1">
            <span className="mk">Protocol mix · users</span>
            <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('توزیع پروتکل', 'Distribution')}</h2>
            <div className="mt-3">
              <BarList items={mix} format={formatFa} color={protocolColor} />
            </div>
          </section>
        </div>

        {/* ---------- protocols ---------- */}
        <div className="band">
          <section className="cell">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="mk">Protocols</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('وضعیت پروتکل‌ها', 'Protocol status')}</h2>
              </div>
              <button className="inline-flex min-h-[30px] items-center text-[11px] text-accent hover:underline" onClick={() => navigate('protocols')}>
                {L('جزئیات', 'Details')}
              </button>
            </div>
            <div className="mt-1">
              {(d.protocols ?? []).map((p: any) => (
                <div key={p.name} className="flex items-center justify-between gap-3 border-b border-line/45 py-2 last:border-0">
                  <div className="min-w-0">
                    <div className="ltr truncate font-mono text-[10.5px] uppercase tracking-[0.08em] text-fg/85">{p.name}</div>
                    <div className="ltr truncate text-start text-[10.5px] text-muted/80">{p.detail}</div>
                  </div>
                  <StatusLabel label={p.label} />
                </div>
              ))}
            </div>
          </section>
        </div>
        </div>
      </Collapsible>

      <Collapsible
        title={L('جزئیات بیشتر · رویدادها و اعلان‌ها', 'More details · activity & notifications')}
        summary={d.notifications.unread ? L(`${fa(d.notifications.unread)} اعلان خوانده‌نشده`, `${fa(d.notifications.unread)} unread`) : L('اعلان خوانده‌نشده‌ای نیست', 'no unread notifications')}
      >
        <div className="board">
        {/* ---------- activity · notifications ---------- */}
        <div className="band lg:grid-cols-2">
          <section className="cell">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="mk">Activity</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">{L('آخرین رویدادها', 'Recent activity')}</h2>
              </div>
              <button className="inline-flex min-h-[30px] items-center text-[11px] text-accent hover:underline" onClick={() => navigate('logs')}>
                {L('همه', 'All')}
              </button>
            </div>
            <div className="mt-1">
              {!(d.recentActivity ?? []).length ? (
                <div className="py-4 text-[11.5px] text-muted">{L('رویدادی ثبت نشده', 'No activity yet')}</div>
              ) : (
                d.recentActivity.map((a: any) => (
                  <div key={a.id} className="flex items-start justify-between gap-2 border-b border-line/45 py-2 text-[11px] last:border-0">
                    <span className="ltr min-w-0 truncate text-fg/80">
                      {a.actor} · {a.action}
                      {a.target ? ` · ${a.target}` : ''}
                    </span>
                    <span className="shrink-0 font-mono text-[9.5px] text-muted/70">{ago(a.ts)}</span>
                  </div>
                ))
              )}
            </div>
          </section>
          <section className="cell">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="mk">Alerts</span>
                <h2 className="mt-1 text-[13.5px] font-semibold text-fg">
                  {L('اعلان‌ها', 'Notifications')}
                  {!!d.notifications.unread && <span className="ms-1.5 font-mono text-[10px] text-accent">{fa(d.notifications.unread)}</span>}
                </h2>
              </div>
            </div>
            <div className="mt-1">
              {!(d.notifications.items ?? []).length ? (
                <div className="py-4 text-[11.5px] text-muted">{L('اعلانی نیست', 'No notifications')}</div>
              ) : (
                d.notifications.items.map((n: any) => (
                  <div key={n.id} className="flex items-start justify-between gap-2 border-b border-line/45 py-2 text-[11px] last:border-0">
                    <span className={n.level === 'error' ? 'min-w-0 text-bad' : n.level === 'warn' ? 'min-w-0 text-warn' : 'min-w-0 text-fg/80'}>{n.title}</span>
                    <span className="shrink-0 font-mono text-[9.5px] text-muted/70">{ago(n.ts)}</span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
        </div>
      </Collapsible>

      <Collapsible
        title={L('جزئیات بیشتر · مشخصات، منابع و پورت‌های سرور', 'More details · server specs, resources & ports')}
        summary={d.specs ? L(`${fa(d.specs.cores)} هسته · رم ${fa(Math.round(((d.specs.memUsed ?? d.specs.memTotal - d.specs.memFree) / Math.max(1, d.specs.memTotal)) * 100))}٪`, `${fa(d.specs.cores)} cores · RAM ${fa(Math.round(((d.specs.memUsed ?? d.specs.memTotal - d.specs.memFree) / Math.max(1, d.specs.memTotal)) * 100))}%`) : undefined}
      >
        {d.specs && <SpecsCard s={d.specs} rss={d.system.rss} location={d.location} />}
        <Suspense fallback={<Loading />}>
          <ResourcesPanel />
          <PortsPanel />
        </Suspense>
      </Collapsible>
    </div>
  );
}

export function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/45 py-2 text-[12px] last:border-0">
      <span className="text-muted">{k}</span>
      <span className="text-end">{v}</span>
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
    ...(location !== undefined ? [[L('موقعیت سرور', 'Server location'), <FlagRow c={location} />, location?.ip ? `GeoIP · ${location.ip}` : undefined] as [string, React.ReactNode, string?]] : [])
  ];
  return (
    <section className="card">
      <div className="flex items-center justify-between border-b border-line/60 px-4 py-2.5">
        <h2 className="flex items-center gap-2 text-[12.5px] font-medium text-fg/90">
          <span className="h-2.5 w-[2px] bg-accent" aria-hidden />
          {L('مشخصات سرور', 'Server specs')}
        </h2>
        <span className="mk hidden sm:block">Host</span>
      </div>
      <div className="grid gap-x-6 gap-y-3 p-4 sm:grid-cols-2 xl:grid-cols-4">
        {items.map(([k, v, h]) => (
          <div key={k} className="min-w-0">
            <div className="text-[10.5px] text-muted">{k}</div>
            <div className="mt-0.5 truncate text-[12px] font-medium" title={typeof v === 'string' ? v : undefined}>{v}</div>
            {h && <div className="mt-0.5 truncate text-[10px] text-muted/80">{h}</div>}
          </div>
        ))}
        <div className="min-w-0">
          <div className="text-[10.5px] text-muted">{L('مصرف منابع', 'Usage')}</div>
          <Meter label="RAM" pct={memPct} />
          {s.disk && <Meter label={L('دیسک', 'Disk')} pct={diskPct} />}
          <div className="mt-1 font-mono text-[11px] text-fg3/80" dir="ltr">
            load {s.load.map((x: number) => x.toFixed(2)).join(' / ')}
          </div>
        </div>
      </div>
    </section>
  );
}

/** country flag row used inside the specs grid */
function FlagRow({ c }: { c: any }) {
  const lower = c?.code?.toLowerCase();
  const code = lower && /^[a-z]{2}$/.test(lower) ? lower : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      {code ? (
        <img src={`flags/${code}.svg`} alt={code.toUpperCase()} width={18} height={13} className="h-[13px] w-[18px] rounded-[2px] object-cover" loading="lazy" />
      ) : null}
      <span className="text-[12px]">{c?.name || (code ? code.toUpperCase() : c?.state === 'pending' ? L('در حال تشخیص', 'locating…') : L('نامشخص', 'unknown'))}</span>
    </span>
  );
}

function Meter({ label, pct }: { label: string; pct: number }) {
  return (
    <div className="mt-1.5">
      <div className="flex justify-between text-[10px]">
        <span className="text-muted">{label}</span>
        <span className="num text-muted/80">{fa(Math.round(pct))}٪</span>
      </div>
      <div className="mt-1 h-[2px] bg-line/60">
        <div className={pct > 90 ? 'h-full bg-bad' : pct > 75 ? 'h-full bg-warn' : 'h-full bg-accent'} style={{ width: `${Math.min(100, pct).toFixed(1)}%` }} />
      </div>
    </div>
  );
}
