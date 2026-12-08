import { useState } from 'react';
import { Area, AreaChart, Bar, BarChart, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi } from '../lib/hooks';
import { Card, Loading, PageHeader, StatCard, Tabs } from '../components/ui';
import { L } from '../lib/i18n';
import { bytes } from '../lib/format';

const COLORS = ['#39ff88', '#22c55e', '#60a5fa', '#f59e0b', '#a78bfa', '#f472b6'];
const tip = { contentStyle: { background: '#111412', border: '1px solid #232b25' }, formatter: (v: number) => bytes(v) };

export function AnalyticsPage() {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const { data: d } = useApi<any>(`/api/admin/analytics?days=${days}`, { interval: 60_000 });
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('پایش', 'Monitor')} title={L('آمار ترافیک', 'Traffic analytics')} desc={d?.measurement} actions={<Tabs value={days} onChange={setDays} items={[{ value: '7', label: L('۷ روز', '7 d') }, { value: '30', label: L('۳۰ روز', '30 d') }, { value: '90', label: L('۹۰ روز', '90 d') }]} />} />
      {!d ? <Loading /> : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatCard label={L('ارسال', 'Upload')} value={bytes(d.total.up)} />
            <StatCard label={L('دریافت', 'Download')} value={bytes(d.total.down)} />
            <StatCard label={L('مجموع', 'Total')} value={bytes(d.total.up + d.total.down)} tone="accent" />
            <StatCard label={L('سرعت لحظه‌ای', 'Live')} value={`${bytes(d.live.down)}/s`} hint={`↑ ${bytes(d.live.up)}/s`} />
          </div>
          <Card title={L('روزانه (به وقت تهران)', 'Daily (Tehran time)')}>
            {!d.daily.length ? <div className="py-10 text-center text-sm text-muted">{L('هنوز ترافیکی ثبت نشده', 'No traffic recorded yet')}</div> : (
              <div className="ltr h-64"><ResponsiveContainer><AreaChart data={d.daily}><XAxis dataKey="day" fontSize={11} stroke="#6b7a70" /><YAxis tickFormatter={(v) => bytes(v)} fontSize={10} width={70} stroke="#6b7a70" /><Tooltip {...tip} /><Area dataKey="down" name={L('دریافت', 'Download')} stroke="#39ff88" fill="#39ff8833" /><Area dataKey="up" name={L('ارسال', 'Upload')} stroke="#60a5fa" fill="#60a5fa22" /></AreaChart></ResponsiveContainer></div>
            )}
          </Card>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title={L('ماهانه', 'Monthly')}>
              {!d.monthly.length ? <div className="text-sm text-muted">—</div> : <div className="ltr h-56"><ResponsiveContainer><BarChart data={d.monthly}><XAxis dataKey="month" fontSize={11} stroke="#6b7a70" /><YAxis tickFormatter={(v) => bytes(v)} fontSize={10} width={70} stroke="#6b7a70" /><Tooltip {...tip} /><Bar dataKey="down" stackId="a" fill="#39ff88" /><Bar dataKey="up" stackId="a" fill="#60a5fa" /></BarChart></ResponsiveContainer></div>}
            </Card>
            <Card title={L('بر اساس پروتکل', 'By protocol')}>
              {!d.byProtocol.length ? <div className="text-sm text-muted">—</div> : <div className="ltr h-56"><ResponsiveContainer><PieChart><Pie data={d.byProtocol} dataKey="bytes" nameKey="protocol" innerRadius={45} outerRadius={75} label={(e: any) => e.protocol}>{d.byProtocol.map((_: any, i: number) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}</Pie><Tooltip {...tip} /></PieChart></ResponsiveContainer></div>}
            </Card>
          </div>
          <Card title={L('مصرف کاربران', 'Per-user usage')} bodyClass="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted"><tr className="border-b border-line"><th className="p-3 text-start">{L('کاربر', 'User')}</th><th className="p-3 text-start">{L('این بازه', 'This period')}</th><th className="p-3 text-start">{L('دورهٔ فعلی / سقف', 'Current / limit')}</th><th className="p-3 text-start">{L('باقی‌مانده', 'Remaining')}</th><th className="p-3 text-start">{L('کل', 'Lifetime')}</th></tr></thead>
                <tbody>{d.users.map((u: any) => <tr key={u.id} className="border-b border-line last:border-0"><td className="ltr p-3">{u.username}</td><td className="ltr p-3 text-xs">↑ {bytes(u.period.up)} ↓ {bytes(u.period.down)}</td><td className="ltr p-3 text-xs">{bytes(u.used)} / {u.quotaBytes ? bytes(u.quotaBytes) : '∞'}</td><td className="ltr p-3 text-xs">{u.remaining == null ? '∞' : bytes(u.remaining)}</td><td className="ltr p-3 text-xs">{bytes(u.lifetime)}</td></tr>)}</tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
