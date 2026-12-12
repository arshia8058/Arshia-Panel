import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { post } from '../lib/api';
import { Badge, Button, Card, EmptyState, Flag, Loading, Modal, PageHeader, SearchInput, Select, StatCard, Tabs, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, dateTime, duration, fa } from '../lib/format';
import type { Can } from '../App';

type SortKey = 'newest' | 'oldest' | 'user' | 'duration';

const REASONS: Record<string, string> = {
  normal: L('قطع عادی', 'Normal disconnect'),
  connection_limit: L('محدودیت اتصال', 'Connection limit'),
  user_disabled: L('غیرفعال‌شدن کاربر', 'User disabled'),
  expired: L('انقضا یا اتمام حجم', 'Expired / quota'),
  server_restart: L('ری‌استارت سرور', 'Server restart'),
  network: L('قطعی شبکه', 'Network interruption'),
  unknown: L('نامشخص', 'Unknown')
};

function reasonLabel(r: string | null | undefined) {
  if (!r) return '—';
  return REASONS[r] ?? r;
}

function protoTone(p: string): 'accent' | 'blue' | 'warn' | 'default' {
  if (p === 'vless') return 'accent';
  if (p === 'vmess') return 'blue';
  if (p === 'trojan') return 'warn';
  return 'default';
}

export function ConnectionsPage({ can }: { can: Can }) {
  const [tab, setTab] = useState<'online' | 'history'>('online');
  return (
    <div className="space-y-4 pb-24 lg:pb-0">
      <PageHeader
        eyebrow={L('شبکه', 'Network')}
        title={L('اتصال‌های آنلاین', 'Online Connections')}
        desc={L('هر ردیف یک نشست واقعی است که از پورت پنل عبور می‌کند؛ IP فقط یک ویژگی است، شناسهٔ اتصال نیست.', 'Each row is one real session relayed by the panel port; the IP is an attribute, never the connection id.')}
      />
      <div className="overflow-x-auto">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'online', label: L('اتصال‌های فعال', 'Active connections') }, { value: 'history', label: L('تاریخچه', 'History') }]} />
      </div>
      {tab === 'online' ? <Online can={can} /> : <History />}
    </div>
  );
}

