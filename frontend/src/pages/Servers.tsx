import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, Field, Flag, Input, Loading, Modal, NumberInput, PageHeader, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, ms } from '../lib/format';
import type { Can } from '../App';

const STATUS_LABEL: Record<string, () => string> = {
  online: () => L('آنلاین', 'online'),
  offline: () => L('آفلاین', 'offline'),
  mismatch: () => L('ناهمخوان', 'mismatch'),
  no_address: () => L('بدون آدرس', 'no address'),
  unknown: () => L('بررسی نشده', 'unknown')
};
/** The built-in servers are created with an English note; show it in the UI language (an edited note is shown as typed). */
const BUILTIN_NOTE: Record<string, () => string> = {
  'Public address of this panel (IP:port or domain)': () => L('آدرس عمومی همین پنل (IP:پورت یا دامنه)', 'Public address of this panel (IP:port or domain)'),
  'HTTPS name in front of the panel port (PUBLIC_DOMAIN / Settings → Network); WS and HTTPUpgrade configs (XHTTP too when enabled)': () =>
    L('نام HTTPS جلوی پورت پنل (PUBLIC_DOMAIN / تنظیمات ← شبکه)؛ کانفیگ‌های WS و HTTPUpgrade (و XHTTP در صورت فعال بودن)', 'HTTPS name in front of the panel port (PUBLIC_DOMAIN / Settings → Network); WS and HTTPUpgrade configs (XHTTP too when enabled)')
};
const TONE: Record<string, 'ok' | 'bad' | 'warn' | 'default'> = { online: 'ok', offline: 'bad', mismatch: 'warn', no_address: 'default', unknown: 'default' };

