import { useState } from 'react';
import type { ReactNode } from 'react';
import { useApi } from '../lib/hooks';
import { post } from '../lib/api';
import { Badge, Button, Card, EmptyState, Flag, IconButton, Input, Loading, Modal, PageHeader, Pagination, SearchInput, Select, StatCard, Tabs, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, dateTime, fa } from '../lib/format';
import { closeReasonLabel, CopyButton, protocolTone } from '../lib/common';
import type { Can } from '../App';

/**
 * A device row is one real tunnel: the id is the UUID of the accepted TCP connection (gateway) or of the MTProto
 * handshake session. Everything rendered here comes from that row plus the core's email/IP answer — the panel has no
 * field for the client application or for per-tunnel byte counters, so those stay "Unknown" instead of guessed.
 */
interface DeviceRow {
  id: string;
  source?: 'xray' | 'mtproto';
  userId: number | null;
  username: string | null;
  protocol: string;
  inboundTag: string;
  sourceIp: string | null;
  country: string | null;
  isp: string | null;
  org: string | null;
  asn: string | null;
  startedAt: number;
  lastSeenAt: number;
  durationMs: number;
  status: 'active' | 'closed';
  closeReason?: string | null;
  attributable: boolean;
  shared: boolean;
}

const PAGE = 25;

/** Durations on this page can be shorter than a minute, so they are not rounded to "0 min" like the traffic page. */
function elapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return L(`${fa(sec)} ثانیه`, `${fa(sec)}s`);
  const m = Math.floor(sec / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d) return L(`${fa(d)} روز و ${fa(h % 24)} ساعت`, `${fa(d)}d ${fa(h % 24)}h`);
  if (h) return L(`${fa(h)} ساعت و ${fa(m % 60)} دقیقه`, `${fa(h)}h ${fa(m % 60)}m`);
  return L(`${fa(m)} دقیقه`, `${fa(m)} min`);
}

/** The service marks MTProto sessions explicitly; the history table has no column, so it maps the protocol. */
function coreOf(r: DeviceRow): string {
  const s = r.source ?? (r.protocol === 'mtproto' ? 'mtproto' : 'xray');
  return s === 'mtproto' ? 'MTProto' : 'Xray';
}

function statusBadge(r: DeviceRow) {
  if (r.status === 'closed') return <Badge tone="default">{L('بسته', 'closed')}</Badge>;
  if (r.shared) return <Badge tone="warn">{L('IP مشترک', 'shared IP')}</Badge>;
  if (!r.userId) return <Badge tone="default">{L('بدون نسبت', 'unattributed')}</Badge>;
  return <Badge tone="ok">{L('فعال', 'active')}</Badge>;
}

function userCell(r: DeviceRow) {
  if (r.userId) return <span className="font-medium">{r.username}</span>;
  return <span className="text-muted">{r.shared ? L('IP مشترک — نامشخص', 'Shared IP — unknown') : L('نامشخص', 'Unknown')}</span>;
}

function IdCell({ id, onOpen }: { id: string; onOpen?: () => void }) {
  const short = id.length > 10 ? id.slice(0, 8) : id;
  return (
    <span className="ltr inline-flex items-center gap-1 font-mono text-[10.5px] text-muted" title={id}>
      {onOpen ? <button className="hover:text-fg" onClick={onOpen}>{short}…</button> : <span>{short}</span>}
    </span>
  );
}

function UserFilter({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data } = useApi<{ items: Array<{ id: number; username: string }> }>('/api/admin/users?page=1&pageSize=200');
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} aria-label={L('فیلتر کاربر', 'Filter by user')}>
      <option value="">{L('همهٔ کاربران', 'All users')}</option>
      {(data?.items ?? []).map((u) => (
        <option key={u.id} value={String(u.id)}>{u.username}</option>
      ))}
    </Select>
  );
}

