import { Area, AreaChart, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card } from '../components/ui';
import { L } from '../lib/i18n';
import { timeOnly } from '../lib/format';

const COLORS = ['#39ff88', '#22c55e', '#60a5fa', '#f59e0b', '#a78bfa', '#f472b6'];

export default function DashboardCharts({ d }: { d: any }) {
  return (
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
  );
}
