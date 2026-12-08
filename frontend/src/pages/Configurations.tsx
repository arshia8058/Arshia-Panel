import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, NumberInput, PageHeader, Select, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { CopyButton, QrButton } from '../lib/common';
import type { Can } from '../App';

export function ConfigurationsPage({ can }: { can: Can }) {
  const list = useApi<any>('/api/admin/configurations');
  const users = useApi<any>('/api/admin/users?page=1&pageSize=200');
  const protos = useApi<any>('/api/admin/protocols');
  const servers = useApi<any>('/api/admin/servers');
  const [edit, setEdit] = useState<any | null>(null);
  const [exp, setExp] = useState<any | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  const uname = (id: number) => users.data?.items.find((u: any) => u.id === id)?.username ?? `#${id}`;
  const ib = (id: number) => protos.data?.inbounds.find((i: any) => i.id === id);
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('مدیریت', 'Manage')} title={L('کانفیگ‌های شخصی', 'Custom configurations')} desc={L('کانفیگ‌های اختصاصی با آدرس، پورت، SNI یا Host دلخواه که کنار کانفیگ‌های خودکار به اشتراک کاربر اضافه می‌شوند. آدرس جایگزین باید از قبل به همین پنل برسد (مثلاً دامنهٔ CDN).', 'Extra configs with your own address, port, SNI or Host, added to the user’s subscription next to the automatic ones. An alternative address must already reach this panel (e.g. a CDN domain).')} actions={can('configs.write') && <Button variant="primary" icon="plus" onClick={() => setEdit({ overrides: {}, enabled: true, serverId: null })}>{L('کانفیگ جدید', 'New config')}</Button>} />
      {!list.data ? <Loading /> : !list.data.items.length ? <EmptyState title={L('هنوز کانفیگ شخصی ساخته نشده', 'No custom configurations yet')} /> : (
        <Card bodyClass="p-0">
          {list.data.items.map((c: any) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 border-b border-line p-3 last:border-0">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{c.name}</div>
                <div className="ltr text-xs text-muted">{uname(c.userId)} · {ib(c.inboundId)?.tag ?? '?'} {c.overrides.address ? `· ${c.overrides.address}:${c.overrides.port ?? ''}` : ''}</div>
              </div>
              <Badge tone={c.enabled ? 'ok' : 'default'}>{c.enabled ? L('فعال', 'on') : L('خاموش', 'off')}</Badge>
              <Button size="sm" variant="ghost" onClick={async () => setExp({ ...(await post('/api/admin/configurations/preview', c)), name: c.name })}>{L('خروجی', 'Export')}</Button>
              {can('configs.write') && <Button size="sm" variant="ghost" icon="edit" onClick={() => setEdit(c)} />}
              {can('configs.write') && <Button size="sm" variant="ghost" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف', 'Delete'), message: c.name, danger: true })) { await del(`/api/admin/configurations/${c.id}`); list.reload(); } }} />}
            </div>
          ))}
        </Card>
      )}
      {edit && <CfgForm c={edit} users={users.data?.items ?? []} inbounds={protos.data?.inbounds ?? []} servers={servers.data?.items ?? []} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); toast(L('ذخیره شد', 'Saved')); }} />}
      {exp && (
        <Modal open wide onClose={() => setExp(null)} title={exp.name}>
          <div className="space-y-3">
            <div className="flex gap-2"><CopyButton text={exp.link} label={L('لینک', 'Link')} /><QrButton text={exp.link} /></div>
            <Field label={L('Outbound برای Xray (افزودن به outbounds پنل دیگر)', 'Xray outbound (add to another panel’s outbounds)')}><Textarea readOnly rows={8} className="ltr font-mono text-xs" value={JSON.stringify(exp.xray, null, 2)} /></Field>
            <Field label="sing-box outbound"><Textarea readOnly rows={8} className="ltr font-mono text-xs" value={JSON.stringify(exp.singbox, null, 2)} /></Field>
          </div>
        </Modal>
      )}
    </div>
  );
}

