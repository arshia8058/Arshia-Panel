import { useEffect, useState } from 'react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi, useDebounced } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Flag, Input, Loading, Modal, NumberInput, PageHeader, Pagination, SearchInput, Select, StatusDot, Tabs, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, bytes, dateTime, fa } from '../lib/format';
import { CopyButton, GB, QrButton, UserStatus } from '../lib/common';
import { SubscriptionStatusCard } from '../components/SubscriptionStatusCard';
import type { Can } from '../App';

const PROTOS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto'];
const RESETS: Array<[string, string]> = [['none', L('بدون بازنشانی', 'Never')], ['daily', L('روزانه', 'Daily')], ['weekly', L('هفتگی', 'Weekly')], ['monthly', L('ماهانه', 'Monthly')]];

export function UsersPage({ can }: { can: Can }) {
  const isOwner = can('admins.manage');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [sort, setSort] = useState('newest');
  const [creator, setCreator] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const q = useDebounced(search, 300);
  const ops = useApi<any>(isOwner ? '/api/admin/operators' : null);
  const nodesApi = useApi<any>('/api/admin/nodes');
  const nodeQuery = nodeFilter === 'multi' ? '&nodeMode=multi' : nodeFilter === 'none' ? '&nodeMode=none' : nodeFilter ? `&nodeId=${nodeFilter}` : '';
  const { data, error, reload, loading } = useApi<any>(`/api/admin/users?page=${page}&pageSize=25&search=${encodeURIComponent(q)}&status=${status}&sort=${sort}${creator ? `&createdBy=${creator}` : ''}${nodeQuery}`, { interval: 30_000 });
  const [edit, setEdit] = useState<any | null>(null);
  const [view, setView] = useState<number | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');

  const bulk = async (action: string, extra: Record<string, unknown> = {}) => {
    const ids = [...sel];
    if (!(await confirm({ title: L('عملیات گروهی', 'Bulk action'), message: `${action} → ${fa(ids.length)} ${L('کاربر', 'users')}`, danger: action === 'delete' }))) return;
    try {
      const r = await post<any>('/api/admin/users/bulk', { ids, action, confirm: true, ...extra });
      toast(`${fa(r.affected)} ${L('کاربر به‌روزرسانی شد', 'users updated')}`);
      setSel(new Set());
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L(isOwner ? 'مدیریت' : 'اپراتور', isOwner ? 'Manage' : 'Operator')}
        title={L(isOwner ? 'کاربران' : 'کاربران من', isOwner ? 'Users' : 'My users')}
        desc={isOwner
          ? L('حجم و زمان ۰ یعنی نامحدود. مصرف از شمارنده‌های واقعی Xray و MTProto خوانده می‌شود.', '0 quota / 0 days = unlimited. Usage comes from real Xray and MTProto counters.')
          : L('فقط کاربران خودتان. حجم هر کاربر از اعتبار آزاد شما کم می‌شود.', 'Only your own users. Each user’s quota comes out of your free credit.')}
        actions={write && <Button variant="primary" icon="plus" onClick={() => setEdit({})}>{L('ساخت کاربر', 'New user')}</Button>}
      />
      <div className="flex flex-wrap gap-2">
        {isOwner && (
          <Select value={creator} onChange={(e) => { setCreator(e.target.value); setPage(1); }} className="w-48">
            <option value="">{L('همهٔ سازنده‌ها', 'All creators')}</option>
            <option value="owner">{L('مستقیم Owner', 'Owner (direct)')}</option>
            {(ops.data?.items ?? []).map((o: any) => <option key={o.id} value={o.id}>{o.username}</option>)}
          </Select>
        )}
        {nodesApi.data?.items?.length ? (
          <Select value={nodeFilter} onChange={(e) => { setNodeFilter(e.target.value); setPage(1); }} className="w-48">
            <option value="">{L('همهٔ منابع', 'All sources')}</option>
            {(nodesApi.data.items as any[]).map((n) => <option key={n.id} value={String(n.id)}>{n.name}</option>)}
            <option value="multi">{L('چند-نودی', 'Multi-node')}</option>
            <option value="none">{L('بدون نود', 'No node')}</option>
          </Select>
        ) : null}
        <div className="min-w-[200px] flex-1"><SearchInput value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder={L('جستجوی نام یا یادداشت', 'Search name or note')} /></div>
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} className="w-40">
          {['all', 'active', 'on_hold', 'suspended', 'expired', 'limited'].map((s) => <option key={s} value={s}>{s === 'all' ? L('همه', 'All') : s}</option>)}
        </Select>
        <Select value={sort} onChange={(e) => setSort(e.target.value)} className="w-40">
          <option value="newest">{L('جدیدترین', 'Newest')}</option>
          <option value="usage">{L('بیشترین مصرف', 'Most used')}</option>
          <option value="expiry">{L('نزدیک‌ترین انقضا', 'Expiring soon')}</option>
          <option value="activity">{L('آخرین فعالیت', 'Last activity')}</option>
          <option value="name">{L('نام', 'Name')}</option>
        </Select>
      </div>
      {sel.size > 0 && can('users.bulk') && (
        <Card bodyClass="flex flex-wrap items-center gap-2 py-2">
          <span className="text-sm">{fa(sel.size)} {L('انتخاب‌شده', 'selected')}</span>
          <Button size="sm" onClick={() => bulk('suspend')}>{L('تعلیق', 'Suspend')}</Button>
          <Button size="sm" onClick={() => bulk('reactivate')}>{L('فعال‌سازی', 'Reactivate')}</Button>
          <Button size="sm" onClick={async () => { const d = Number(prompt(L('چند روز تمدید؟', 'Renew by how many days?'), '30')); if (d > 0) bulk('renew', { days: d }); }}>{L('تمدید', 'Renew')}</Button>
          <Button size="sm" onClick={() => bulk('reset-traffic')}>{L('صفر کردن مصرف', 'Reset usage')}</Button>
          <Button size="sm" onClick={() => bulk('regenerate-token')}>{L('لینک جدید', 'New links')}</Button>
          <Button size="sm" variant="danger" onClick={() => bulk('delete')}>{L('حذف', 'Delete')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setSel(new Set())}>{L('لغو', 'Clear')}</Button>
        </Card>
      )}
      <ErrorBanner error={error} onRetry={reload} />
      {!data ? <Loading /> : !data.items.length ? (
        <EmptyState title={L('کاربری پیدا نشد', 'No users found')} desc={loading ? '' : L('اولین کاربر را بسازید.', 'Create your first user.')} />
      ) : (
        <Card bodyClass="p-0">
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="text-xs text-muted">
                <tr className="border-b border-line">
                  <th className="w-8 p-3"><input type="checkbox" checked={data.items.every((u: any) => sel.has(u.id))} onChange={(e) => setSel(e.target.checked ? new Set(data.items.map((u: any) => u.id)) : new Set())} /></th>
                  <th className="p-3 text-start">{L('کاربر', 'User')}</th>
                  <th className="p-3 text-start">{L('وضعیت', 'Status')}</th>
                  <th className="p-3 text-start">{L('مصرف', 'Usage')}</th>
                  <th className="p-3 text-start">{L('انقضا', 'Expiry')}</th>
                  {isOwner && <th className="hidden p-3 text-start lg:table-cell">{L('سازنده / اپراتور', 'Creator')}</th>}
                  <th className="hidden p-3 text-start md:table-cell">{L('آخرین فعالیت', 'Last activity')}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((u: any) => (
                  <tr key={u.id} className="cursor-pointer border-b border-line last:border-0 hover:bg-panel2/60" onClick={() => setView(u.id)}>
                    <td className="p-3" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(u.id)} onChange={(e) => { const s = new Set(sel); e.target.checked ? s.add(u.id) : s.delete(u.id); setSel(s); }} /></td>
                    <td className="p-3">
                      <div className="ltr flex items-center gap-2 font-medium">{u.online && <span className="h-2 w-2 rounded-full bg-accent shadow shadow-accent" title="online" />}{u.username}</div>
                      <div className="ltr text-[11px] text-muted">{u.allowedProtocols.join(' · ')}{u.configCount > 0 ? ` · ${u.configCount} cfg` : ''}</div>
                      {u.nodes?.length ? (
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {u.nodes.length > 1 ? <Badge tone="accent">{L('چند-نودی', 'multi-node')}</Badge> : null}
                          {u.nodes.map((n: any) => (
                            <span key={n.id} className="inline-flex items-center gap-1 rounded-full border border-line px-1.5 py-0.5 text-[10px] text-muted">
                              <StatusDot tone={n.enabled ? (n.status === 'ok' ? 'ok' : n.status === 'error' ? 'bad' : 'muted') : 'muted'} />
                              {n.location ? <Flag c={{ code: n.location }} /> : null}
                              <span className="rtl">{n.name}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </td>
                    <td className="p-3"><UserStatus s={u.effectiveStatus} /></td>
                    <td className="p-3">
                      <div className="ltr text-xs">{bytes(u.used)} / {u.quotaBytes ? bytes(u.quotaBytes) : '∞'}</div>
                      {u.quotaBytes > 0 && <div className="mt-1 h-1.5 w-28 overflow-hidden rounded-full bg-s2"><div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, (u.used / u.quotaBytes) * 100)}%` }} /></div>}
                    </td>
                    <td className="p-3 text-xs">{expiryLabel(u)}</td>
                    {isOwner && <td className="hidden p-3 text-xs lg:table-cell"><span className={u.createdBy ? 'text-accent' : 'text-muted'}>{u.creatorName ?? 'Owner'}</span></td>}
                    <td className="hidden p-3 text-xs text-muted md:table-cell">{ago(u.lastActivityAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Small screens: one card per user, same fields as the table (nothing is hidden). */}
          <div className="divide-y divide-line md:hidden">
            {data.items.map((u: any) => (
              <UserCard
                key={u.id}
                u={u}
                isOwner={isOwner}
                selected={sel.has(u.id)}
                onSelect={(on) => {
                  const s = new Set(sel);
                  on ? s.add(u.id) : s.delete(u.id);
                  setSel(s);
                }}
                onOpen={() => setView(u.id)}
              />
            ))}
          </div>
          <div className="border-t border-line p-3"><Pagination page={page} pageSize={25} total={data.total} onPage={setPage} /></div>
        </Card>
      )}
      {edit && <UserForm user={edit} can={can} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
      {view && <UserDetail id={view} can={can} onClose={() => setView(null)} onEdit={(u) => { setView(null); setEdit(u); }} onChanged={reload} />}
    </div>
  );
}

function expiryLabel(u: any) {
  return u.expireAt
    ? u.expireAt > Date.now()
      ? `${fa(Math.ceil((u.expireAt - Date.now()) / 86400000))} ${L('روز', 'd')}`
      : L('گذشته', 'past')
    : u.startOnFirstUse && !u.activatedAt
      ? `${fa(u.durationDays)} ${L('روز از اولین اتصال', 'd from first use')}`
      : '∞';
}

function UserCard({ u, isOwner, selected, onSelect, onOpen }: { u: any; isOwner: boolean; selected: boolean; onSelect: (on: boolean) => void; onOpen: () => void }) {
  const pct = u.quotaBytes ? Math.min(100, (u.used / u.quotaBytes) * 100) : 0;
  return (
    <div className="cursor-pointer p-3 hover:bg-panel2/60" onClick={onOpen}>
      <div className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={selected} onClick={(e) => e.stopPropagation()} onChange={(e) => onSelect(e.target.checked)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="ltr flex min-w-0 items-center gap-2 font-medium">
              {u.online && <span className="h-2 w-2 shrink-0 rounded-full bg-accent shadow shadow-accent" title="online" />}
              <span className="truncate">{u.username}</span>
            </span>
            <UserStatus s={u.effectiveStatus} />
          </div>
          <div className="ltr mt-0.5 truncate text-[11px] text-muted">{u.allowedProtocols.join(' · ')}{u.configCount > 0 ? ` · ${u.configCount} cfg` : ''}</div>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs">
            <span className="ltr">{bytes(u.used)} / {u.quotaBytes ? bytes(u.quotaBytes) : '∞'}</span>
            <span className="text-muted">{expiryLabel(u)}</span>
          </div>
          {u.quotaBytes > 0 && (
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-panel2">
              <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
            </div>
          )}
          <div className="mt-1.5 flex flex-wrap justify-between gap-2 text-[11px] text-muted">
            {isOwner && (
              <span>
                {L('سازنده', 'Creator')}: <span className={u.createdBy ? 'text-accent' : ''}>{u.creatorName ?? 'Owner'}</span>
              </span>
            )}
            <span>{L('آخرین فعالیت', 'Last activity')}: {ago(u.lastActivityAt)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function Chip({ active, label, count, onClick, disabled }: { active: boolean; label: string; count?: number; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition ${active ? 'border-accent/70 bg-accent/10 text-accent' : 'border-line text-muted hover:bg-panel2'} ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
    >
      <span className={`flex h-3.5 w-3.5 items-center justify-center rounded border text-[9px] ${active ? 'border-accent bg-accent text-black' : 'border-line'}`}>{active ? '✓' : ''}</span>
      <span className="ltr">{label}</span>
      {count !== undefined && <span className="opacity-50">{fa(count)}</span>}
    </button>
  );
}

/** One independent selection section (Protocol / Domain scheme / Security / Transport) with its own "All". */
function SelectSection({ title, hint, options, selected, onChange, allLabel }: { title: string; hint?: string; options: Array<{ value: string; label: string; configs: number; available: boolean }>; selected: string[]; onChange: (v: string[]) => void; allLabel: string }) {
  const available = options.filter((o) => o.available).map((o) => o.value);
  const allOn = available.length > 0 && available.every((v) => selected.includes(v));
  return (
    <div className="rounded-xl border border-line/70 bg-panel2/30 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">{title}</div>
          {hint && <div className="text-[11px] text-muted">{hint}</div>}
        </div>
        <Chip
          active={allOn}
          label={allLabel}
          onClick={() => onChange(allOn ? [] : available)}
          disabled={!available.length}
        />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <Chip
            key={o.value}
            active={selected.includes(o.value)}
            label={o.label}
            count={o.configs}
            disabled={!o.available}
            onClick={() => onChange(selected.includes(o.value) ? selected.filter((x) => x !== o.value) : [...selected, o.value])}
          />
        ))}
      </div>
      {!selected.length && <div className="mt-2 text-[11px] text-warn">{L('حداقل یک گزینه انتخاب کنید', 'Select at least one option')}</div>}
    </div>
  );
}

function UserForm({ user, can, onClose, onSaved }: { user: any; can: Can; onClose: () => void; onSaved: () => void }) {
  const isNew = !user.id;
  const owner = can('admins.manage');
  const cat = useApi<any>('/api/admin/config-catalog');
  // the operator's free credit, from the server; the create route enforces the same number
  const credit = useApi<any>(owner ? null : '/api/admin/my/summary', { interval: 0 });
  const free = credit.data?.credit?.free ?? -1;
  const [f, setF] = useState(() => ({
    username: user.username ?? '',
    quotaGb: user.quotaBytes ? +(user.quotaBytes / GB).toFixed(2) : 0,
    days: user.durationDays ?? 30,
    expireAt: user.expireAt ? new Date(user.expireAt).toISOString().slice(0, 10) : '',
    startOnFirstUse: user.startOnFirstUse ?? false,
    allowedProtocols: user.allowedProtocols ?? [],
    allowedSchemes: user.allowedSchemes ?? [],
    allowedSecurities: user.allowedSecurities ?? [],
    allowedTransports: user.allowedTransports ?? [],
    deviceLimit: user.deviceLimit ?? 0,
    connLimitEnabled: user.connLimitEnabled ?? false,
    downloadMbps: user.downloadMbps ?? 0,
    uploadMbps: user.uploadMbps ?? 0,
    note: user.note ?? '',
    resetPeriod: user.resetPeriod ?? 'none',
    // where the configs come from; `nodes` = only the assigned nodes (the local selection is stored but unused)
    configSource: (user.configSource as 'local' | 'nodes' | 'both') ?? 'both',
    quotaMsgTitle: user.quotaMsgTitle ?? '',
    quotaMsgBody: user.quotaMsgBody ?? '',
    // the Telegram proxy switch mirrors the 'mtproto' membership, so the chips and this toggle never disagree
    telegramProxy: Array.isArray(user.allowedProtocols) ? user.allowedProtocols.includes('mtproto') : false,
    telegramProxySecret: ''
  }));
  const setProtocols = (v: string[]) => setF((x) => ({ ...x, allowedProtocols: v, telegramProxy: v.includes('mtproto') }));
  const [busy, setBusy] = useState(false);
  // Multi-node selection (create only): every enabled node can be ticked, with an optional location on it.
  const nodesList = useApi<any>(can('servers.manage') ? '/api/admin/nodes' : null);
  const [nodeSel, setNodeSel] = useState<Record<number, number | null>>({});
  const [err, setErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [pvBusy, setPvBusy] = useState(false);
  const toast = useToast();
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  // an empty stored list means "all" (users created before this feature): show it as every available option
  useEffect(() => {
    if (!cat.data) return;
    const all = (key: string) => (cat.data[key] as any[]).filter((o) => o.available).map((o) => o.value);
    setF((x) => ({
      ...x,
      allowedProtocols: x.allowedProtocols.length ? x.allowedProtocols : all('protocols'),
      allowedSchemes: x.allowedSchemes.length ? x.allowedSchemes : all('schemes'),
      allowedSecurities: x.allowedSecurities.length ? x.allowedSecurities : all('securities'),
      allowedTransports: x.allowedTransports.length ? x.allowedTransports : all('transports')
    }));
  }, [cat.data]);

  // the scheme section is a real choice only when the panel has both a direct address and an HTTPS name;
  // otherwise it is decided by the backend and the admin is not asked (and cannot pick an unusable one)
  const schemeMode = cat.data?.schemeMode ?? 'both';
  useEffect(() => {
    if (!cat.data) return;
    const forced = schemeMode === 'direct-only' ? ['http'] : schemeMode === 'https-only' ? ['https'] : null;
    if (!forced) return;
    setF((x) => (x.allowedSchemes.length === 1 && x.allowedSchemes[0] === forced[0] ? x : { ...x, allowedSchemes: forced }));
  }, [schemeMode, cat.data]);

  const selectionKey = JSON.stringify([f.allowedProtocols, f.allowedSchemes, f.allowedSecurities, f.allowedTransports]);
  const nodeOnly = f.configSource === 'nodes';
  const selectedNodeIds = Object.keys(nodeSel).map(Number);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      setPvBusy(true);
      try {
        const r = await post('/api/admin/config-preview', {
          username: f.username || 'preview',
          ...(isNew ? {} : { userId: user.id }),
          protocols: f.allowedProtocols,
          schemes: f.allowedSchemes,
          securities: f.allowedSecurities,
          transports: f.allowedTransports,
          // the preview must know the source: a node-only form's local count is not what the user receives
          configSource: f.configSource,
          nodes: selectedNodeIds
        });
        if (alive) setPreview(r);
      } catch (e) {
        if (alive) setPreview({ count: 0, error: (e as Error).message, items: [], incompatible: [], warnings: [], byProtocol: {}, byScheme: {}, bySecurity: {}, byTransport: {}, combos: [], duplicates: 0 });
      } finally {
        if (alive) setPvBusy(false);
      }
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey, f.username, f.configSource, selectedNodeIds.join(',')]);

  const sectionsEmpty = [f.allowedProtocols, f.allowedSchemes, f.allowedSecurities, f.allowedTransports].some((a) => !a.length);
  const quotaBad = preview?.quota && preview.quota.limit >= 0 && !preview.quota.fits;
  // an operator can never allocate more than the free credit (increase over the current value)
  const needBytes = Math.max(0, Math.round(f.quotaGb * GB) - (isNew || user.quotaReleased ? 0 : (user.quotaBytes ?? 0)));
  // an expired user's reservation was already released, so an edit does not charge the credit again
  const creditBad = !owner && !user.quotaReleased && !!credit.data && free >= 0 && needBytes > free;
  const hasSudokuSel = f.allowedProtocols.includes('sudoku');
  // Node-only: the local selection is irrelevant, but at least one node is mandatory (the server refuses otherwise).
  const noNodeChosen = nodeOnly && isNew && selectedNodeIds.length === 0;
  const blocked = (nodeOnly
    ? noNodeChosen
    : sectionsEmpty || !preview || pvBusy || (preview.count === 0 && !hasSudokuSel)) || preview?.duplicates > 0 || quotaBad || creditBad;

  const save = async () => {
    if (blocked) return;
    setBusy(true);
    setErr(null);
    try {
      const body: any = {
        username: f.username,
        quotaGb: f.quotaGb || 0,
        allowedProtocols: f.allowedProtocols,
        allowedSchemes: f.allowedSchemes,
        allowedSecurities: f.allowedSecurities,
        allowedTransports: f.allowedTransports,
        deviceLimit: f.deviceLimit || 0,
        connLimitEnabled: f.connLimitEnabled,
        downloadMbps: f.downloadMbps || 0,
        uploadMbps: f.uploadMbps || 0,
        note: f.note,
        resetPeriod: f.resetPeriod,
        // where the configs come from: local panel, the assigned nodes, or both
        configSource: f.configSource,
        quotaMsgTitle: f.quotaMsgTitle,
        quotaMsgBody: f.quotaMsgBody,
        // one message for both reasons: the old per-reason expiry text is cleared
        expiryMsgTitle: '',
        expiryMsgBody: '',
        startOnFirstUse: f.startOnFirstUse,
        days: f.days || 0,
        // optional Telegram proxy block: the toggle decides 'mtproto' membership, the secret (when typed)
        // replaces the generated one; an empty secret keeps/creates the random 16-byte one
        telegramProxy: f.telegramProxy,
        ...(f.telegramProxy && f.telegramProxySecret.trim() ? { telegramProxySecret: f.telegramProxySecret.trim() } : {})
      };
      if (!isNew) body.expireAt = f.expireAt ? new Date(f.expireAt + 'T23:59:59').getTime() : null;
      if (isNew && Object.keys(nodeSel).length) {
        body.nodes = Object.entries(nodeSel).map(([id, loc]) => ({ nodeId: Number(id), locationId: loc ?? undefined }));
      }
      const saved = isNew ? await post<any>('/api/admin/users', body) : await put<any>(`/api/admin/users/${user.id}`, body);
      const cc = Number(saved?.configCount ?? preview.count ?? 0);
      toast(L(`ذخیره شد — ${fa(cc)} کانفیگ`, `Saved — ${cc} configs`));
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const reasons = new Map<string, number>();
  for (const x of preview?.incompatible ?? []) reasons.set(x.reason, (reasons.get(x.reason) ?? 0) + 1);

  return (
    <Modal open wide onClose={onClose} title={isNew ? L('ساخت کاربر', 'New user') : `${L('ویرایش', 'Edit')} ${user.username}`} footer={<><Button variant="primary" loading={busy} disabled={blocked} onClick={save}>{isNew ? L('ساخت کاربر', 'Create user') : L('ذخیره تغییرات', 'Save changes')}</Button><Button variant="ghost" onClick={onClose}>{L('انصراف', 'Cancel')}</Button></>}>
      <div className="space-y-4">
        {(nodesList.data?.items ?? []).length ? (
          <Card
            title={L('منبع کانفیگ و نودها', 'Config source & nodes')}
            action={
              isNew ? (
                <div className="flex items-center gap-2">
                  <Button
                    variant="ghost"
                    onClick={() => setNodeSel(Object.fromEntries((nodesList.data.items as any[]).filter((n: any) => n.enabled).map((n: any) => [n.id, n.locations?.length === 1 ? n.locations[0].id : null])))}
                  >
                    {L('همهٔ نودهای فعال', 'All active nodes')}
                  </Button>
                  <Button variant="ghost" onClick={() => setNodeSel({})} disabled={!Object.keys(nodeSel).length}>
                    {L('پاک‌کردن', 'Clear')}
                  </Button>
                </div>
              ) : undefined
            }
          >
            {/* The source decides which side may serve this user. `nodes` is the node-only mode: this panel's
                own servers generate nothing for the user, so a node alone is enough. */}
            <div className="mb-3 grid gap-2 sm:grid-cols-3">
              {([
                ['both', L('هر دو (سرور اصلی + نودها)', 'Both (this panel + nodes)')],
                ['local', L('فقط سرور اصلی', 'This panel only')],
                ['nodes', L('فقط نودها', 'Nodes only')]
              ] as const).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => set('configSource', v)}
                  className={`rounded-lg border px-3 py-2 text-sm ${f.configSource === v ? 'border-accent bg-accent/10 text-accent' : 'border-line text-muted hover:text-fg'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {nodeOnly ? (
              <p className="mb-2 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-accent">
                {L('در این حالت کانفیگ‌های کاربر فقط از نودهای انتخاب‌شده ساخته می‌شوند؛ سرور اصلی هیچ کانفیگی برای او تولید نمی‌کند.', 'The user’s configs come only from the selected nodes; this panel generates none for them.')}
              </p>
            ) : null}
            {isNew ? (
              <div className="space-y-2">
                {(nodesList.data.items as any[]).filter((n: any) => n.enabled).map((n: any) => {
                  const on = n.id in nodeSel;
                  return (
                    <div key={n.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
                      <label className="flex flex-1 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() =>
                            setNodeSel((s) => {
                              const c = { ...s };
                              if (on) delete c[n.id];
                              else c[n.id] = n.locations?.length === 1 ? n.locations[0].id : null;
                              return c;
                            })
                          }
                        />
                        <span className="truncate">{n.name}</span>
                        {n.country?.code ? <Flag c={{ code: n.country.code, name: n.country.name || undefined }} withName /> : <span className="text-xs text-muted">{L('کشور نامشخص', 'country unknown')}</span>}
                      </label>
                      {on && n.locations.length ? (
                        <Select
                          value={String(nodeSel[n.id] ?? '')}
                          onChange={(e) => setNodeSel((s) => ({ ...s, [n.id]: e.target.value ? Number(e.target.value) : null }))}
                          className="w-40"
                        >
                          <option value="">{L('لوکیشن (اختیاری)', 'location (optional)')}</option>
                          {n.locations.map((l: any) => <option key={l.id} value={l.id}>{l.code}</option>)}
                        </Select>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted">{L('نودهای این کاربر را در برگهٔ «نودها»ی همین کاربر مدیریت کنید.', 'Manage this user’s nodes in the “Nodes” tab of the user page.')}</p>
            )}
            <p className="mt-2 text-xs text-muted">
              {L('کاربر روی هر نود انتخاب‌شده ساخته می‌شود؛ خطای یک نود بقیه را متوقف نمی‌کند.', 'The user is created on every selected node; one failing node does not stop the rest.')}
            </p>
          </Card>
        ) : null}
        {/* 1. user information */}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={L('نام کاربر', 'Username')}><Input className="ltr" value={f.username} onChange={(e) => set('username', e.target.value)} /></Field>
          <Field
            label={L('حجم (GiB، ۰ = نامحدود)', 'Quota (GiB, 0 = unlimited)')}
            hint={!owner && free >= 0 ? L(`اعتبار آزاد شما: ${bytes(free)}`, `Your free credit: ${bytes(free)}`) : undefined}
          >
            <NumberInput value={f.quotaGb} onChange={(v) => set('quotaGb', v ?? 0)} min={0} step={0.5} />
          </Field>
          {creditBad && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad sm:col-span-2">{L(`حجم درخواستی از اعتبار آزاد شما (${bytes(free)}) بیشتر است.`, `The requested quota is above your free credit (${bytes(free)}).`)}</div>}
          {isNew || f.startOnFirstUse ? (
            <Field label={L('مدت (روز، ۰ = نامحدود)', 'Duration (days, 0 = unlimited)')}><NumberInput value={f.days} onChange={(v) => set('days', v ?? 0)} min={0} /></Field>
          ) : (
            <Field label={L('تاریخ انقضا (خالی = نامحدود)', 'Expiry date (empty = never)')}><Input type="date" className="ltr" value={f.expireAt} onChange={(e) => set('expireAt', e.target.value)} /></Field>
          )}
          <Field label={L('بازنشانی دوره‌ای حجم', 'Periodic quota reset')}>
            <Select value={f.resetPeriod} onChange={(e) => set('resetPeriod', e.target.value)}>{RESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
          </Field>
          <div className="flex items-end pb-2"><Toggle checked={f.startOnFirstUse} onChange={(v) => set('startOnFirstUse', v)} label={L('شروع اعتبار از اولین اتصال', 'Start validity on first connection')} /></div>
          <div className="rounded-xl border border-line bg-panel2/40 p-3 sm:col-span-2">
            <div className="mb-2 text-sm font-medium">{L('تنظیمات اتصال (Connection Settings)', 'Connection Settings')}</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex items-end pb-1"><Toggle checked={f.connLimitEnabled} onChange={(v) => set('connLimitEnabled', v)} label={L('فعال‌کردن محدودیت اتصال', 'Enable connection limit')} /></div>
              <Field label={L('حداکثر اتصال هم‌زمان', 'Maximum simultaneous connections')} hint={L('۰ = نامحدود. تعداد نشست‌های واقعی شمرده می‌شود، نه تعداد IP.', '0 = unlimited. Counts real sessions, not the number of IPs.')}>
                <NumberInput value={f.deviceLimit} onChange={(v) => set('deviceLimit', v ?? 0)} min={0} max={1000} />
              </Field>
              <Field
                label={L('محدودیت سرعت دانلود (Mbps)', 'Download speed limit (Mbps)')}
                hint={L('۰ = نامحدود. مجموع همهٔ دستگاه‌های این کاربر از همین سقف استفاده می‌کند.', '0 = unlimited. Every device of this user shares this one cap.')}
              >
                <NumberInput value={f.downloadMbps} onChange={(v) => set('downloadMbps', v ?? 0)} min={0} max={100000} />
              </Field>
              <Field
                label={L('محدودیت سرعت آپلود (Mbps)', 'Upload speed limit (Mbps)')}
                hint={L('۰ = نامحدود. مستقل از سقف دانلود.', '0 = unlimited. Independent of the download cap.')}
              >
                <NumberInput value={f.uploadMbps} onChange={(v) => set('uploadMbps', v ?? 0)} min={0} max={100000} />
              </Field>
              <div className="rounded-lg border border-line-soft bg-panel p-2 text-xs text-muted sm:col-span-2">
                {L(
                  'این سقف‌ها را هستهٔ Sudoku برای هر حساب اعمال می‌کند و همهٔ دستگاه‌های کاربر در آن شریک‌اند. هستهٔ Xray هیچ محدودیت سرعت هر کاربری ندارد، پس برای کانفیگ‌های Xray ذخیره می‌شوند ولی اعمال نمی‌شوند.',
                  'The Sudoku core enforces these caps per account, so every device of the user shares them. Xray-core has no per-user rate limit, so for Xray configs the value is stored but not enforced.'
                )}
              </div>
              {!isNew && (
                <div className="text-xs text-muted sm:col-span-2">
                  {L('اتصال‌های فعال فعلی', 'Current active connections')}: <span className="num font-semibold text-fg">{fa(user.activeConnections ?? 0)}</span>
                  {' · '}{L('وضعیت', 'Status')}: <span className={user.connectionStatus === 'over' ? 'text-bad' : user.connectionStatus === 'at_limit' ? 'text-warn' : 'text-ok'}>{user.connectionStatus === 'over' ? L('بیش از سقف', 'over limit') : user.connectionStatus === 'at_limit' ? L('پر', 'full') : user.connLimitEnabled ? L('ظرفیت آزاد', 'capacity free') : L('خاموش', 'off')}</span>
                  {' · '}{L('تغییر IP موبایل به‌تنهایی اتصال جدید حساب نمی‌شود؛ فقط یک اتصال واقعی جدید.', 'A mobile IP change alone does not count as a new connection — only a real new session does.')}
                </div>
              )}
            </div>
          </div>
          <Field label={L('یادداشت اختصاصی این کاربر', 'Private note for this user')} className="sm:col-span-2"><Textarea rows={2} value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
          <details className="rounded-xl border border-line bg-panel2/30 p-3 sm:col-span-2">
            <summary className="cursor-pointer text-sm font-medium">{L('پیام پایان اشتراک', 'End-of-subscription message')}</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label={L('عنوان (اختیاری)', 'Title (optional)')} hint={L('خالی = عنوان پیش‌فرض پنل', 'Empty = the panel default')}><Input value={f.quotaMsgTitle} onChange={(e) => set('quotaMsgTitle', e.target.value)} /></Field>
              <Field label={L('متن پیام', 'Message body')} hint={L('خالی = متن پیش‌فرض پنل', 'Empty = the panel default')}><Textarea rows={2} value={f.quotaMsgBody} onChange={(e) => set('quotaMsgBody', e.target.value)} /></Field>
            </div>
            <div className="mt-2 text-[11px] text-muted">{L('این پیام هم برای اتمام حجم و هم برای اتمام تاریخ نمایش داده می‌شود.', 'This message shows for both a used-up quota and a reached expiry date.')}</div>
          </details>
          <details className="rounded-xl border border-line bg-panel2/30 p-3 sm:col-span-2" open={f.telegramProxy}>
            <summary className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium">
              <span>{L('پروکسی تلگرام (اختیاری)', 'Telegram Proxy (optional)')}</span>
              <Badge tone={f.telegramProxy ? 'accent' : undefined}>{f.telegramProxy ? L('فعال', 'On') : L('خاموش', 'Off')}</Badge>
            </summary>
            <div className="mt-3 space-y-3">
              <Toggle
                checked={f.telegramProxy}
                onChange={(v) => setProtocols(v ? Array.from(new Set([...f.allowedProtocols, 'mtproto'])) : f.allowedProtocols.filter((p: string) => p !== 'mtproto'))}
                label={L('فعال کردن پروکسی تلگرام برای این کاربر', 'Enable Telegram Proxy for this user')}
              />
              {f.telegramProxy && (
                <Field
                  label={L('Secret سفارشی (اختیاری)', 'Custom secret (optional)')}
                  hint={L('۳۲ کاراکتر hex (۱۶ بایت)؛ پیشوند dd اختیاری است. خالی = ساخت خودکار و اختصاص به همین کاربر.', '32 hex chars (16 bytes); the dd prefix is optional. Empty = generate one and assign it to this user.')}
                >
                  <Input className="ltr" dir="ltr" value={f.telegramProxySecret} onChange={(e) => set('telegramProxySecret', e.target.value)} placeholder="dd… / 32 hex" />
                </Field>
              )}
              <div className="text-[11px] text-muted">
                {L('پروکسی روی همان پورت پنل سرو می‌شود؛ لینک tg:// در برگهٔ کانفیگ‌ها و همین کاربر دیده می‌شود.', 'The proxy is served on the panel port; its tg:// link appears on the configs tab and the user page.')}
              </div>
            </div>
          </details>
        </div>

        {/* 2–5. independent selection sections */}
        {nodeOnly && <p className="rounded-lg border border-line bg-panel2/40 px-3 py-2 text-xs text-muted">{L('انتخاب‌های زیر فقط برای حالت «سرور اصلی» یا «هر دو» استفاده می‌شوند؛ در حالت «فقط نودها» کانفیگی از این پنل ساخته نمی‌شود.', 'The selections below only apply to “this panel” or “both”; in “nodes only” mode this panel generates no config.')}</p>}
        {!cat.data ? <Loading /> : (
          <div className="grid gap-3 lg:grid-cols-2">
            <SelectSection title={L('۱. پروتکل', '1. Protocol')} hint={L('هر ترکیبی از پروتکل‌ها؛ All همهٔ پروتکل‌های واقعاً قابل سرو را انتخاب می‌کند.', 'Any combination; All selects every protocol the server really serves.')} options={cat.data.protocols} selected={f.allowedProtocols} onChange={setProtocols} allLabel={L('همه', 'All')} />
            {schemeMode === 'both' && (
              <SelectSection title={L('۲. Scheme دامنه', '2. Domain scheme')} hint={L('http = آدرس مستقیم IP:port · https = نام HTTPS. این گزینه با TLS/REALITY یکی نیست.', 'http = direct IP:port · https = the HTTPS name. Not the same as TLS/REALITY.')} options={cat.data.schemes} selected={f.allowedSchemes} onChange={(v) => set('allowedSchemes', v)} allLabel={L('همه', 'All')} />
            )}
            <SelectSection title={schemeMode === 'both' ? L('۳. امنیت', '3. Security') : L('۲. امنیت', '2. Security')} hint={L('None / TLS / REALITY — روش امنیتی اتصال، جدا از الگوریتم رمزنگاری پروتکل.', 'None / TLS / REALITY — the connection security, separate from the protocol cipher.')} options={cat.data.securities} selected={f.allowedSecurities} onChange={(v) => set('allowedSecurities', v)} allLabel={L('همه', 'All')} />
            <SelectSection title={schemeMode === 'both' ? L('۴. Transport', '4. Transport') : L('۳. Transport', '3. Transport')} hint={L('TCP(raw) / WebSocket / gRPC / XHTTP / HTTPUpgrade', 'TCP(raw) / WebSocket / gRPC / XHTTP / HTTPUpgrade')} options={cat.data.transports} selected={f.allowedTransports} onChange={(v) => set('allowedTransports', v)} allLabel={L('همه', 'All')} />
          </div>
        )}

        {/* 6. configuration preview */}
        <div className="rounded-xl border border-line bg-panel2/40 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">{schemeMode === 'both' ? L('۶. پیش‌نمایش کانفیگ‌ها', '6. Configuration preview') : L('۵. پیش‌نمایش کانفیگ‌ها', '5. Configuration preview')}{schemeMode !== 'both' && <span className="ms-2 rounded bg-panel2 px-1.5 py-0.5 text-[10px] font-normal text-muted ltr">{schemeMode === 'direct-only' ? 'Direct (HTTP) · auto' : 'HTTPS · auto'}</span>}</div>
            <div className={`rounded-lg px-3 py-1 text-sm font-bold ${nodeOnly || preview?.count ? 'bg-accent/15 text-accent' : 'bg-bad/10 text-bad'}`}>
              {nodeOnly
                ? L(`${fa(selectedNodeIds.length)} نود انتخاب‌شده`, `${selectedNodeIds.length} node(s) selected`)
                : pvBusy && !preview ? '…' : `${fa(preview?.count ?? 0)} ${L('کانفیگ', 'configs')}`}
            </div>
          </div>
          {nodeOnly ? (
            <p className="mt-2 text-xs text-muted">
              {L('تعداد و آدرس کانفیگ‌ها را خودِ نودها تعیین می‌کنند؛ بعد از ساخت کاربر، لیست واقعی در برگهٔ کانفیگ‌های همان کاربر دیده می‌شود.', 'The nodes decide the count and addresses; the real list appears on the user’s configs after creation.')}
            </p>
          ) : !preview ? <div className="mt-2 text-xs text-muted">{L('در حال محاسبه…', 'Calculating…')}</div> : (
            <div className="mt-2 space-y-2 text-xs">
              {preview.error && <div className="text-bad">{preview.error}</div>}
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(preview.byProtocol ?? {}).map(([k, n]) => <Badge key={k} tone="accent" className="ltr">{k} {fa(n as number)}</Badge>)}
                {Object.entries(preview.byScheme ?? {}).map(([k, n]) => <Badge key={k} tone="blue" className="ltr">{k} {fa(n as number)}</Badge>)}
                {Object.entries(preview.bySecurity ?? {}).map(([k, n]) => <Badge key={k} className="ltr">{k} {fa(n as number)}</Badge>)}
                {Object.entries(preview.byTransport ?? {}).map(([k, n]) => <Badge key={k} tone="warn" className="ltr">{k} {fa(n as number)}</Badge>)}
              </div>
              {!!preview.combos?.length && (
                <div className="max-h-28 overflow-auto rounded-lg bg-panel/60 p-2">
                  {preview.combos.map((c: any, i: number) => (
                    <div key={i} className="ltr flex justify-between border-b border-line/40 py-0.5 last:border-0">
                      <span>{c.protocol} · {c.scheme} · {c.security} · {c.transport}</span>
                      <span className="text-muted">{fa(c.configs)}</span>
                    </div>
                  ))}
                </div>
              )}
              {preview.duplicates > 0 && <div className="text-bad">{L(`${fa(preview.duplicates)} کانفیگ تکراری شناسایی شد`, `${preview.duplicates} duplicate links detected`)}</div>}
              {[...reasons].map(([r, n]) => (
                <div key={r} className="rounded-lg border border-warn/30 bg-warn/5 px-2 py-1 text-warn">{n > 1 ? `${fa(n)}× ` : ''}{r}</div>
              ))}
              {(preview.warnings ?? []).map((w: string) => <div key={w} className="text-muted">• {w}</div>)}
              {preview.quota && preview.quota.limit >= 0 && (
                <div className={preview.quota.fits ? 'text-muted' : 'text-bad'}>
                  {L('سهمیهٔ کانفیگ شما', 'Your config quota')}: {fa(preview.quota.used)} / {fa(preview.quota.limit)} · {L('باقی‌مانده', 'remaining')} {fa(preview.quota.remaining)}
                </div>
              )}
              {preview.count > 0 && !preview.duplicates && (
                <div className="max-h-40 overflow-auto rounded-lg bg-panel/60 p-2">
                  {preview.items.slice(0, 60).map((it: any, i: number) => (
                    <div key={i} className="flex justify-between gap-2 border-b border-line/40 py-0.5 last:border-0">
                      <span className="ltr min-w-0 flex-1 truncate">{it.remark}</span>
                      <span className="ltr text-muted">{it.variant ?? it.transport}</span>
                    </div>
                  ))}
                  {preview.count > 60 && <div className="pt-1 text-muted">… {fa(preview.count - 60)} {L('کانفیگ دیگر', 'more')}</div>}
                </div>
              )}
            </div>
          )}
        </div>
        {err && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{err}</div>}
      </div>
    </Modal>
  );
}

function UserDetail({ id, can, onClose, onEdit, onChanged }: { id: number; can: Can; onClose: () => void; onEdit: (u: any) => void; onChanged: () => void }) {
  const { data: u, reload } = useApi<any>(`/api/admin/users/${id}`);
  const cfgs = useApi<any>(`/api/admin/users/${id}/configs`);
  const traffic = useApi<any>(`/api/admin/users/${id}/traffic?days=30`);
  const act = useApi<any>(`/api/admin/users/${id}/activity`);
  const [tab, setTab] = useState<'overview' | 'nodes' | 'configs' | 'traffic' | 'activity'>('overview');
  const confirm = useConfirm();
  const toast = useToast();
  const write = can('users.write');
  const action = async (name: string, body: any = {}, danger = false, msg?: string) => {
    if (msg && !(await confirm({ title: name, message: msg, danger }))) return;
    try {
      await post(`/api/admin/users/${id}/${name}`, body);
      toast(L('انجام شد', 'Done'));
      reload();
      cfgs.reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  if (!u) return <Modal open onClose={onClose} title="…"><Loading /></Modal>;
  return (
    <Modal open wide onClose={onClose} title={u.username}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <UserStatus s={u.effectiveStatus} />
        {u.online && <Badge tone="accent">online</Badge>}
        {u.mtprotoConnections && <Badge tone="blue">MTProto: {fa(u.mtprotoConnections.conns)} conns / {fa(u.mtprotoConnections.ips)} IP</Badge>}
      </div>
      <Tabs value={tab} onChange={setTab} items={[{ value: 'overview', label: L('خلاصه', 'Overview') }, { value: 'nodes', label: L('نودها', 'Nodes') }, { value: 'configs', label: L('کانفیگ‌ها', 'Configs') }, { value: 'traffic', label: L('ترافیک', 'Traffic') }, { value: 'activity', label: L('فعالیت', 'Activity') }]} />
      <div className="mt-4">
        {tab === 'overview' && (
          <div className="space-y-4">
            <SubscriptionStatusCard data={{ username: u.username, effectiveStatus: u.effectiveStatus, used: u.used, usedUp: u.usedUp, usedDown: u.usedDown, quotaBytes: u.quotaBytes, expireAt: u.expireAt, remainingBytes: u.quotaBytes > 0 ? Math.max(0, u.quotaBytes - u.used) : null, remainingDays: u.expireAt ? Math.max(0, Math.ceil((u.expireAt - Date.now()) / 86400000)) : (u.startOnFirstUse && !u.activatedAt ? u.durationDays : null), unlimitedVolume: u.quotaBytes <= 0, unlimitedTime: !u.expireAt, expired: u.effectiveStatus === 'expired' || u.effectiveStatus === 'limited', configs: (cfgs.data?.items ?? []).map((c: any) => ({ protocol: c.protocol, transport: c.transport, security: c.security, variant: c.variant })) }} onAction={async (a) => {
              if (a === 'copy') { const url = u.subscription?.urls?.[0]?.url; if (url) { await (await import('../lib/format')).copyText(url); } }
              else if (a === 'renew') { const d = Number(prompt(L('چند روز تمدید؟', 'Renew by how many days?'), '30')); if (d > 0) action('renew', { days: d }); }
              else if (a === 'reset-traffic') action('reset-traffic', {}, false, L('مصرف این کاربر صفر شود؟', 'Reset this user’s usage?'));
              else if (a === 'regenerate-token') action('regenerate-token', {}, true, L('لینک فعلی اشتراک باطل می‌شود.', 'The current subscription link will stop working.'));
            }} />
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <Info k={L('مصرف', 'Used')} v={`${bytes(u.used)} / ${u.quotaBytes ? bytes(u.quotaBytes) : '∞'}`} />
              <Info k={L('ارسال / دریافت', 'Up / Down')} v={`${bytes(u.usedUp)} / ${bytes(u.usedDown)}`} />
              <Info k={L('انقضا', 'Expires')} v={u.expireAt ? dateTime(u.expireAt) : u.startOnFirstUse && !u.activatedAt ? L('از اولین اتصال', 'on first use') : '∞'} />
              <Info k={L('کل مصرف', 'Lifetime')} v={bytes(u.lifetimeUsed)} />
              <Info k={L('ساخته شده', 'Created')} v={dateTime(u.createdAt)} />
              <Info k={L('آخرین فعالیت', 'Last activity')} v={ago(u.lastActivityAt)} />
              <Info k={L('بازنشانی حجم', 'Quota reset')} v={u.resetPeriod} />
              <Info k={L('سازنده', 'Creator')} v={u.creatorName ?? 'Owner'} />
              <Info k={L('حداکثر اتصال هم‌زمان', 'Max simultaneous connections')} v={u.connections?.enabled ? u.connections.limit : '∞'} />
              <Info k={L('اتصال‌های فعال', 'Active connections')} v={u.connections?.active ?? 0} />
              <Info k={L('وضعیت محدودیت', 'Limit status')} v={u.connections?.status === 'over' ? L('بیش از سقف', 'over') : u.connections?.status === 'at_limit' ? L('پر', 'full') : u.connections?.enabled ? L('آزاد', 'free') : L('خاموش', 'off')} />
              <Info k={L('IPهای فعال', 'Active IPs')} v={<span className="ltr">{(u.connections?.ips ?? []).join(', ') || '—'}</span>} />
            </div>
            {u.note && <div className="rounded-lg bg-panel2 p-3 text-sm">{u.note}</div>}
            {write && (u.connections?.active ?? 0) > 0 && (
              <Button size="sm" variant="danger" onClick={() => action('disconnect', {}, true, L('همهٔ اتصال‌های همین کاربر بسته می‌شوند.', 'All sessions of this user will close.'))}>{L('قطع همهٔ اتصال‌ها', 'Disconnect all sessions')}</Button>
            )}
            {!!u.connectionHistory?.items?.length && (
              <Card title={L('تاریخچهٔ اتصال (۱۰ مورد آخر)', 'Connection history (last 10)')}>
                {u.connectionHistory.items.map((c: any) => (
                  <div key={c.id} className="ltr flex flex-wrap items-center justify-between gap-2 border-b border-line/50 py-1.5 text-xs last:border-0">
                    <span className="font-mono">{c.source_ip ?? '—'}</span>
                    <span className="text-muted">{c.protocol} · {c.isp ?? 'Unknown'}{c.asn ? ` · ${c.asn}` : ''}</span>
                    <span className="text-muted">{dateTime(c.started_at)} → {c.ended_at ? dateTime(c.ended_at) : L('فعال', 'active')}</span>
                  </div>
                ))}
              </Card>
            )}
            <Card title={L('لینک اشتراک', 'Subscription link')}>
              {u.subscription.urls.map((s: any) => (
                <div key={s.url} className="flex flex-wrap items-center gap-2 border-b border-line py-2 last:border-0">
                  <span className="text-xs text-muted">{s.name}</span>
                  <code className="ltr min-w-0 flex-1 truncate text-xs">{s.url}</code>
                  <CopyButton text={s.url} />
                  <QrButton text={s.url} title={u.username} />
                  <a className="text-xs text-accent" href={s.url} target="_blank" rel="noreferrer">{L('صفحهٔ کاربر', 'User page')}</a>
                </div>
              ))}
              {!u.subscription.urls.length && <div className="text-xs text-warn">{L('آدرس عمومی هنوز مشخص نیست؛ در تنظیمات شبکه آن را تعیین کنید.', 'No public address yet — set it under Settings → Network.')}</div>}
            </Card>
            <Card title={L('پروکسی تلگرام', 'Telegram Proxy')}>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge tone={u.telegramProxy?.enabled ? 'accent' : undefined}>{u.telegramProxy?.enabled ? L('فعال', 'Enabled') : L('خاموش', 'Disabled')}</Badge>
                {u.telegramProxy?.enabled && (
                  <>
                    <code className="ltr min-w-0 flex-1 truncate text-xs" dir="ltr">dd{u.telegramProxy.secret}</code>
                    <CopyButton text={`dd${u.telegramProxy.secret}`} />
                  </>
                )}
                {write && (
                  <>
                    <Button size="sm" onClick={() => action('telegram-proxy', { enabled: !u.telegramProxy?.enabled })}>
                      {u.telegramProxy?.enabled ? L('خاموش کردن', 'Disable') : L('فعال کردن', 'Enable')}
                    </Button>
                    {u.telegramProxy?.enabled && (
                      <Button size="sm" onClick={async () => {
                        const s = prompt(L('Secret جدید (۳۲ hex) — خالی = تصادفی:', 'New secret (32 hex) — empty = random:'), '');
                        if (s === null) return;
                        action('telegram-proxy', { enabled: true, secret: s.trim() }, true, L('Secret فعلی باطل می‌شود و کلاینت‌ها باید لینک جدید بگیرند.', 'The current secret stops working; clients must use the new link.'));
                      }}>{L('تغییر Secret', 'Change secret')}</Button>
                    )}
                  </>
                )}
              </div>
              <div className="mt-2 text-[11px] text-muted">{L('لینک tg:// این پروکسی در برگهٔ کانفیگ‌ها آمده است.', 'The tg:// link of this proxy is on the configs tab.')}</div>
            </Card>
            {write && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" icon="edit" onClick={() => onEdit(u)}>{L('ویرایش', 'Edit')}</Button>
                {u.status === 'suspended' ? <Button size="sm" onClick={() => action('reactivate')}>{L('فعال‌سازی', 'Reactivate')}</Button> : <Button size="sm" onClick={() => action('suspend')}>{L('تعلیق', 'Suspend')}</Button>}
                <Button size="sm" onClick={async () => { const d = Number(prompt(L('چند روز تمدید؟', 'Renew by how many days?'), '30')); if (d > 0) action('renew', { days: d }); }}>{L('تمدید', 'Renew')}</Button>
                <Button size="sm" onClick={() => action('reset-traffic', {}, false, L('مصرف این کاربر صفر شود؟', 'Reset this user’s usage?'))}>{L('صفر کردن مصرف', 'Reset usage')}</Button>
                <Button size="sm" onClick={() => action('regenerate-token', {}, true, L('لینک فعلی اشتراک باطل می‌شود.', 'The current subscription link will stop working.'))}>{L('لینک اشتراک جدید', 'New sub link')}</Button>
                <Button size="sm" onClick={() => action('regenerate-credentials', {}, true, L('همهٔ کانفیگ‌های فعلی این کاربر باطل می‌شوند.', 'All current configs of this user will stop working.'))}>{L('کلیدهای جدید', 'New credentials')}</Button>
                <Button size="sm" variant="danger" icon="trash" onClick={async () => { if (await confirm({ title: L('حذف کاربر', 'Delete user'), message: u.username, danger: true })) { await del(`/api/admin/users/${id}`); onChanged(); onClose(); } }}>{L('حذف', 'Delete')}</Button>
              </div>
            )}
          </div>
        )}
        {tab === 'configs' && (
          <div className="space-y-2">
            {!cfgs.data ? <Loading /> : !cfgs.data.items.length ? <EmptyState title={L('کانفیگی نیست', 'No configs')} desc={L('وضعیت کاربر، پروتکل‌های مجاز و سرورها را بررسی کنید.', 'Check the user status, allowed protocols and servers.')} /> : cfgs.data.items.map((c: any, i: number) => (
              <div key={i} className="flex flex-wrap items-center gap-2 rounded-xl border border-line/70 bg-panel2/40 p-2.5">
                <Badge tone="accent" className="uppercase">{c.protocol === 'shadowsocks' ? 'SS' : c.protocol}</Badge>
                {c.variant && <Badge tone="blue">{c.variant}</Badge>}
                {c.source ? (
                  <Badge tone="warn" className="gap-1">
                    {c.source.location ? <Flag c={{ code: c.source.location }} /> : null}
                    {c.source.nodeName}
                  </Badge>
                ) : null}
                <span className="ltr min-w-0 flex-1 truncate text-xs" title={c.profileId ? `${c.remark}\n${L('پروفایل', 'Profile')}: ${c.profileId}` : c.remark}>{c.remark}</span>
                <CopyButton text={c.link} />
                <QrButton text={c.link} title={c.remark} />
                {c.extra?.tme && <CopyButton text={c.extra.tme} label="t.me" />}
              </div>
            ))}
          </div>
        )}
        {tab === 'traffic' && (
          !traffic.data ? <Loading /> : !traffic.data.days.length ? <EmptyState title={L('هنوز مصرفی ثبت نشده', 'No traffic recorded yet')} /> : (
            <div className="ltr h-64">
              <ResponsiveContainer>
                <BarChart data={traffic.data.days}>
                  <XAxis dataKey="day" fontSize={11} stroke="#6b7a70" />
                  <YAxis tickFormatter={(v) => bytes(v)} fontSize={10} width={70} stroke="#6b7a70" />
                  <Tooltip formatter={(v: number) => bytes(v)} contentStyle={{ background: '#111412', border: '1px solid #232b25' }} />
                  <Bar dataKey="down" stackId="a" name={L('دریافت', 'Download')} fill="#39ff88" />
                  <Bar dataKey="up" stackId="a" name={L('ارسال', 'Upload')} fill="#60a5fa" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )
        )}
        {tab === 'activity' && (!act.data ? <Loading /> : !act.data.items.length ? <EmptyState title="—" /> : act.data.items.map((a: any) => (
          <div key={a.id} className="ltr flex justify-between gap-2 border-b border-line py-2 text-xs"><span>{a.actor} · {a.action}</span><span className="text-muted">{dateTime(a.ts)}</span></div>
        )))}
        {tab === 'nodes' && <NodeAssignments id={id} source={u.configSource ?? 'both'} can={can} onChanged={() => { reload(); onChanged(); }} />}
      </div>
    </Modal>
  );
}

/**
 * Node assignments of one user: what is attached, where it lives, whether the remote still knows it, and
 * add/remove/re-locate. Every write goes through the API — a failure is shown per node, never swallowed.
 */
function NodeAssignments({ id, source, can, onChanged }: { id: number; source: 'local' | 'nodes' | 'both'; can: Can; onChanged: () => void }) {
  const list = useApi<any>(`/api/admin/users/${id}/nodes`);
  const nodes = useApi<any>('/api/admin/nodes');
  const toast = useToast();
  const write = can('users.write');
  const [addNode, setAddNode] = useState('');
  const [addLoc, setAddLoc] = useState('');
  const [busy, setBusy] = useState(false);
  const [src, setSrc] = useState(source);
  useEffect(() => setSrc(source), [source]);
  const items: any[] = list.data?.items ?? [];
  const all: any[] = nodes.data?.items ?? [];
  const available = all.filter((n) => n.enabled && !items.some((a) => a.nodeId === n.id));
  const chosen = all.find((n) => String(n.id) === addNode);
  const current = () => items.map((a) => ({ nodeId: a.nodeId, locationId: a.location?.id ?? null }));

  const save = async (next: Array<{ nodeId: number; locationId: number | null }>, msg: string) => {
    setBusy(true);
    try {
      const r = await put<any>(`/api/admin/users/${id}/nodes`, { items: next });
      const failed = (r?.items ?? []).filter((x: any) => !x.ok);
      toast(failed.length ? L(`${failed.length} نود خطا داد — بقیه ذخیره شد`, `${failed.length} node(s) failed — the rest applied`) : msg, failed.length ? 'bad' : 'ok');
      list.reload();
      nodes.reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (!chosen) return;
    await save([...current(), { nodeId: chosen.id, locationId: addLoc ? Number(addLoc) : null }], L('نود اضافه شد', 'Node assigned'));
    setAddNode('');
    setAddLoc('');
  };

  const remove = async (nodeId: number) => {
    setBusy(true);
    try {
      await del(`/api/admin/users/${id}/nodes/${nodeId}`);
      toast(L('اتصال نود حذف شد؛ حجم و انقضا دست نخورد', 'Node unassigned; quota and expiry untouched'));
      list.reload();
      nodes.reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const move = async (nodeId: number, locationId: string) => {
    await save(current().map((x) => (x.nodeId === nodeId ? { ...x, locationId: locationId ? Number(locationId) : null } : x)), L('لوکیشن به‌روز شد', 'Location updated'));
  };

  if (!list.data) return <Loading />;
  if (!all.length) return <EmptyState icon="server" title={L('نودی ثبت نشده', 'No nodes registered')} desc={L('از صفحهٔ نودها یک پنل اضافه کنید.', 'Add a panel from the Nodes page.')} />;

  return (
    <div className="space-y-3">
      {/* Which side serves this user. Changing it here is the same field the edit form writes; the server refuses
          "nodes" with no assignment, so the picker can never save an empty account. */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel2/60 px-3 py-2 text-sm">
        <span className="text-muted">{L('منبع کانفیگ این کاربر', 'Config source of this user')}</span>
        {write ? (
          <Select
            value={src}
            disabled={busy}
            className="w-56"
            onChange={async (e) => {
              const next = e.target.value as 'local' | 'nodes' | 'both';
              setBusy(true);
              try {
                await put(`/api/admin/users/${id}`, { configSource: next });
                setSrc(next);
                toast(L('منبع کانفیگ ذخیره شد', 'Config source saved'));
                onChanged();
              } catch (err) {
                toast((err as Error).message, 'bad');
              } finally {
                setBusy(false);
              }
            }}
          >
            <option value="both">{L('هر دو (سرور اصلی + نودها)', 'Both (this panel + nodes)')}</option>
            <option value="local">{L('فقط سرور اصلی', 'This panel only')}</option>
            <option value="nodes">{L('فقط نودها', 'Nodes only')}</option>
          </Select>
        ) : <Badge>{src}</Badge>}
        {src === 'nodes' ? <span className="text-xs text-muted">{L('سرور اصلی هیچ کانفیگی برای این کاربر نمی‌سازد.', 'This panel generates no config for this user.')}</span> : null}
      </div>
      {!items.length ? <p className="text-sm text-muted">{L('این کاربر به هیچ نودی وصل نیست.', 'This user is not assigned to any node.')}</p> : null}
      {items.map((a) => {
        const node = all.find((n) => n.id === a.nodeId);
        return (
          <div key={a.id} className="rounded-lg border border-line bg-panel2 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <StatusDot tone={a.nodeEnabled ? (a.status === 'ok' ? 'ok' : a.status === 'error' ? 'bad' : 'muted') : 'muted'} />
              <span className="font-medium">{a.nodeName ?? `#${a.nodeId}`}</span>
              {node?.country?.code ? <Flag c={{ code: node.country.code, name: node.country.name || undefined }} withName /> : null}
              {a.location ? <Flag c={{ code: a.location.code, name: a.location.name || a.location.code }} withName /> : null}
              <Badge tone={a.status === 'ok' ? 'ok' : a.status === 'error' ? 'bad' : 'default'}>{a.status}</Badge>
              {a.remoteUserId ? <span className="ltr text-[11px] text-muted">remote #{a.remoteUserId}</span> : null}
              <span className="flex-1" />
              {write ? (
                <>
                  {node?.locations?.length ? (
                    <Select value={String(a.location?.id ?? '')} onChange={(e) => move(a.nodeId, e.target.value)} className="w-36" disabled={busy}>
                      <option value="">{L('لوکیشن', 'location')}</option>
                      {node.locations.map((l: any) => <option key={l.id} value={l.id}>{l.code}</option>)}
                    </Select>
                  ) : null}
                  <Button variant="ghost" icon="trash" onClick={() => remove(a.nodeId)} disabled={busy}>{L('حذف اتصال', 'Remove')}</Button>
                </>
              ) : null}
            </div>
            {a.nodeUrl ? <div className="ltr mt-1 truncate text-[11px] text-muted">{a.nodeUrl}</div> : null}
            <div className="mt-1 text-[11px] text-muted">
              {L('آخرین همگام‌سازی', 'Last sync')}: {a.lastSyncedAt ? ago(a.lastSyncedAt) : '—'}
            </div>
            {a.lastError ? <p className="mt-1 text-xs text-bad">{a.lastError}</p> : null}
          </div>
        );
      })}

      {write && available.length ? (
        <div className="rounded-lg border border-line p-3">
          <div className="mb-2 text-xs text-muted">{L('افزودن نود', 'Add a node')}</div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={addNode} onChange={(e) => { setAddNode(e.target.value); setAddLoc(''); }} className="w-48">
              <option value="">{L('انتخاب نود', 'choose a node')}</option>
              {available.map((n) => <option key={n.id} value={String(n.id)}>{n.name}</option>)}
            </Select>
            {chosen?.locations?.length ? (
              <Select value={addLoc} onChange={(e) => setAddLoc(e.target.value)} className="w-36">
                <option value="">{L('لوکیشن (اختیاری)', 'location (optional)')}</option>
                {chosen.locations.map((l: any) => <option key={l.id} value={l.id}>{l.code}</option>)}
              </Select>
            ) : null}
            <Button onClick={add} disabled={!chosen || busy} icon="plus">{L('افزودن', 'Add')}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Info({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-panel2 p-2.5">
      <div className="text-[11px] text-muted">{k}</div>
      <div className="ltr mt-0.5 text-sm">{v}</div>
    </div>
  );
}