export function ServersPage({ can }: { can: Can }) {
  const { data: d, reload } = useApi<any>('/api/admin/servers', { interval: 15_000 });
  const [edit, setEdit] = useState<any | null>(null);
  const [check, setCheck] = useState<any | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  if (!d) return <Loading />;
  const manage = can('servers.manage');
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('شبکه', 'Network')} title={L('سرورها', 'Servers')} desc={L('هر سرور یک آدرس عمومی است که کانفیگ‌ها با آن ساخته می‌شوند (همه به همین پنل می‌رسند). سلامت با درخواست واقعی به /healthz از طریق همان آدرس سنجیده می‌شود. اجرای فرمان روی سرور دیگری پشتیبانی نمی‌شود.', 'Each server is a public address configs are generated for (all reach this panel). Health = a real request to /healthz through that address. No remote command execution.')} actions={manage && <Button variant="primary" icon="plus" onClick={() => setEdit({ tls: false, enabled: true, protocols: [], port: 443 })}>{L('آدرس جدید', 'Add server')}</Button>} />
      <Card title={L('آدرس عمومی مستقیم (IP و پورت سرور)', 'Direct public address (server IP and port)')}>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {d.publicUrl && d.publicSource !== 'fallback' ? <code className="ltr text-xs">{d.publicUrl}</code> : <Badge tone="warn">{L('تشخیص داده نشد', 'not detected')}</Badge>}
          {d.publicSource && <Badge>{d.publicSource}</Badge>}
          {d.publicPort ? <span className="text-xs text-muted">{L('پورت', 'port')} {d.publicPort}</span> : null}
        </div>
        <p className="mt-2 text-xs text-muted">{L('پنل، لینک اشتراک، همهٔ کانفیگ‌های Xray و MTProto مستقیم روی IP عمومی و پورت اختصاصی سرور کار می‌کنند (بدون تونل). برای تغییر آدرس، FORCE_HOST یا «تنظیمات ← شبکه» را تنظیم کنید.', 'The panel, subscription links, every Xray config and MTProto run directly on the server\'s public IP and allocated port (no tunnel). To change the address, set FORCE_HOST or Settings → Network.')}</p>
      </Card>
      <div className="grid gap-3 md:grid-cols-2">
        {d.items.map((s: any) => (
          <Card key={s.id} bodyClass="space-y-2">
            <div className="flex items-center gap-2">
              <Flag c={s.country} />
              <span className="font-semibold">{s.name}</span>
              <Badge>{s.kind}</Badge>
              <Badge tone={TONE[s.status] ?? 'default'}>{STATUS_LABEL[s.status]?.() ?? s.status}</Badge>
              {!s.enabled && <Badge>{L('خاموش', 'disabled')}</Badge>}
            </div>
            <Flag c={s.country} withName />
            <div className="ltr text-sm">{s.endpoint ? `${s.endpoint.tls ? 'https' : 'http'}://${s.endpoint.address}:${s.endpoint.port}` : '—'}</div>
            <div className="text-xs text-muted">{s.lastCheckAt ? `${L('بررسی', 'checked')} ${ago(s.lastCheckAt)}${s.latencyMs != null ? ` · ${ms(s.latencyMs)}` : ''}` : L('بررسی نشده', 'not checked')}{s.protocols.length ? ` · ${s.protocols.join(', ')}` : ''}{s.transports?.length ? ` · ${s.transports.join(', ')}` : ''}</div>
            {s.lastError && <div className="text-xs text-bad">{s.lastError}</div>}
            {s.note && <div className="text-xs text-muted">{BUILTIN_NOTE[s.note]?.() ?? s.note}</div>}
            <div className="flex flex-wrap gap-1">
              <Button size="sm" variant="ghost" icon="refresh" onClick={async () => { await post(`/api/admin/servers/${s.id}/check`); reload(); }}>{L('بررسی', 'Check')}</Button>
              <Button size="sm" variant="ghost" icon="globe" disabled={!s.endpoint} onClick={async () => { setCheck({ loading: true, name: s.name }); try { setCheck({ ...(await post('/api/admin/connectivity-check', { serverId: s.id })), name: s.name }); } catch (e) { setCheck(null); toast((e as Error).message, 'bad'); } }}>{L('بررسی اتصال عمومی', 'Public connectivity check')}</Button>
              {manage && <Button size="sm" variant="ghost" icon="edit" onClick={() => setEdit(s)} />}
              {manage && s.kind === 'custom' && <Button size="sm" variant="ghost" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف', 'Delete'), message: s.name, danger: true })) { await del(`/api/admin/servers/${s.id}`); reload(); } }} />}
            </div>
          </Card>
        ))}
      </div>
      {check && (
        <Modal open onClose={() => setCheck(null)} title={`${L('بررسی اتصال', 'Connectivity')} · ${check.name}`}>
          {check.loading ? <Loading /> : (
            <div className="space-y-2">
              {check.steps.map((s: any) => <div key={s.step} className="flex justify-between gap-2 text-sm"><span>{s.ok ? '✅' : '❌'} {s.step}</span><span className="ltr text-xs text-muted">{s.detail}</span></div>)}
              {check.note && <p className="text-xs text-muted">{check.note}</p>}
            </div>
          )}
        </Modal>
      )}
      {edit && <ServerForm s={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
    </div>
  );
}

function ServerForm({ s, onClose, onSaved }: { s: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<any>({ name: s.name ?? '', address: s.address ?? '', port: s.port ?? 443, tls: !!s.tls, sni: s.sni ?? '', hostHeader: s.hostHeader ?? '', enabled: s.enabled ?? true, protocols: s.protocols ?? [], transports: s.transports ?? [], note: s.note ?? '', fingerprint: s.fingerprint ?? 'chrome' });
  const [err, setErr] = useState<string | null>(null);
  const custom = !s.kind || s.kind === 'custom';
  return (
    <Modal open onClose={onClose} title={s.id ? s.name : L('آدرس جدید', 'New server')} footer={<Button variant="primary" onClick={async () => { try { s.id ? await put(`/api/admin/servers/${s.id}`, f) : await post('/api/admin/servers', f); onSaved(); } catch (e) { setErr((e as Error).message); } }}>{L('ذخیره', 'Save')}</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={L('نام', 'Name')}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        {custom && <Field label={L('آدرس (دامنه یا IP)', 'Address (domain or IP)')}><Input className="ltr" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>}
        {custom && <Field label={L('پورت', 'Port')}><NumberInput value={f.port} onChange={(v) => setF({ ...f, port: v ?? 0 })} min={1} max={65535} /></Field>}
        <Field label="SNI"><Input className="ltr" value={f.sni} onChange={(e) => setF({ ...f, sni: e.target.value })} /></Field>
        <Field label="Host header"><Input className="ltr" value={f.hostHeader} onChange={(e) => setF({ ...f, hostHeader: e.target.value })} /></Field>
        <Field label={L('پروتکل‌ها (خالی = همه)', 'Protocols (empty = all)')}><Input className="ltr" value={f.protocols.join(',')} onChange={(e) => setF({ ...f, protocols: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} placeholder="vless,vmess" /></Field>
        <Field label={L('ترنسپورت‌ها (خالی = همه)', 'Transports (empty = all)')}><Input className="ltr" value={f.transports.join(',')} onChange={(e) => setF({ ...f, transports: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} placeholder="raw,ws,grpc,xhttp,httpupgrade" /></Field>
        <div className="flex items-end gap-4 pb-2">{custom && <Toggle checked={f.tls} onChange={(v) => setF({ ...f, tls: v })} label="TLS" />}<Toggle checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label={L('فعال', 'Enabled')} /></div>
        <Field label={L('یادداشت', 'Note')} className="sm:col-span-2"><Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      {err && <div className="mt-3 text-xs text-bad">{err}</div>}
    </Modal>
  );
}