export function DevicesPage({ can }: { can: Can }) {
  const [tab, setTab] = useState<'active' | 'history'>('active');
  return (
    <div className="space-y-4 pb-24 lg:pb-0">
      <PageHeader
        eyebrow={L('شبکه', 'Network')}
        title={L('دستگاه‌های متصل', 'Connected devices')}
        desc={L(
          'هر ردیف یک تونل واقعی است که از پورت پنل عبور می‌کند و شناسهٔ آن UUID همان اتصال TCP است. یک برنامه می‌تواند چند تونل داشته باشد؛ پنل دستگاه فیزیکی و برنامهٔ کلاینت را نمی‌بیند، پس «برنامهٔ کلاینت» نامشخص می‌ماند.',
          'Each row is one real tunnel relayed through the panel port; its id is the UUID of that TCP connection. One app can hold several tunnels, and the panel cannot see the physical device or the client app — so the client app stays “Unknown”.'
        )}
      />
      <div className="overflow-x-auto">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'active', label: L('دستگاه‌های فعال', 'Active devices') },
            { value: 'history', label: L('تاریخچهٔ اتصال', 'Connection history') }
          ]}
        />
      </div>
      {tab === 'active' ? <Active can={can} /> : <HistoryTab />}
    </div>
  );
}

function Active({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [userId, setUserId] = useState('');
  const [ip, setIp] = useState('');
  const [protocol, setProtocol] = useState('');
  const [detail, setDetail] = useState<DeviceRow | null>(null);
  const qs = new URLSearchParams({
    sort: 'newest',
    ...(search ? { search } : {}),
    ...(userId ? { userId } : {}),
    ...(ip.trim() ? { ip: ip.trim() } : {}),
    ...(protocol ? { protocol } : {})
  }).toString();
  const { data, error, reload } = useApi<any>(`/api/admin/connections?${qs}`, { interval: 5000, ttl: 1000 });
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');

  const disconnect = async (r: DeviceRow) => {
    if (!(await confirm({
      title: L('قطع اتصال', 'Disconnect'),
      message: L(`تونل ${r.username ?? 'نامشخص'} از ${r.sourceIp ?? '—'} بسته شود؟ فقط همین اتصال قطع می‌شود.`, `Close the tunnel of ${r.username ?? 'unknown'} from ${r.sourceIp ?? '—'}? Only this connection closes.`),
      danger: true
    }))) return;
    try {
      await post(`/api/admin/connections/${r.id}/disconnect`);
      toast(L('اتصال قطع شد', 'Connection closed'));
      setDetail(null);
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const s = data?.stats;
  const items: DeviceRow[] = data?.items ?? [];

  return (
    <div className="space-y-4">
      {error && !data && <Card><div className="text-sm text-bad">{error}</div></Card>}
      {!data ? <Loading /> : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatCard label={L('تونل‌های زنده', 'Live tunnels')} value={fa(s.activeSessions)} tone="accent" hint={s.measuredAt ? ago(s.measuredAt) : L('در حال اندازه‌گیری', 'measuring')} />
            <StatCard label={L('کاربران قابل نسبت', 'Attributed users')} value={fa(s.activeUsers)} hint={L('حداقل یک تونل', 'at least one tunnel')} />
            <StatCard label={L('بدون نسبت', 'Unattributed')} value={fa(s.unattributed)} tone={s.unattributed ? 'warn' : 'default'} hint={L('هسته کاربر را نام نبرد', 'core named no user')} />
            <StatCard label={L('IP مشترک', 'Shared IPs')} value={fa(s.shared)} tone={s.shared ? 'warn' : 'default'} hint={L('NAT اپراتور', 'carrier NAT')} />
          </div>

          {!!s.shared && (
            <div className="rounded-xl border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-warn">
              {L(
                `${fa(s.shared)} تونل از IP مشترک می‌آید و کاربرش قطعی نیست؛ این ردیف‌ها نمایش داده می‌شوند اما به هیچ کاربری نسبت داده نمی‌شوند.`,
                `${fa(s.shared)} tunnel(s) share a public IP, so the owner is not certain. They stay listed but are attributed to no user.`
              )}
            </div>
          )}

          <Card
            title={L('تونل‌های زنده', 'Live tunnels')}
            action={
              <div className="flex items-center gap-2 text-[10.5px] text-muted">
                {s.measuredAt ? <span className="hidden sm:inline">{L('اندازه‌گیری', 'measured')} {ago(s.measuredAt)}</span> : null}
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => reload()}>{L('به‌روزرسانی', 'Refresh')}</Button>
              </div>
            }
          >
            <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <SearchInput value={search} onChange={setSearch} placeholder={L('کاربر، IP، ISP یا ASN', 'User, IP, ISP or ASN')} />
              <UserFilter value={userId} onChange={setUserId} />
              <Input dir="ltr" className="ltr font-mono text-xs" value={ip} onChange={(e) => setIp(e.target.value)} placeholder={L('IP دقیق', 'Exact IP')} aria-label={L('فیلتر IP', 'Filter by IP')} />
              <Select value={protocol} onChange={(e) => setProtocol(e.target.value)} aria-label={L('فیلتر پروتکل', 'Filter by protocol')}>
                <option value="">{L('همهٔ پروتکل‌ها', 'All protocols')}</option>
                {(data.facets?.protocols ?? []).map((f: any) => (
                  <option key={f.value} value={f.value}>{f.value.toUpperCase()} ({f.count})</option>
                ))}
              </Select>
            </div>
            {s.error && <div className="mb-3 text-xs text-warn">{L('آخرین به‌روزرسانی هسته ناموفق بود؛ ردیف‌های قبلی نمایش داده می‌شوند.', 'The last core refresh failed; the previous rows stay on screen.')}</div>}
            {data.geo === false && <div className="mb-3 text-xs text-muted">{L('تشخیص ISP/کشور در تنظیمات خاموش است.', 'ISP/country lookup is off in Settings.')}</div>}

            {!items.length ? (
              <EmptyState
                title={L('تونل فعالی نیست', 'No live tunnel')}
                desc={L('هر اتصالی که از پورت پنل عبور کند اینجا ظاهر می‌شود؛ جدول هر ۵ ثانیه به‌روز می‌شود.', 'Any connection relayed through the panel port shows up here; the table refreshes every 5 seconds.')}
                icon="activity"
              />
            ) : (
              <>
                <div className="hidden overflow-x-auto lg:block">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-line text-[11px] text-muted">
                        <th className="py-2 text-start font-medium">{L('کاربر', 'User')}</th>
                        <th className="py-2 text-start font-medium">{L('کانفیگ / ورودی', 'Config / inbound')}</th>
                        <th className="py-2 text-start font-medium">{L('شناسه', 'Id')}</th>
                        <th className="py-2 text-start font-medium">IP</th>
                        <th className="py-2 text-start font-medium">{L('کشور', 'Country')}</th>
                        <th className="py-2 text-start font-medium">{L('برنامه', 'App')}</th>
                        <th className="py-2 text-start font-medium">{L('هسته', 'Core')}</th>
                        <th className="py-2 text-start font-medium">{L('شروع / مدت', 'Started / duration')}</th>
                        <th className="py-2 text-start font-medium">{L('آخرین فعالیت', 'Last activity')}</th>
                        <th className="py-2 text-start font-medium">{L('وضعیت', 'Status')}</th>
                        <th className="py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((r) => (
                        <tr key={r.id} className="border-b border-line/60 last:border-0">
                          <td className="max-w-[140px] py-2"><button className="truncate text-start hover:underline" onClick={() => setDetail(r)}>{userCell(r)}</button></td>
                          <td className="py-2">
                            <div className="flex flex-col gap-0.5">
                              <span className="ltr max-w-[130px] truncate font-mono text-[10.5px] text-muted" title={r.inboundTag}>{r.inboundTag || '—'}</span>
                              <Badge tone={protocolTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge>
                            </div>
                          </td>
                          <td className="py-2"><IdCell id={r.id} onOpen={() => setDetail(r)} /></td>
                          <td className="ltr py-2 font-mono text-xs">{r.sourceIp ?? '—'}</td>
                          <td className="py-2">{r.country ? <Flag c={{ code: r.country }} /> : <span className="text-muted">—</span>}</td>
                          <td className="py-2 text-xs text-muted" title={L('هسته برنامهٔ کلاینت را گزارش نمی‌کند', 'the core reports no client app')}>{L('نامشخص', 'Unknown')}</td>
                          <td className="py-2 text-[11px]">{coreOf(r)}</td>
                          <td className="py-2 text-[11px] text-muted">
                            <div>{dateTime(r.startedAt)}</div>
                            <div className="text-fg/80">{elapsed(r.durationMs)}</div>
                          </td>
                          <td className="py-2 text-[11px] text-muted" title={dateTime(r.lastSeenAt)}>{ago(r.lastSeenAt)}</td>
                          <td className="py-2">{statusBadge(r)}</td>
                          <td className="py-2">
                            <div className="flex justify-end gap-1">
                              <IconButton icon="eye" label={L('جزئیات', 'Details')} className="h-7 w-7" onClick={() => setDetail(r)} />
                              {write && <Button size="sm" variant="danger" onClick={() => disconnect(r)}>{L('قطع', 'Close')}</Button>}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="space-y-2 lg:hidden">
                  {items.map((r) => (
                    <div key={r.id} className="rounded-xl border border-line/70 bg-panel2/40 p-3 text-sm">
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 truncate font-semibold">{userCell(r)}</span>
                        {statusBadge(r)}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Badge tone={protocolTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge>
                        <span className="ltr max-w-[160px] truncate font-mono text-[10.5px] text-muted">{r.inboundTag || '—'}</span>
                        <span className="text-[10.5px] text-muted">· {coreOf(r)}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <span className="ltr font-mono text-xs">{r.sourceIp ?? '—'}</span>
                        {r.country ? <Flag c={{ code: r.country }} /> : null}
                      </div>
                      <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px] text-muted">
                        <span>{L('شروع', 'Started')}: {dateTime(r.startedAt)}</span>
                        <span>{L('مدت', 'Duration')}: {elapsed(r.durationMs)}</span>
                        <span>{L('آخرین فعالیت', 'Last activity')}: {ago(r.lastSeenAt)}</span>
                        <span>{L('برنامه', 'App')}: {L('نامشخص', 'Unknown')}</span>
                      </div>
                      <div className="mt-2 flex gap-2">
                        <Button size="sm" variant="ghost" icon="eye" onClick={() => setDetail(r)}>{L('جزئیات', 'Details')}</Button>
                        {write && <Button size="sm" variant="danger" onClick={() => disconnect(r)}>{L('قطع این اتصال', 'Close this')}</Button>}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </Card>
        </>
      )}

      {detail && <DetailModal row={detail} can={can} onClose={() => setDetail(null)} onClosed={() => { setDetail(null); reload(); }} />}
    </div>
  );
}

function HistoryTab() {
  const [search, setSearch] = useState('');
  const [userId, setUserId] = useState('');
  const [ip, setIp] = useState('');
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<DeviceRow | null>(null);
  const qs = new URLSearchParams({
    page: String(page),
    pageSize: String(PAGE),
    ...(search ? { search } : {}),
    ...(userId ? { userId } : {}),
    ...(ip.trim() ? { ip: ip.trim() } : {})
  }).toString();
  const { data, error, reload } = useApi<any>(`/api/admin/connections/history?${qs}`, { interval: 20000 });
  const items: any[] = data?.items ?? [];

  // history rows are raw database rows; one shape for the table and the detail modal
  const norm = (r: any): DeviceRow => ({
    id: r.id,
    source: r.source,
    userId: r.user_id,
    username: r.username || null,
    protocol: r.protocol || '',
    inboundTag: r.inbound_tag || '',
    sourceIp: r.source_ip,
    country: r.country,
    isp: r.isp,
    org: r.org,
    asn: r.asn,
    startedAt: r.started_at,
    lastSeenAt: r.last_seen_at,
    durationMs: Math.max(0, (r.ended_at ?? r.last_seen_at ?? r.started_at) - r.started_at),
    status: r.ended_at ? 'closed' : 'active',
    closeReason: r.close_reason,
    attributable: !!r.user_id,
    shared: false
  });

  const reset = (fn: () => void) => {
    fn();
    setPage(1);
  };

  return (
    <div className="space-y-3">
      {error && !data && <Card><div className="text-sm text-bad">{error}</div></Card>}
      {!data ? <Loading /> : (
        <Card
          bodyClass="p-0"
          title={L('تاریخچهٔ اتصال', 'Connection history')}
          action={<Button size="sm" variant="ghost" icon="refresh" onClick={() => reload()}>{L('به‌روزرسانی', 'Refresh')}</Button>}
        >
          <div className="grid gap-2 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <SearchInput value={search} onChange={(v) => reset(() => setSearch(v))} placeholder={L('کاربر، IP یا ISP', 'User, IP or ISP')} />
            <UserFilter value={userId} onChange={(v) => reset(() => setUserId(v))} />
            <Input dir="ltr" className="ltr font-mono text-xs" value={ip} onChange={(e) => reset(() => setIp(e.target.value))} placeholder={L('IP دقیق', 'Exact IP')} aria-label={L('فیلتر IP', 'Filter by IP')} />
          </div>
          {!items.length ? (
            <EmptyState
              title={L('تاریخچه‌ای نیست', 'No history yet')}
              desc={L('با اولین تونل، ردیف‌ها ساخته می‌شوند و طبق تنظیمات نگهداری پاک می‌شوند.', 'Rows appear with the first tunnel and are pruned according to the retention setting.')}
              icon="activity"
            />
          ) : (
            <>
              <div className="hidden overflow-x-auto px-4 pb-2 lg:block">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line text-[11px] text-muted">
                      <th className="py-2 text-start font-medium">{L('کاربر', 'User')}</th>
                      <th className="py-2 text-start font-medium">{L('کانفیگ / ورودی', 'Config / inbound')}</th>
                      <th className="py-2 text-start font-medium">{L('شناسه', 'Id')}</th>
                      <th className="py-2 text-start font-medium">IP</th>
                      <th className="py-2 text-start font-medium">{L('کشور', 'Country')}</th>
                      <th className="py-2 text-start font-medium">{L('هسته', 'Core')}</th>
                      <th className="py-2 text-start font-medium">{L('شروع', 'Started')}</th>
                      <th className="py-2 text-start font-medium">{L('پایان', 'Ended')}</th>
                      <th className="py-2 text-start font-medium">{L('مدت', 'Duration')}</th>
                      <th className="py-2 text-start font-medium">{L('علت قطع', 'Reason')}</th>
                      <th className="py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((raw) => {
                      const r = norm(raw);
                      return (
                        <tr key={r.id} className="border-b border-line/60 last:border-0">
                          <td className="py-2">{userCell(r)}</td>
                          <td className="py-2">
                            <div className="flex flex-col gap-0.5">
                              <span className="ltr max-w-[130px] truncate font-mono text-[10.5px] text-muted" title={r.inboundTag}>{r.inboundTag || '—'}</span>
                              <Badge tone={protocolTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge>
                            </div>
                          </td>
                          <td className="py-2"><IdCell id={r.id} onOpen={() => setDetail(r)} /></td>
                          <td className="ltr py-2 font-mono text-xs">{r.sourceIp ?? '—'}</td>
                          <td className="py-2">{r.country ? <Flag c={{ code: r.country }} /> : <span className="text-muted">—</span>}</td>
                          <td className="py-2 text-[11px]">{coreOf(r)}</td>
                          <td className="py-2 text-[11px] text-muted">{dateTime(r.startedAt)}</td>
                          <td className="py-2 text-[11px] text-muted">{raw.ended_at ? dateTime(raw.ended_at) : L('فعال', 'active')}</td>
                          <td className="py-2 text-[11px]">{elapsed(r.durationMs)}</td>
                          <td className="py-2 text-[11px]">{r.closeReason ? closeReasonLabel(r.closeReason) : '—'}</td>
                          <td className="py-2"><IconButton icon="eye" label={L('جزئیات', 'Details')} className="h-7 w-7" onClick={() => setDetail(r)} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="space-y-2 px-4 pb-2 lg:hidden">
                {items.map((raw) => {
                  const r = norm(raw);
                  return (
                    <div key={r.id} className="rounded-xl border border-line/70 bg-panel2/40 p-3 text-sm">
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 truncate font-semibold">{userCell(r)}</span>
                        <Badge tone="default">{closeReasonLabel(r.closeReason)}</Badge>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Badge tone={protocolTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge>
                        <span className="text-[10.5px] text-muted">· {coreOf(r)}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <span className="ltr font-mono text-xs">{r.sourceIp ?? '—'}</span>
                        {r.country ? <Flag c={{ code: r.country }} /> : null}
                      </div>
                      <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px] text-muted">
                        <span>{L('شروع', 'Started')}: {dateTime(r.startedAt)}</span>
                        <span>{L('پایان', 'Ended')}: {raw.ended_at ? dateTime(raw.ended_at) : '—'}</span>
                        <span>{L('مدت', 'Duration')}: {elapsed(r.durationMs)}</span>
                        <span>{L('برنامه', 'App')}: {L('نامشخص', 'Unknown')}</span>
                      </div>
                      <Button size="sm" variant="ghost" icon="eye" className="mt-2" onClick={() => setDetail(r)}>{L('جزئیات', 'Details')}</Button>
                    </div>
                  );
                })}
              </div>
              <Pagination page={page} pageSize={PAGE} total={data.total} onPage={setPage} />
            </>
          )}
        </Card>
      )}
      {detail && <DetailModal row={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function DetailModal({ row, can, onClose, onClosed }: { row: DeviceRow; can?: Can; onClose: () => void; onClosed?: () => void }) {
  const confirm = useConfirm();
  const toast = useToast();
  const live = row.status === 'active';
  const write = can?.('users.write') ?? false;

  const disconnect = async () => {
    if (!(await confirm({
      title: L('قطع اتصال', 'Disconnect'),
      message: L(`تونل ${row.username ?? 'نامشخص'} بسته شود؟ فقط همین اتصال قطع می‌شود.`, `Close the tunnel of ${row.username ?? 'unknown'}? Only this connection closes.`),
      danger: true
    }))) return;
    try {
      await post(`/api/admin/connections/${row.id}/disconnect`);
      toast(L('اتصال قطع شد', 'Connection closed'));
      onClosed?.();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const pairs: Array<[string, ReactNode]> = [
    [L('کاربر', 'User'), row.username || (row.shared ? L('IP مشترک — نامشخص', 'Shared IP — unknown') : L('نامشخص', 'Unknown'))],
    [L('شناسهٔ اتصال', 'Connection id'), <span className="inline-flex items-center gap-1"><span className="ltr break-all font-mono text-[11px]">{row.id}</span><CopyButton text={row.id} label="" /></span>],
    [L('هسته', 'Core'), coreOf(row)],
    [L('پروتکل', 'Protocol'), row.protocol || '—'],
    [L('کانفیگ / ورودی', 'Config / inbound'), <span className="ltr font-mono text-[11px]">{row.inboundTag || '—'}</span>],
    ['IP', <span className="ltr font-mono text-[11px]">{row.sourceIp ?? '—'}</span>],
    [L('کشور', 'Country'), row.country ? <Flag c={{ code: row.country }} withName /> : L('نامشخص', 'Unknown')],
    ['ISP', row.isp ?? L('نامشخص', 'Unknown')],
    [L('سازمان', 'Organisation'), row.org ?? '—'],
    ['ASN', row.asn ?? '—'],
    [L('شروع', 'Started'), dateTime(row.startedAt)],
    [L('آخرین فعالیت', 'Last activity'), `${dateTime(row.lastSeenAt)} · ${ago(row.lastSeenAt)}`],
    [L('مدت', 'Duration'), elapsed(row.durationMs)],
    [L('وضعیت', 'Status'), live ? (row.shared ? L('فعال — IP مشترک', 'active — shared IP') : row.userId ? L('فعال', 'active') : L('فعال — بدون نسبت', 'active — unattributed')) : `${L('بسته', 'closed')}${row.closeReason ? ` · ${closeReasonLabel(row.closeReason)}` : ''}`],
    [L('برنامهٔ کلاینت', 'Client app'), L('نامشخص (گزارش نمی‌شود)', 'Unknown (not reported)')]
  ];

  return (
    <Modal
      open
      onClose={onClose}
      title={L('جزئیات دستگاه', 'Device details')}
      footer={live && write ? <Button variant="danger" onClick={disconnect}>{L('قطع این اتصال', 'Disconnect this connection')}</Button> : undefined}
    >
      <div className="space-y-2 text-sm">
        {pairs.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3 border-b border-line/50 py-1.5 last:border-0">
            <span className="shrink-0 text-muted">{k}</span>
            <span className="min-w-0 truncate text-end">{v}</span>
          </div>
        ))}
        <p className="pt-2 text-[11px] leading-5 text-muted/80">
          {L(
            'هسته فقط ایمیل و IP را گزارش می‌کند. برنامهٔ کلاینت (v2rayNG، Hiddify، Clash و…) و ترافیک هر تونل در هیچ فیلد واقعی وجود ندارد، پس این صفحه آن‌ها را حدس نمی‌زند.',
            'The core reports the email and the IP only. The client app (v2rayNG, Hiddify, Clash, …) and per-tunnel traffic exist in no real field, so this page does not guess them.'
          )}
        </p>
      </div>
    </Modal>
  );
}