function CfgForm({ c, users, inbounds, servers, onClose, onSaved }: any) {
  const [f, setF] = useState<any>({ userId: c.userId ?? users[0]?.id, name: c.name ?? '', inboundId: c.inboundId ?? inbounds[0]?.id, serverId: c.serverId ?? null, enabled: c.enabled ?? true, overrides: { ...c.overrides } });
  const [preview, setPreview] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const o = f.overrides;
  const setO = (k: string, v: any) => setF({ ...f, overrides: { ...o, [k]: v === '' || v === null ? undefined : v } });
  const body = { ...f, userId: Number(f.userId), inboundId: Number(f.inboundId), serverId: f.serverId ? Number(f.serverId) : null };
  const run = async (fn: () => Promise<any>) => { setErr(null); try { await fn(); } catch (e) { setErr((e as Error).message); } };
  return (
    <Modal open wide onClose={onClose} title={c.id ? L('ویرایش کانفیگ', 'Edit config') : L('کانفیگ جدید', 'New config')} footer={<><Button variant="primary" onClick={() => run(async () => { c.id ? await put(`/api/admin/configurations/${c.id}`, body) : await post('/api/admin/configurations', body); onSaved(); })}>{L('ذخیره و افزودن به اشتراک', 'Save & add to subscription')}</Button><Button onClick={() => run(async () => setPreview(await post('/api/admin/configurations/preview', body)))}>{L('پیش‌نمایش', 'Preview')}</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={L('نام', 'Name')}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label={L('کاربر', 'User')}><Select value={f.userId} onChange={(e) => setF({ ...f, userId: e.target.value })}>{users.map((u: any) => <option key={u.id} value={u.id}>{u.username}</option>)}</Select></Field>
        <Field label={L('پروتکل و انتقال', 'Protocol & transport')}><Select value={f.inboundId} onChange={(e) => setF({ ...f, inboundId: e.target.value })}>{inbounds.map((i: any) => <option key={i.id} value={i.id}>{i.tag}</option>)}</Select></Field>
        <Field label={L('سرور پایه', 'Base server')}><Select value={f.serverId ?? ''} onChange={(e) => setF({ ...f, serverId: e.target.value || null })}><option value="">{L('مستقیم (پیش‌فرض)', 'Direct (default)')}</option>{servers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        <Field label={L('آدرس جایگزین', 'Alternative address')}><Input className="ltr" value={o.address ?? ''} onChange={(e) => setO('address', e.target.value)} placeholder="cdn.example.com" /></Field>
        <Field label={L('پورت عمومی', 'Public port')}><NumberInput value={o.port ?? null} onChange={(v) => setO('port', v)} min={1} max={65535} /></Field>
        <Field label="SNI"><Input className="ltr" value={o.sni ?? ''} onChange={(e) => setO('sni', e.target.value)} /></Field>
        <Field label="Host"><Input className="ltr" value={o.host ?? ''} onChange={(e) => setO('host', e.target.value)} /></Field>
        <Field label="Fingerprint"><Select value={o.fingerprint ?? ''} onChange={(e) => setO('fingerprint', e.target.value)}><option value="">—</option>{['chrome', 'firefox', 'safari', 'edge', 'ios', 'android', 'random', 'randomized'].map((x) => <option key={x}>{x}</option>)}</Select></Field>
        <div className="flex items-end gap-4 pb-2"><Toggle checked={!!o.tls} onChange={(v) => setO('tls', v)} label="TLS" /><Toggle checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label={L('فعال', 'Enabled')} /></div>
      </div>
      <p className="mt-2 text-xs text-muted">{L('مسیر WS/HTTPUpgrade همان مسیر ورودی فعال سرور است؛ این فرم پورت یا گواهی جدیدی باز نمی‌کند.', 'The WS/HTTPUpgrade path is the active inbound path; this form does not open ports or issue certificates.')}</p>
      {err && <div className="mt-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{err}</div>}
      {preview && <div className="mt-3 space-y-2"><code className="ltr block break-all rounded-lg bg-panel2 p-2 text-xs">{preview.link}</code><div className="flex gap-2"><CopyButton text={preview.link} /><QrButton text={preview.link} /></div></div>}
    </Modal>
  );
}
