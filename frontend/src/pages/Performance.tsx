import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { post, put } from '../lib/api';
import { Badge, Button, Card, Loading, PageHeader, Select, Toggle, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { dateTime } from '../lib/format';
import type { Can } from '../App';

const n = (v: number | null | undefined, unit = '') => (v == null ? <span className="text-muted">{L('تست نشده', 'Not Tested')}</span> : <span className="ltr">{v}{unit}</span>);
const tone = (s: number | null) => (s == null ? 'default' : s >= 70 ? 'ok' : s >= 40 ? 'warn' : 'bad');

function Pick({ r, title }: { r: any; title: string }) {
  return (
    <Card title={title}>
      {!r ? <div className="py-4 text-center text-sm text-muted">{L('هنوز بنچمارکی اجرا نشده (تست نشده)', 'No benchmark yet (Not Tested)')}</div> : (
        <div className="space-y-1 text-sm">
          <div className="flex items-center justify-between"><b className="ltr">{r.protocol} · {r.variant}</b><Badge tone={tone(r.score)}>{L('امتیاز', 'score')} {r.score}</Badge></div>
          <div className="text-xs text-muted">{r.server_name} · {dateTime(r.ts)}</div>
          <div className="ltr text-xs">ping {r.ping_ms} ms · jitter {r.jitter_ms ?? '—'} ms · TTFB {r.ttfb_ms ?? '—'} ms · ↓ {r.down_mbps ?? '—'} · ↑ {r.up_mbps ?? '—'} Mbit/s · loss {r.loss_pct}%</div>
        </div>
      )}
    </Card>
  );
}

export function PerformancePage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/benchmark', { interval: 3000 });
  const { data: sv } = useApi<any>('/api/admin/servers');
  const [server, setServer] = useState(0);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (!d) return <Loading />;
  const st = d.status;
  const run = async () => {
    setBusy(true);
    try {
      await post('/api/admin/benchmark/run', { serverId: server });
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('بنچمارک و اتصال هوشمند', 'Benchmark & Smart Connection')} desc={d.note} actions={can('servers.manage') && (
        <div className="flex items-center gap-2">
          <Select value={server} onChange={(e) => setServer(Number(e.target.value))}>
            <option value={0}>{L('لوپ‌بک (فقط خود سرور)', 'Loopback (this host only)')}</option>
            {(sv?.items ?? []).filter((s: any) => s.enabled && s.endpoint).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
          <Button icon="refresh" disabled={busy || st.running} onClick={run}>{st.running ? `${st.done}/${st.total}…` : L('اجرای بنچمارک', 'Run benchmark')}</Button>
        </div>
      )} />
      {st.running && <div className="text-sm text-muted">{L('در حال اندازه‌گیری', 'Measuring')} <span className="ltr">{st.current}</span> ({st.done}/{st.total})</div>}
      {st.error && <div className="text-sm text-bad">{st.error}</div>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Pick r={d.best} title={L('بهترین کانفیگ (اندازه‌گیری‌شده)', 'Best config (measured)')} />
        <Pick r={d.fallback} title={L('جایگزین (خانوادهٔ انتقال دیگر)', 'Fallback (different transport family)')} />
      </div>
      <Card title={L('مرتب‌سازی اشتراک بر اساس امتیاز', 'Order subscriptions by score')}>
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted">{L('خاموش به‌طور پیش‌فرض. فقط نتایج ۲۴ ساعت اخیر؛ کانفیگ‌های تست‌نشده جای خود را بعد از تست‌شده‌ها حفظ می‌کنند. اندازه‌گیری از سرور است، نه از شبکهٔ کاربر.', 'Off by default. Uses results from the last 24 h; untested configs keep their order after the measured ones. Measured from the server, not from the user\'s network.')}</span>
          <Toggle checked={!!d.smartOrder} disabled={!can('settings.write')} onChange={async (v) => { await put('/api/admin/settings/network', { smartOrder: v }); reload(); }} />
        </div>
        <div className="mt-2 text-xs text-muted">{L('هدف تست:', 'Test target:')} <code className="ltr">{d.target}</code></div>
      </Card>
      <Card title={L('آخرین نتایج هر کانفیگ', 'Latest result per config')}>
        {!d.latest.length ? <div className="py-6 text-center text-sm text-muted">{L('تست نشده', 'Not Tested')}</div> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-muted"><tr><th className="p-2 text-start">{L('کانفیگ', 'Config')}</th><th className="p-2">{L('سرور', 'Server')}</th><th className="p-2">{L('امتیاز', 'Score')}</th><th className="p-2">Ping</th><th className="p-2">Jitter</th><th className="p-2">TTFB</th><th className="p-2">↓ Mbit/s</th><th className="p-2">↑ Mbit/s</th><th className="p-2">Loss</th><th className="p-2">{L('زمان', 'When')}</th></tr></thead>
              <tbody>
                {d.latest.map((r: any) => (
                  <tr key={r.id} className="border-t border-line">
                    <td className="p-2 ltr">{r.protocol} · {r.variant}{!r.ok && <div className="text-xs text-bad">{r.error}</div>}</td>
                    <td className="p-2 text-center">{r.server_name}</td>
                    <td className="p-2 text-center"><Badge tone={tone(r.score)}>{r.score ?? '—'}</Badge></td>
                    <td className="p-2 text-center">{n(r.ping_ms, ' ms')}</td>
                    <td className="p-2 text-center">{n(r.jitter_ms, ' ms')}</td>
                    <td className="p-2 text-center">{n(r.ttfb_ms, ' ms')}</td>
                    <td className="p-2 text-center">{n(r.down_mbps)}</td>
                    <td className="p-2 text-center">{n(r.up_mbps)}</td>
                    <td className="p-2 text-center ltr">{r.loss_pct}%</td>
                    <td className="p-2 text-center text-xs text-muted">{dateTime(r.ts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
