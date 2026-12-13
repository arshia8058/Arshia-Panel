import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, Field, Input, Loading, Modal, PageHeader, Select, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa, ms } from '../lib/format';
import { StatusLabel } from '../lib/common';
import type { Can } from '../App';

export function ProtocolsPage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/protocols', { interval: 20_000 });
  const settings = useApi<any>('/api/admin/settings');
  const [busy, setBusy] = useState<string | null>(null);
  const [add, setAdd] = useState(false);
  const [egress, setEgress] = useState<string | null>(null);
  const [egressCheck, setEgressCheck] = useState<any>(null);
  const toast = useToast();
  const confirm = useConfirm();
  const manage = can('protocols.manage');
  if (!d) return <Loading />;
  const test = async (key: string) => {
    setBusy(key);
    try {
      const r = await post<any>('/api/admin/protocols/test', { key });
      if (key === 'all') toast(L('همهٔ آزمون‌ها اجرا شد', 'All tests finished'));
      else toast(r.result.ok ? `OK · ${ms(r.result.ms)}` : r.result.error, r.result.ok ? 'ok' : 'bad');
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('پروتکل‌ها', 'Protocols')} desc={L('وضعیت هر پروتکل از آزمون اتصال واقعی می‌آید: یک کلاینت واقعی Xray با همان لینک تولیدشده وصل می‌شود و از طریق همان اتصال یک درخواست HTTP واقعی می‌فرستد.', 'Each label comes from a real connection test: a real Xray client connects with the generated link and fetches a URL through that connection.')} actions={manage && <Button variant="primary" icon="play" loading={busy === 'all'} onClick={() => test('all')}>{L('آزمون همه', 'Test all')}</Button>} />
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
        {d.protocols.map((p: any) => (
          <Card key={p.name} bodyClass="space-y-2">
            <div className="flex items-center justify-between"><span className="ltr font-bold uppercase">{p.name}</span>{manage && <Toggle checked={p.enabled} onChange={async (v) => { await put(`/api/admin/protocols/${p.name}`, { enabled: v }); reload(); }} />}</div>
            <StatusLabel label={p.label} />
            <p className="text-xs leading-5 text-muted">{p.detail}</p>
          </Card>
        ))}
      </div>
      <Card title="Xray-core" action={manage && <Button size="sm" icon="refresh" onClick={async () => { await post('/api/admin/xray/restart'); reload(); }}>{L('راه‌اندازی مجدد', 'Restart')}</Button>}>
        <div className="flex flex-wrap gap-3 text-sm">
          <Badge tone={d.xray.state === 'running' ? 'ok' : 'bad'}>{d.xray.state}</Badge>
          {d.xray.version && <span className="ltr">v{d.xray.version} ({d.xray.source})</span>}
          {d.xray.startedAt && <span className="text-muted">{L('شروع', 'started')} {ago(d.xray.startedAt)}</span>}
          <span className="text-muted">{L('ری‌استارت خودکار', 'auto-restarts')}: {d.xray.restarts}</span>
        </div>
        {d.xray.error && <div className="mt-2 text-xs text-bad">{d.xray.error}</div>}
        {!!d.xray.output.length && <pre className="ltr mt-2 max-h-40 overflow-auto rounded-lg bg-panel2 p-2 text-[11px]">{d.xray.output.join('\n')}</pre>}
      </Card>
      <ConfigHealth manage={manage} />
      <Card title={L('ورودی‌ها (Inbounds)', 'Inbounds')} action={manage && <Button size="sm" icon="plus" onClick={() => setAdd(true)}>{L('ورودی جدید', 'Add inbound')}</Button>} bodyClass="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted"><tr className="border-b border-line"><th className="p-3 text-start">Tag</th><th className="p-3 text-start">{L('مسیر', 'Path')}</th><th className="p-3 text-start">{L('آخرین آزمون واقعی', 'Last real test')}</th><th className="p-3" /></tr></thead>
            <tbody>
              {d.inbounds.map((i: any) => (
                <tr key={i.id} className="border-b border-line last:border-0">
                  <td className="ltr p-3"><div className="font-medium">{i.tag}</div><div className="text-[11px] text-muted">{i.protocol} / {i.transport}{i.settings.method ? ` / ${i.settings.method}` : ''}</div></td>
                  <td className="ltr p-3 font-mono text-xs">{i.path}</td>
                  <td className="p-3 text-xs">{i.test ? <span className={i.test.ok ? 'text-ok' : 'text-bad'}>{i.test.ok ? `✓ ${ms(i.test.ms)}` : `✗ ${i.test.error}`} <span className="text-muted">· {ago(i.test.at)}</span></span> : <span className="text-muted">{L('آزمایش‌نشده', 'not tested')}</span>}{i.test?.detail && <div className="ltr text-[10px] text-muted">{i.test.detail}</div>}</td>
                  <td className="p-3">
                    <div className="flex items-center justify-end gap-1">
                      {manage && <Toggle checked={i.enabled} onChange={async (v) => { await put(`/api/admin/inbounds/${i.id}`, { enabled: v }); reload(); }} />}
                      {manage && <Button size="sm" variant="ghost" icon="play" loading={busy === i.tag} onClick={() => test(i.tag)}>{L('آزمون', 'Test')}</Button>}
                      {manage && <Button size="sm" variant="ghost" icon="edit" onClick={async () => { const p = prompt(L('مسیر جدید', 'New path'), i.path); if (p && p !== i.path) { try { await put(`/api/admin/inbounds/${i.id}`, { path: p }); reload(); } catch (e) { toast((e as Error).message, 'bad'); } } }} />}
                      {manage && <Button size="sm" variant="ghost" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف ورودی', 'Delete inbound'), message: i.tag, danger: true })) { await del(`/api/admin/inbounds/${i.id}`); reload(); } }} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title={L('اتصال خروجی پنل (Egress)', 'Panel egress (upstream)')}>
        <p className="mb-2 text-xs text-muted">{L('ترافیک همهٔ کاربران Xray از این لینک (VLESS/VMess/Trojan/SS یا JSON یک Outbound) عبور می‌کند. خالی = مستقیم. اگر سرور مقصد در دسترس نباشد، به مسیر مستقیم برنمی‌گردد.', 'All Xray user traffic leaves through this link (VLESS/VMess/Trojan/SS or one outbound JSON). Empty = direct. No silent fallback to direct.')}</p>
        <Textarea rows={3} className="ltr font-mono text-xs" value={egress ?? settings.data?.network.egressLink ?? ''} onChange={(e) => setEgress(e.target.value)} disabled={!can('settings.write')} />
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" disabled={!egress} onClick={async () => { try { setEgressCheck(await post('/api/admin/egress/check', { link: egress })); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('بررسی با xray -test', 'Validate (xray -test)')}</Button>
          {can('settings.write') && <Button size="sm" variant="primary" onClick={async () => { try { await put('/api/admin/settings/network', { egressLink: egress ?? '' }); toast(L('اعمال شد؛ Xray دوباره راه‌اندازی شد', 'Applied; Xray restarted')); settings.reload(); reload(); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ذخیره و اعمال', 'Save & apply')}</Button>}
        </div>
        {egressCheck && <div className={`mt-2 text-xs ${egressCheck.valid ? 'text-ok' : 'text-bad'}`}>{egressCheck.valid ? '✓ valid' : egressCheck.output} <span className="text-muted">— {egressCheck.note}</span></div>}
      </Card>
      {manage && <ProfilesCard />}
      <Card title={L('پروتکل‌های حذف‌شده', 'Removed protocols')}>
        {d.dropped.map((x: any) => <div key={x.name} className="border-b border-line py-2 text-xs last:border-0"><b className="ltr uppercase">{x.name}</b> — <span className="text-muted">{x.reason}</span></div>)}
      </Card>
      {add && <AddInbound methods={d.ssMethods} onClose={() => setAdd(false)} onDone={() => { setAdd(false); reload(); }} />}
    </div>
  );
}

function AddInbound({ methods, onClose, onDone }: { methods: string[]; onClose: () => void; onDone: () => void }) {
  // options come from the Connection Profile registry (/api/admin/profiles): only supported, version-active profiles;
  // this form creates the WebSocket / HTTPUpgrade inbounds (gRPC / XHTTP / REALITY inbounds are seeded by the panel)
  const reg = useApi<any>('/api/admin/profiles');
  const usable: any[] = (reg.data?.profiles ?? []).filter((p: any) => p.security === 'none' && !p.mode && p.availability?.active && ['ws', 'httpupgrade'].includes(p.transport));
  const protos: string[] = [...new Set<string>(usable.map((p: any) => p.protocol))];
  const transportsFor = (proto: string): string[] => usable.filter((p: any) => p.protocol === proto).map((p: any) => p.transport as string);
  const [f, setF] = useState({ protocol: 'vless', transport: 'ws', path: `/${Math.random().toString(36).slice(2, 10)}`, method: 'aes-256-gcm' });
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal open onClose={onClose} title={L('ورودی جدید', 'New inbound')} footer={<Button variant="primary" onClick={async () => { try { await post('/api/admin/inbounds', { ...f, method: f.protocol === 'shadowsocks' ? f.method : undefined }); onDone(); } catch (e) { setErr((e as Error).message); } }}>{L('افزودن', 'Add')}</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={L('پروتکل', 'Protocol')}><Select value={f.protocol} onChange={(e) => { const t = transportsFor(e.target.value); setF({ ...f, protocol: e.target.value, transport: t.includes(f.transport) ? f.transport : t[0] ?? 'ws' }); }}>{protos.map((p) => <option key={p}>{p}</option>)}</Select></Field>
        <Field label={L('انتقال', 'Transport')}><Select value={f.transport} disabled={transportsFor(f.protocol).length < 2} onChange={(e) => setF({ ...f, transport: e.target.value })}>{transportsFor(f.protocol).map((t) => <option key={t} value={t}>{t === 'ws' ? 'WebSocket' : 'HTTPUpgrade'}</option>)}</Select></Field>
        <Field label={L('مسیر', 'Path')}><Input className="ltr" value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} /></Field>
        {f.protocol === 'shadowsocks' && <Field label="Method"><Select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{methods.map((m) => <option key={m}>{m}</option>)}</Select></Field>}
      </div>
      {err && <div className="mt-3 text-xs text-bad">{err}</div>}
    </Modal>
  );
}

/** Connection Profiles (registry): every valid protocol × transport × security combination, its host / Xray-version
 *  status with the reason, and the admin switch. Unsupported profiles are listed with their reason and cannot be enabled. */
function ProfilesCard() {
  const { data, reload } = useApi<any>('/api/admin/profiles');
  const toast = useToast();
  if (!data) return null;
  return (
    <Card title={L('پروفایل‌های اتصال', 'Connection profiles')}>
      <div className="mb-2 text-xs text-muted ltr">Xray-core {data.xrayVersion ?? '—'}</div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <tbody>
            {data.profiles.map((p: any) => (
              <tr key={p.id} className="border-b border-line last:border-0">
                <td className="p-2"><div className="ltr font-medium">{L(p.name.fa, p.name.en)}</div><div className="ltr text-[11px] text-muted">{p.id}</div></td>
                <td className="p-2">{p.availability.active ? <span className="text-ok">{L('فعال‌پذیر', 'Available')}</span> : <span className="text-muted">{p.availability.reason}{p.availability.upgrade ? ` — ${p.availability.upgrade}` : ''}</span>}</td>
                <td className="p-2">{p.status === 'supported' && <Toggle checked={p.adminEnabled} onChange={async (v) => { try { await put(`/api/admin/profiles/${p.id}`, { enabled: v }); reload(); } catch (e) { toast((e as Error).message, 'bad'); } }} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function ConfigHealth({ manage }: { manage: boolean }) {
  const h = useApi<any>('/api/admin/config-health', { interval: 30_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const tone = (s: string) => (s === 'working' ? 'ok' : s === 'not_tested' ? 'default' : s === 'timeout' ? 'warn' : 'bad');
  const label: Record<string, [string, string]> = {
    working: ['سالم', 'Working'],
    timeout: ['Timeout', 'Timeout'],
    unavailable: ['در دسترس نیست', 'Unavailable'],
    invalid_configuration: ['کانفیگ نامعتبر', 'Invalid configuration'],
    authentication_failed: ['خطای احراز هویت', 'Authentication failed'],
    server_error: ['خطای سرور', 'Server error'],
    not_tested: ['آزمایش‌نشده', 'Not tested']
  };
  const test = async (tag?: string) => {
    setBusy(tag ?? 'all');
    try {
      await post('/api/admin/config-health/test', tag ? { tag } : {});
      toast(L('آزمون واقعی انجام شد', 'Real test finished'));
      h.reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(null);
    }
  };
  const items: any[] = h.data?.items ?? [];
  return (
    <Card
      title={L('سلامت تک‌تک کانفیگ‌ها', 'Per-config health')}
      action={manage && <Button size="sm" icon="play" loading={busy === 'all'} onClick={() => test()}>{L('آزمون همه', 'Test all')}</Button>}
    >
      <p className="mb-2 text-xs text-muted">{L('هر ردیف یک کانفیگ واقعی است. وضعیت از آخرین آزمون واقعی (کلاینت Xray + ترافیک واقعی) می‌آید؛ «کانفیگ نامعتبر» یعنی لینک تولیدشده با ورودی هسته نمی‌خواند. کانفیگ‌های https در آزمون لبهٔ HTTPS سنجیده می‌شوند.', 'Every row is a real config. The status comes from the last real test (a real Xray client passing real traffic); “invalid configuration” means the generated link does not match the core inbound. https configs are covered by the HTTPS-edge test.')}</p>
      <div className="mb-2 flex flex-wrap gap-1.5 text-xs">
        {Object.entries(h.data?.summary ?? {}).map(([st, n]) => <Badge key={st} tone={tone(st) as any}>{label[st] ? L(label[st][0], label[st][1]) : st}: {fa(n as number)}</Badge>)}
      </div>
      {!h.data ? <Loading /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted"><tr className="border-b border-line"><th className="p-2 text-start">{L('کانفیگ', 'Config')}</th><th className="p-2 text-start">{L('امنیت', 'Security')}</th><th className="p-2 text-start">{L('وضعیت', 'Status')}</th><th className="p-2 text-start">{L('آخرین آزمون', 'Last test')}</th><th className="p-2" /></tr></thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.tag + r.variant} className="border-b border-line/60 last:border-0">
                  <td className="p-2"><span className="ltr font-medium">{r.protocol === 'shadowsocks' ? 'SS' : r.protocol.toUpperCase()}-{r.variant}</span><div className="ltr text-[11px] text-muted">{r.transport}</div></td>
                  <td className="ltr p-2 text-xs">{r.security}</td>
                  <td className="p-2"><Badge tone={tone(r.status) as any}>{label[r.status] ? L(label[r.status][0], label[r.status][1]) : r.status}</Badge>{r.error && <div className="mt-0.5 max-w-[220px] truncate text-[11px] text-bad" title={r.error}>{r.error}</div>}</td>
                  <td className="p-2 text-xs text-muted">{r.testedAt ? <>{ago(r.testedAt)}{r.ms != null ? ` · ${ms(r.ms)}` : ''}</> : '—'}</td>
                  <td className="p-2 text-end">{manage && <Button size="sm" variant="ghost" icon="play" loading={busy === r.tag} onClick={() => test(r.tag)} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
