import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { get, post } from '../lib/api';
import { Card, Button, Badge, Loading, PageHeader, Input, Tabs } from '../components/ui';
import { Icon } from '../components/icons';
import { L } from '../lib/i18n';
import { Row } from './Dashboard';

const toneFor = (q: number) => (q >= 80 ? 'ok' : q >= 50 ? 'warn' : 'bad');

export function IpIntelPage({ can }: { can: (p: string) => boolean }) {
  const [ip, setIp] = useState('');
  const [report, setReport] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [compareIps, setCompareIps] = useState('');
  const [compareRes, setCompareRes] = useState<any>(null);
  const [tab, setTab] = useState<'single' | 'compare' | 'keys' | 'health'>('single');
  const [keys, setKeys] = useState({ ipqualityscore: '', proxycheck: '' });
  const [keyMsg, setKeyMsg] = useState<string | null>(null);
  const servers = useApi<any>('/api/admin/ip-intel/servers');

  const analyze = async (target?: string) => {
    const t = (target ?? ip).trim();
    if (!t) return;
    setLoading(true);
    setError(null);
    try {
      const r = await post<any>('/api/admin/ip-intel/analyze', { ip: t });
      setReport(r.item);
    } catch (e) {
      setError((e as Error).message);
      setReport(null);
    } finally {
      setLoading(false);
    }
  };

  const loadKeys = async () => {
    try {
      const r = await get<any>('/api/admin/ip-intel/keys');
      setKeyMsg(JSON.stringify(r.items));
    } catch (e) {
      setKeyMsg((e as Error).message);
    }
  };

  const saveKeys = async () => {
    try {
      await post('/api/admin/ip-intel/keys', { ipqualityscore: keys.ipqualityscore, proxycheck: keys.proxycheck });
      setKeyMsg(L('ذخیره شد', 'Saved'));
    } catch (e) {
      setKeyMsg((e as Error).message);
    }
  };

  const doCompare = async () => {
    const ips = compareIps.split(/[\s,]+/).filter(Boolean);
    if (ips.length < 2) return;
    setLoading(true);
    setError(null);
    try {
      const r = await post<any>('/api/admin/ip-intel/compare', { ips });
      setCompareRes(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const analyzeServer = async (id: number) => {
    setLoading(true);
    setError(null);
    try {
      const r = await post<any>('/api/admin/ip-intel/server-check', { id });
      setReport(r.item);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadHealth = async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await post<any>('/api/admin/ip-intel/health', {});
      setReport(r.item);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('IP Intelligence', 'IP Intelligence')} desc={L('بررسی سلامت IP، تشخیص دیتاسنتر، اعتبار شبکه و دلایل Risk Score.', 'IP health, datacenter detection, network reputation and risk reasons.')} />
      <Tabs value={tab} onChange={(v) => setTab(v as any)} items={[
        { value: 'single', label: L('بررسی IP', 'Single IP') },
        { value: 'compare', label: L('مقایسه', 'Compare') },
        { value: 'health', label: L('سلامت سرور', 'Server health') },
        { value: 'keys', label: L('API Keys', 'API Keys') }
      ]} />

      {tab === 'single' && (
        <Card title={L('بررسی یک IP', 'Analyze one IP')}>
          <div className="flex gap-2">
            <Input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="8.8.8.8 or 2001:4860:4860::8888" className="flex-1" />
            <Button icon="search" onClick={() => analyze()} disabled={loading}>{L('بررسی', 'Analyze')}</Button>
          </div>
          {error && <div className="mt-3 text-sm text-bad">{error}</div>}
          {loading && <Loading />}
          {report && <ReportView report={report} />}
        </Card>
      )}

      {tab === 'compare' && (
        <Card title={L('مقایسه IPها', 'Compare IPs')}>
          <div className="flex gap-2">
            <Input value={compareIps} onChange={(e) => setCompareIps(e.target.value)} placeholder="1.1.1.1, 8.8.8.8" className="flex-1" />
            <Button icon="search" onClick={doCompare} disabled={loading}>{L('مقایسه', 'Compare')}</Button>
          </div>
          {error && <div className="mt-3 text-sm text-bad">{error}</div>}
          {loading && <Loading />}
          {compareRes?.items && (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="text-muted">
                  <th className="p-2 text-start">IP</th>
                  <th className="p-2">Type</th>
                  <th className="p-2">Country</th>
                  <th className="p-2">City</th>
                  <th className="p-2">ASN</th>
                  <th className="p-2">Quality</th>
                  <th className="p-2">Reputation</th>
                  <th className="p-2">Blacklist</th>
                </tr></thead>
                <tbody>
                  {compareRes.items.map((r: any, i: number) => (
                    <tr key={i} className="border-t border-line/40">
                      <td className="p-2 ltr">{r.ip ?? r.error}</td>
                      <td className="p-2">{r.ipType ?? '—'}</td>
                      <td className="p-2">{r.country ?? '—'}</td>
                      <td className="p-2">{r.city ?? '—'}</td>
                      <td className="p-2 ltr">{r.asn ?? '—'}</td>
                      <td className="p-2">{r.qualityScore ?? '—'}</td>
                      <td className="p-2">{r.reputation ?? '—'}</td>
                      <td className="p-2">{r.blacklist?.listed ? (r.blacklist.lists.join(', ') || 'yes') : 'no'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {tab === 'health' && (
        <div className="space-y-4">
          <Card title={L('سلامت IP سرور پنل', 'Panel server IP health')} action={<Button icon="refresh" onClick={loadHealth} disabled={loading}>{L('بررسی', 'Check')}</Button>}>
            {error && <div className="mt-3 text-sm text-bad">{error}</div>}
            {loading && <Loading />}
            {report && <ReportView report={report} />}
          </Card>
          <Card title={L('سرورهای متصل', 'Connected servers')}>
            <div className="space-y-2">
              {(servers.data?.items ?? []).map((s: any) => (
                <div key={s.id} className="flex items-center justify-between gap-3 border-b border-line/40 py-1.5 last:border-0">
                  <div className="text-sm">{s.name} <span className="text-xs text-muted ltr">{s.address || '—'} ({s.kind})</span></div>
                  <Button size="sm" variant="secondary" onClick={() => analyzeServer(s.id)} disabled={loading || !s.address}>{L('بررسی', 'Check')}</Button>
                </div>
              ))}
              {!servers.data?.items?.length && <div className="text-sm text-muted">{L('سروری یافت نشد', 'No servers')}</div>}
            </div>
          </Card>
        </div>
      )}

      {tab === 'keys' && (
        <Card title={L('تنظیم API Key', 'API Keys')}>
          <div className="space-y-3">
            <Field label="IPQualityScore API key">
              <Input value={keys.ipqualityscore} onChange={(e) => setKeys({ ...keys, ipqualityscore: e.target.value })} placeholder="leave empty to disable" />
            </Field>
            <Field label="ProxyCheck.io API key">
              <Input value={keys.proxycheck} onChange={(e) => setKeys({ ...keys, proxycheck: e.target.value })} placeholder="leave empty to disable" />
            </Field>
            <div className="flex gap-2">
              <Button onClick={saveKeys}>{L('ذخیره', 'Save')}</Button>
              <Button variant="secondary" onClick={loadKeys}>{L('وضعیت', 'Status')}</Button>
            </div>
            {keyMsg && <div className="text-xs text-muted break-all">{keyMsg}</div>}
            <p className="text-[11px] text-muted">{L('کلیدها رمزنگاری شده ذخیره می‌شوند و در فرانت نمایش داده نمی‌شوند.', 'Keys are stored encrypted and never shown in the frontend.')}</p>
          </div>
        </Card>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><div className="mb-1 text-xs text-muted">{label}</div>{children}</div>;
}

function ReportView({ report }: { report: any }) {
  if (!report) return null;
  return (
    <div className="mt-4 space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Stat label={L('IP عمومی', 'IP')} value={report.ip} />
        <Stat label="IPv4/IPv6" value={report.version ? `IPv${report.version}` : '—'} />
        <Stat label={L('کشور', 'Country')} value={`${report.country ?? 'Unknown'} ${report.countryName ? `(${report.countryName})` : ''}`} />
        <Stat label={L('شهر', 'City')} value={report.city ?? 'Unknown'} />
        <Stat label="ASN" value={report.asn ?? 'Unknown'} />
        <Stat label="ISP" value={report.isp ?? 'Unknown'} />
        <Stat label={L('سازمان', 'Organization')} value={report.org ?? 'Unknown'} />
        <Stat label={L('محدوده شبکه', 'Network range')} value={report.networkRange ?? 'Unknown'} />
        <Stat label={L('نوع IP', 'IP type')} value={report.ipType ?? 'Unknown'} />
        <Stat label={L('دیتاسنتر', 'Data center')} value={report.datacenter == null ? 'Unknown' : report.datacenter ? L('بله', 'yes') : L('خیر', 'no')} />
        <Stat label="Reverse DNS" value={report.reverseDns ?? 'Unknown'} />
        <Stat label={L('سازگاری DNS', 'DNS consistency')} value={report.dnsConsistent == null ? 'Unknown' : report.dnsConsistent ? L('بله', 'yes') : L('خیر', 'no')} />
        <Stat label={L('Reputation', 'Reputation')} value={report.reputation ?? 'Unknown'} />
        <Stat label="Blacklist" value={report.blacklist?.listed ? (report.blacklist.lists.join(', ') || L('بله', 'yes')) : L('خیر', 'no')} />
        <Stat label={L('گزارش Abuse', 'Abuse reports')} value={report.abuseReports ?? 'Unknown'} />
        <Stat label={L('Fraud Score (خارجی)', 'Fraud score (external)')} value={report.fraudScore ?? 'Unknown'} />
        <Stat label={L('امتیاز کیفیت IP', 'IP quality score')} value={<Badge tone={toneFor(report.qualityScore)}>{report.qualityScore}</Badge>} />
        <Stat label={L('آخرین بررسی', 'Last checked')} value={new Date(report.lastChecked).toLocaleString()} />
      </div>

      <Card title={L('دلایل امتیاز کیفیت', 'Quality score reasons')}>
        <ul className="list-disc space-y-1 ps-5 text-sm">
          {(report.qualityReasons ?? []).map((r: string, i: number) => <li key={i}>{r}</li>)}
        </ul>
      </Card>

      {report.differences?.length > 0 && (
        <Card title={L('تفاوت‌های بین منابع', 'Differences between sources')}>
          <ul className="list-disc space-y-1 ps-5 text-sm">
            {report.differences.map((r: string, i: number) => <li key={i}>{r}</li>)}
          </ul>
        </Card>
      )}

      <Card title={L('منابع', 'Sources')}>
        <div className="space-y-1 text-sm">
          {(report.sources ?? []).map((s: any, i: number) => (
            <div key={i} className="flex items-center justify-between">
              <span>{s.name}</span>
              <span className="text-xs text-muted">{new Date(s.checkedAt).toLocaleTimeString()} · conf {s.confidence}</span>
            </div>
          ))}
        </div>
      </Card>

      {report.providerData?.length > 0 && (
        <Card title={L('داده‌های Provider', 'Provider data')}>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-muted">
                <th className="p-2 text-start">Provider</th>
                <th className="p-2">Country</th>
                <th className="p-2">City</th>
                <th className="p-2">ASN</th>
                <th className="p-2">ISP</th>
                <th className="p-2">Type</th>
                <th className="p-2">Fraud</th>
              </tr></thead>
              <tbody>
                {report.providerData.map((p: any, i: number) => (
                  <tr key={i} className="border-t border-line/40">
                    <td className="p-2">{p.provider}</td>
                    <td className="p-2">{p.country ?? '—'}</td>
                    <td className="p-2">{p.city ?? '—'}</td>
                    <td className="p-2 ltr">{p.asn ?? '—'}</td>
                    <td className="p-2">{p.isp ?? p.org ?? '—'}</td>
                    <td className="p-2">{p.ipType}</td>
                    <td className="p-2">{p.fraudScore ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-line/40 bg-s2/40 p-3">
      <div className="text-[11px] text-muted">{label}</div>
      <div className="mt-1 text-sm font-medium break-all">{value}</div>
    </div>
  );
}