function Online({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [isp, setIsp] = useState('');
  const [country, setCountry] = useState('');
  const [protocol, setProtocol] = useState('');
  const [sort, setSort] = useState<SortKey>('newest');
  const [detail, setDetail] = useState<any>(null);
  const qs = new URLSearchParams({ sort, ...(search ? { search } : {}), ...(isp ? { isp } : {}), ...(country ? { country } : {}), ...(protocol ? { protocol } : {}) }).toString();
  const { data, error, reload } = useApi<any>(`/api/admin/connections?${qs}`, { interval: 5000, ttl: 1000 });
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');

  const disconnect = async (row: any) => {
    if (!(await confirm({ title: L('قطع اتصال', 'Disconnect'), message: L(`اتصال ${row.username ?? 'ناشناس'} از ${row.sourceIp ?? '—'} قطع شود؟ فقط همین نشست بسته می‌شود.`, `Close the session of ${row.username ?? 'unknown'} from ${row.sourceIp ?? '—'}? Only this session closes.`), danger: true }))) return;
    try {
      await post(`/api/admin/connections/${row.id}/disconnect`);
      toast(L('اتصال قطع شد', 'Connection closed'));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const disconnectUser = async (row: any) => {
    if (!row.userId) return;
    if (!(await confirm({ title: L('قطع همهٔ اتصال‌های کاربر', 'Disconnect all sessions'), message: L(`همهٔ نشست‌های ${row.username} بسته می‌شوند؛ کاربران دیگر دست نمی‌خورند.`, `Every session of ${row.username} closes; other users are untouched.`), danger: true }))) return;
    try {
      const r = await post<{ closed: number }>(`/api/admin/users/${row.userId}/disconnect`);
      toast(L(`${fa(r.closed)} اتصال بسته شد`, `${fa(r.closed)} sessions closed`));
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  if (error && !data) return <Card><div className="text-sm text-bad">{error}</div></Card>;
  if (!data) return <Loading />;
  const s = data.stats;
  const items: any[] = data.items;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label={L('اتصال‌های فعال', 'Active sessions')} value={fa(s.activeSessions)} tone="accent" hint={s.measuredAt ? ago(s.measuredAt) : L('در حال اندازه‌گیری', 'measuring')} />
        <StatCard label={L('کاربران آنلاین', 'Online users')} value={fa(s.activeUsers)} />
        <StatCard label={L('IP عمومی منحصربه‌فرد', 'Unique public IPs')} value={fa(s.uniqueIps)} hint={L('شناسهٔ اتصال نیست', 'not a session id')} />
        <StatCard label={L('ردشده در ۲۴ ساعت (محدودیت)', 'Rejected in 24 h (limit)')} value={fa(s.rejected24h)} tone={s.rejected24h ? 'warn' : 'default'} />
      </div>

      {!!s.shared && (
        <div className="rounded-xl border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-warn">
          {L(
            `${fa(s.shared)} اتصال از IP مشترک می‌آید (NAT اپراتور) و کاربرش قابل تشخیص قطعی نیست؛ این اتصال‌ها شمرده می‌شوند اما هرگز به‌صورت حدسی به کاربری نسبت داده یا قطع نمی‌شوند.`,
            `${fa(s.shared)} session(s) share a public IP (carrier NAT); the owner cannot be identified for certain. They are counted but never assigned or killed on a guess.`
          )}
        </div>
      )}
      {data.geo === false && <div className="text-xs text-muted">{L('تشخیص ISP/کشور در تنظیمات خاموش است.', 'ISP/country lookup is off in Settings.')}</div>}
      {s.error && <div className="text-xs text-warn">{L('آخرین به‌روزرسانی هسته ناموفق بود؛ اعداد قبلی نمایش داده می‌شوند.', 'The last core refresh failed; the previous numbers stay on screen.')}</div>}

      <Card>
        <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <SearchInput value={search} onChange={setSearch} placeholder={L('کاربر، IP، ISP یا ASN', 'User, IP, ISP or ASN')} />
          <Select value={isp} onChange={(e) => setIsp(e.target.value)}>
            <option value="">{L('همهٔ ISPها', 'All ISPs')}</option>
            {data.facets.isps.map((f: any) => <option key={f.value} value={f.value}>{f.value} ({f.count})</option>)}
          </Select>
          <Select value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">{L('همهٔ کشورها', 'All countries')}</option>
            {data.facets.countries.map((f: any) => <option key={f.value} value={f.value}>{f.value.toUpperCase()} ({f.count})</option>)}
          </Select>
          <Select value={protocol} onChange={(e) => setProtocol(e.target.value)}>
            <option value="">{L('همهٔ پروتکل‌ها', 'All protocols')}</option>
            {data.facets.protocols.map((f: any) => <option key={f.value} value={f.value}>{f.value.toUpperCase()} ({f.count})</option>)}
          </Select>
          <Select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            <option value="newest">{L('جدیدترین', 'Newest first')}</option>
            <option value="oldest">{L('قدیمی‌ترین', 'Oldest first')}</option>
            <option value="user">{L('نام کاربر', 'Username')}</option>
            <option value="duration">{L('بیشترین مدت', 'Longest first')}</option>
          </Select>
        </div>

        {!items.length ? <EmptyState title={L('اتصال فعالی نیست', 'No active connection')} desc={L('جدول هر ۵ ثانیه از هسته به‌روزرسانی می‌شود.', 'The table refreshes from the core every 5 seconds.')} /> : (
          <>
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-start text-[11px] text-muted">
                    <th className="py-2 text-start font-medium">{L('کاربر', 'User')}</th>
                    <th className="py-2 text-start font-medium">IP</th>
                    <th className="py-2 text-start font-medium">ISP</th>
                    <th className="py-2 text-start font-medium">{L('کشور', 'Country')}</th>
                    <th className="py-2 text-start font-medium">ASN</th>
                    <th className="py-2 text-start font-medium">{L('پروتکل', 'Protocol')}</th>
                    <th className="py-2 text-start font-medium">{L('شروع', 'Connected at')}</th>
                    <th className="py-2 text-start font-medium">{L('مدت', 'Duration')}</th>
                    <th className="py-2 text-start font-medium">{L('وضعیت', 'Status')}</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => (
                    <tr key={r.id} className="border-b border-line/60 last:border-0">
                      <td className="py-2">
                        {r.userId ? <button className="text-accent" onClick={() => setDetail(r)}>{r.username}</button> : <span className="text-muted">{r.shared ? L('IP مشترک — نامشخص', 'Shared IP — unknown') : L('نامشخص', 'Unknown')}</span>}
                      </td>
                      <td className="ltr py-2 font-mono text-xs">{r.sourceIp ?? '—'}</td>
                      <td className="py-2 text-xs">{r.isp ?? <span className="text-muted">Unknown</span>}{r.org && r.org !== r.isp && <div className="text-[10px] text-muted" title={r.org}>{r.org}</div>}</td>
                      <td className="py-2">{r.country ? <Flag c={{ code: r.country }} withName /> : <span className="text-muted">—</span>}</td>
                      <td className="ltr py-2 text-xs">{r.asn ?? '—'}</td>
                      <td className="py-2"><Badge tone={protoTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge></td>
                      <td className="py-2 text-xs text-muted">{dateTime(r.startedAt)}</td>
                      <td className="py-2 text-xs">{duration(Math.floor(r.durationMs / 1000))}</td>
                      <td className="py-2"><Badge tone="ok">{L('فعال', 'active')}</Badge></td>
                      <td className="py-2">
                        {write && r.userId && (
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => disconnect(r)}>{L('قطع', 'Close')}</Button>
                            <Button size="sm" variant="danger" onClick={() => disconnectUser(r)}>{L('همه', 'All')}</Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* mobile: one card per session */}
            <div className="space-y-2 lg:hidden">
              {items.map((r) => (
                <div key={r.id} className="rounded-xl border border-line/70 bg-panel2/40 p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{r.userId ? r.username : L('نامشخص', 'Unknown')}</span>
                    <Badge tone={protoTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge>
                  </div>
                  <div className="ltr mt-1 font-mono text-xs">{r.sourceIp ?? '—'}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                    <span>{r.isp ?? 'Unknown'}</span>{r.country ? <Flag c={{ code: r.country }} /> : null}<span>{r.asn ?? ''}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-muted">
                    <span>{dateTime(r.startedAt)}</span>
                    <span>{duration(Math.floor(r.durationMs / 1000))}</span>
                  </div>
                  {write && r.userId && (
                    <div className="mt-2 flex gap-2">
                      <Button size="sm" variant="ghost" onClick={() => disconnect(r)}>{L('قطع این اتصال', 'Close this')}</Button>
                      <Button size="sm" variant="danger" onClick={() => disconnectUser(r)}>{L('قطع همهٔ کاربر', 'Close user')}</Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </Card>

      <Modal open={!!detail} onClose={() => setDetail(null)} title={L('جزئیات اتصال', 'Connection details')}>
        {detail && (
          <div className="space-y-2 text-sm">
            {[
              [L('کاربر', 'User'), detail.username ?? '—'],
              [L('شناسهٔ اتصال', 'Connection id'), detail.id],
              ['IP', detail.sourceIp ?? '—'],
              ['ISP', detail.isp ?? 'Unknown'],
              [L('سازمان', 'Organisation'), detail.org ?? '—'],
              ['ASN', detail.asn ?? '—'],
              [L('کشور', 'Country'), detail.country?.toUpperCase() ?? '—'],
              [L('پروتکل', 'Protocol'), detail.protocol || '—'],
              [L('Inbound', 'Inbound'), detail.inboundTag || '—'],
              [L('شروع', 'Started'), dateTime(detail.startedAt)],
              [L('مدت', 'Duration'), duration(Math.floor(detail.durationMs / 1000))],
              [L('آخرین مشاهده', 'Last seen'), ago(detail.lastSeenAt)]
            ].map(([k, v]) => (
              <div key={k as string} className="flex justify-between gap-3 border-b border-line/50 py-1.5 last:border-0">
                <span className="text-muted">{k}</span><span className="ltr min-w-0 truncate text-end">{v}</span>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}

function History() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const { data, error } = useApi<any>(`/api/admin/connections/history?page=${page}&pageSize=50${search ? `&search=${encodeURIComponent(search)}` : ''}`, { interval: 20000 });
  if (error && !data) return <Card><div className="text-sm text-bad">{error}</div></Card>;
  if (!data) return <Loading />;
  const items: any[] = data.items;
  return (
    <Card>
      <div className="mb-3 max-w-sm"><SearchInput value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder={L('کاربر، IP یا ISP', 'User, IP or ISP')} /></div>
      {!items.length ? <EmptyState title={L('تاریخچه‌ای نیست', 'No history yet')} desc={L('با اولین اتصال، ردیف‌ها ساخته می‌شوند. پاک‌سازی خودکار طبق تنظیمات نگهداری انجام می‌شود.', 'Rows appear with the first connection; retention cleanup follows the Settings value.')} /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-[11px] text-muted">
                <th className="py-2 text-start font-medium">{L('کاربر', 'User')}</th>
                <th className="py-2 text-start font-medium">IP</th>
                <th className="py-2 text-start font-medium">ISP / ASN</th>
                <th className="py-2 text-start font-medium">{L('پروتکل', 'Protocol')}</th>
                <th className="py-2 text-start font-medium">{L('شروع', 'Started')}</th>
                <th className="py-2 text-start font-medium">{L('پایان', 'Ended')}</th>
                <th className="py-2 text-start font-medium">{L('علت قطع', 'Close reason')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className="border-b border-line/60 last:border-0">
                  <td className="py-2">{r.username || <span className="text-muted">—</span>}</td>
                  <td className="ltr py-2 font-mono text-xs">{r.source_ip ?? '—'}</td>
                  <td className="py-2 text-xs">{r.isp ?? 'Unknown'} <span className="text-muted">{r.asn ?? ''}</span></td>
                  <td className="py-2"><Badge tone={protoTone(r.protocol)} className="uppercase">{r.protocol || '?'}</Badge></td>
                  <td className="py-2 text-xs text-muted">{dateTime(r.started_at)}</td>
                  <td className="py-2 text-xs text-muted">{r.ended_at ? dateTime(r.ended_at) : L('فعال', 'active')}</td>
                  <td className="py-2 text-xs">{r.ended_at ? reasonLabel(r.close_reason) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-3 flex items-center justify-between text-xs text-muted">
        <span>{fa(data.total)} {L('ردیف', 'rows')}</span>
        <div className="flex gap-2">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>{L('قبلی', 'Previous')}</Button>
          <Button size="sm" disabled={page * 50 >= data.total} onClick={() => setPage((p) => p + 1)}>{L('بعدی', 'Next')}</Button>
        </div>
      </div>
    </Card>
  );
}
