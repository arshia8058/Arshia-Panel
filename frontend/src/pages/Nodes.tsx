import { useEffect, useMemo, useState } from 'react';
import { useApi, useDebounced } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, EmptyState, Field, Flag, Input, Loading, Modal, PageHeader, StatusDot, Textarea, Toggle, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago } from '../lib/format';
import type { Can } from '../App';

/**
 * Node Management. A node is another Arshia-Panel this instance drives through its real admin API; the
 * password is write-only (never sent back by the API) and every status shown here comes from an actual
 * test that this panel ran, not from a stored guess.
 */

interface NodeLocation {
  id: number;
  code: string;
  name: string;
  enabled: boolean;
}
interface NodeItem {
  id: number;
  name: string;
  url: string;
  username: string;
  kind: string;
  enabled: boolean;
  note: string;
  version: string | null;
  instanceName: string | null;
  country: { code: string | null; name: string | null; flag: string };
  ip: string | null;
  geoState: 'ok' | 'unknown' | 'pending';
  geoAt: number | null;
  publicUrl: string | null;
  locationMismatch: boolean;
  status: 'unknown' | 'ok' | 'error';
  lastError: string | null;
  errorKind: string | null;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  locations: NodeLocation[];
  users: number;
}

const blank = { name: '', url: '', username: '', password: '', note: '', enabled: true, codes: '' };

/**
 * An http:// panel address must carry an explicit port (http://1.2.3.4:2053) — without one the
 * request would go to port 80 and fail confusingly on the server side. Catch it here, before any
 * request is sent. Returns the Persian error to show, or null when the URL passes this check
 * (https, or http with a port, or anything else the server should judge).
 */
function httpPortError(raw: string): string | null {
  const url = raw.trim();
  if (!/^http:\/\//i.test(url)) return null;
  const authority = url.slice(url.indexOf('://') + 3).split(/[/?#]/)[0];
  // strip userinfo, then a port is a trailing :<digits> (after the ] for IPv6 literals)
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const hasPort = hostPort.startsWith('[')
    ? /^\[[^\]]*\]:\d+$/.test(hostPort)
    : /:\d+$/.test(hostPort);
  return hasPort ? null : 'آدرس http باید پورت داشته باشد؛ مثل http://1.2.3.4:2053';
}

export function NodesPage({ can }: { can: Can }) {
  const { data, error, reload } = useApi<{ items: NodeItem[]; allowPrivate: boolean }>('/api/admin/nodes', { interval: 30_000 });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<NodeItem | null>(null);
  const [f, setF] = useState({ ...blank });
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<number | 'draft' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [usersOf, setUsersOf] = useState<NodeItem | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [toggling, setToggling] = useState<Set<number>>(new Set());
  const [deleting, setDeleting] = useState<Set<number>>(new Set());
  /** Optimistic enabled overrides while a toggle request is in flight (reverted on error). */
  const [enabledOverride, setEnabledOverride] = useState<Record<number, boolean>>({});
  const toast = useToast();
  const confirm = useConfirm();
  const writable = can('servers.manage');
  const nodes = data?.items ?? [];

  // once the server data agrees with an optimistic toggle, the override has done its job
  useEffect(() => {
    if (!data) return;
    setEnabledOverride((o) => {
      const keys = Object.keys(o).filter((k) => {
        const n = data.items.find((x) => x.id === Number(k));
        return !n || n.enabled === o[Number(k)];
      });
      if (!keys.length) return o;
      const copy = { ...o };
      keys.forEach((k) => delete copy[Number(k)]);
      return copy;
    });
  }, [data]);

  const startNew = () => {
    setEditing(null);
    setF({ ...blank });
    setResult(null);
    setErr(null);
    setOpen(true);
  };
  const startEdit = (n: NodeItem) => {
    setEditing(n);
    setF({ name: n.name, url: n.url, username: n.username, password: '', note: n.note, enabled: n.enabled, codes: n.locations.map((l) => l.code).join(', ') });
    setResult(null);
    setErr(null);
    setOpen(true);
  };

  const codes = useMemo(() => f.codes.split(/[,\s]+/).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)), [f.codes]);

  const testDraft = async () => {
    const portErr = httpPortError(f.url);
    if (portErr) {
      setResult({ ok: false, text: portErr });
      return;
    }
    setTesting('draft');
    setErr(null);
    setResult(null);
    try {
      // In edit mode the password may stay empty: nodeId tells the backend to use the stored one.
      const r = await post<{ ok: true; version: string | null; role: string | null; permissions: string[]; country?: { code: string | null; name: string | null }; ip?: string | null }>('/api/admin/nodes/test', {
        url: f.url,
        username: f.username,
        password: f.password,
        ...(editing ? { nodeId: editing.id } : {})
      });
      const where = r.country?.code ? ` · ${r.country.name ?? r.country.code.toUpperCase()}` : ' · کشور نامشخص';
      setResult({ ok: true, text: L(`اتصال موفق — نسخهٔ پنل مقصد ${r.version ?? 'نامشخص'}${where}${r.ip ? ` (${r.ip})` : ''}`, `Connected — remote version ${r.version ?? 'unknown'}${r.country?.code ? ` · ${r.country.name ?? r.country.code.toUpperCase()}` : ' · country unknown'}${r.ip ? ` (${r.ip})` : ''}`) });
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setTesting(null);
    }
  };

  const testStored = async (n: NodeItem) => {
    setTesting(n.id);
    try {
      const r = await post<NodeItem>(`/api/admin/nodes/${n.id}/test`);
      toast(r.status === 'ok' ? L('اتصال برقرار است', 'Connection OK') : r.lastError || L('اتصال ناموفق', 'Connection failed'), r.status === 'ok' ? 'ok' : 'bad');
      reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setTesting(null);
    }
  };

  const save = async () => {
    const portErr = httpPortError(f.url);
    if (portErr) {
      setErr(portErr);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const body: any = {
        name: f.name.trim(),
        url: f.url.trim(),
        username: f.username.trim(),
        note: f.note,
        enabled: f.enabled,
        locations: codes.map((c) => ({ code: c }))
      };
      if (f.password) body.password = f.password;
      if (editing) await put(`/api/admin/nodes/${editing.id}`, body);
      else await post('/api/admin/nodes', body);
      setOpen(false);
      reload();
      toast(L('نود ذخیره شد', 'Node saved'));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (n: NodeItem) => {
    const ok = await confirm({
      title: L('حذف نود', 'Delete node'),
      message: L(`نود «${n.name}» حذف شود؟ کاربران و ترافیک این پنل دست نمیخورند؛ فقط ارتباط با این نود قطع میشود.`, `Delete “${n.name}”? Local users and traffic stay; only the link to this node is removed.`),
      danger: true,
      confirmText: L('حذف', 'Delete')
    });
    if (!ok) return;
    setDeleting((x) => new Set(x).add(n.id));
    try {
      await del(`/api/admin/nodes/${n.id}`);
      reload();
      toast(L('نود حذف شد', 'Node deleted'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setDeleting((x) => {
        const next = new Set(x);
        next.delete(n.id);
        return next;
      });
    }
  };

  const toggle = async (n: NodeItem) => {
    const next = !(enabledOverride[n.id] ?? n.enabled);
    setToggling((x) => new Set(x).add(n.id));
    setEnabledOverride((o) => ({ ...o, [n.id]: next }));
    try {
      await put(`/api/admin/nodes/${n.id}`, { enabled: next });
      reload();
    } catch (e) {
      // revert the optimistic flip
      setEnabledOverride((o) => {
        const copy = { ...o };
        delete copy[n.id];
        return copy;
      });
      toast((e as Error).message, 'bad');
    } finally {
      setToggling((x) => {
        const s2 = new Set(x);
        s2.delete(n.id);
        return s2;
      });
    }
  };

  if (!data && !error) return <Loading />;

  return (
    <>
      <PageHeader
        eyebrow={L('شبکه', 'NETWORK')}
        title={L('نودها', 'Nodes')}
        desc={L('پنل‌های مستقل در لوکیشن‌های مختلف را وصل کنید و هنگام ساخت کاربر انتخاب کنید.', 'Attach independent panels per location and pick them when creating a user.')}
        actions={writable ? <Button icon="plus" onClick={startNew}>{L('نود جدید', 'New node')}</Button> : undefined}
      />

      {error ? <Card><p className="text-sm text-bad">{error}</p></Card> : null}

      {!nodes.length && !error ? (
        <EmptyState
          icon="server"
          title={L('هنوز نودی وصل نشده', 'No nodes yet')}
          desc={L('یک پنل دیگر را با آدرس https (یا http همراه با پورت، مثل http://1.2.3.4:2053) و اطلاعات مدیر آن اضافه کنید؛ اتصال واقعی تست می‌شود.', 'Add another panel with its https address (or http with a port, e.g. http://1.2.3.4:2053) and admin credentials; the connection is really tested.')}
          action={writable ? <Button icon="plus" onClick={startNew}>{L('افزودن نود', 'Add node')}</Button> : undefined}
        />
      ) : null}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {nodes.map((n) => (
          <Card key={n.id}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <StatusDot tone={(enabledOverride[n.id] ?? n.enabled) ? (n.status === 'ok' ? 'ok' : n.status === 'error' ? 'bad' : 'muted') : 'muted'} />
                  <h3 className="truncate font-semibold">{n.name}</h3>
                  {!(enabledOverride[n.id] ?? n.enabled) ? <Badge>{L('غیرفعال', 'disabled')}</Badge> : null}
                </div>
                <div className="ltr mt-1 truncate text-xs text-muted">{n.url}</div>
              </div>
              <div className="flex shrink-0 gap-1">
                {writable ? (
                  <>
                    <Button variant="ghost" icon="users" onClick={() => setUsersOf(n)}>{L('کاربران', 'Users')}</Button>
                    <Button variant="ghost" icon="refresh" onClick={() => testStored(n)} disabled={testing === n.id}>{testing === n.id ? L('در حال تست…', 'Testing…') : L('تست', 'Test')}</Button>
                    <Button variant="ghost" icon="pencil" onClick={() => startEdit(n)}>{L('ویرایش', 'Edit')}</Button>
                    <Button variant="ghost" icon="trash" onClick={() => remove(n)} disabled={deleting.has(n.id)} loading={deleting.has(n.id)}>{''}</Button>
                  </>
                ) : null}
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {/* The detected country of the destination. `Unknown` is a real answer — never a guessed flag. */}
              {n.country?.code ? (
                <Flag c={{ code: n.country.code, name: n.country.name || undefined }} withName />
              ) : (
                <Badge tone={n.geoState === 'pending' ? 'warn' : 'default'}>{n.geoState === 'pending' ? L('تشخیص در جریان', 'detecting') : L('کشور نامشخص', 'country unknown')}</Badge>
              )}
              {n.ip ? <code className="ltr text-xs text-muted">{n.ip}</code> : null}
              {n.locationMismatch ? <Badge tone="warn">{L('برچسب لوکیشن با کشور واقعی نمی‌خواند', 'location label ≠ detected country')}</Badge> : null}
            </div>
            {n.locations.length ? (
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <span className="text-xs text-muted">{L('لوکیشن‌های ثبت‌شده:', 'declared locations:')}</span>
                {n.locations.map((l) => <Flag key={l.id} c={{ code: l.code, name: l.name || l.code }} withName />)}
              </div>
            ) : null}

            <dl className="mt-3 grid grid-cols-2 gap-2 text-xs text-muted">
              <div>
                <dt>{L('پنل مقصد', 'Remote panel')}</dt>
                <dd className="text-fg">{n.instanceName ?? '—'}</dd>
              </div>
              <div>
                <dt>{L('نسخهٔ پنل', 'Panel version')}</dt>
                <dd className="ltr text-fg">{n.version ?? '—'}</dd>
              </div>
              <div>
                <dt>{L('کاربران روی این نود', 'Users on node')}</dt>
                <dd className="text-fg">{n.users}</dd>
              </div>
              <div>
                <dt>{L('آخرین بررسی', 'Last check')}</dt>
                <dd className="text-fg">{n.lastCheckedAt ? ago(n.lastCheckedAt) : '—'}</dd>
              </div>
              <div>
                <dt>{L('وضعیت', 'Status')}</dt>
                <dd className="text-fg">{n.status === 'ok' ? L('سالم', 'healthy') : n.status === 'error' ? L('خطا', 'error') : L('بررسی نشده', 'unchecked')}</dd>
              </div>
            </dl>

            {n.lastError ? <p className="mt-2 line-clamp-2 text-xs text-bad">{n.errorKind ? <span className="ltr mr-1 opacity-70">[{n.errorKind}]</span> : null}{n.lastError}</p> : null}
            {n.note ? <p className="mt-2 line-clamp-2 text-xs text-muted">{n.note}</p> : null}

            {writable ? (
              <div className="mt-3 border-t border-line pt-3">
                <Toggle checked={enabledOverride[n.id] ?? n.enabled} onChange={() => toggle(n)} disabled={toggling.has(n.id)} label={L('فعال برای ساخت کاربر', 'available for new users')} />
              </div>
            ) : null}
          </Card>
        ))}
      </div>

      <Modal
        open={open}
        onClose={() => {
          if (!busy && testing !== 'draft') setOpen(false);
        }}
        title={editing ? L('ویرایش نود', 'Edit node') : L('نود جدید', 'New node')}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy || testing === 'draft'}>{L('انصراف', 'Cancel')}</Button>
            <Button variant="ghost" icon="refresh" onClick={testDraft} disabled={busy || testing === 'draft' || !f.url || !f.username || (!editing && !f.password)}>
              {testing === 'draft' ? L('در حال تست…', 'Testing…') : L('تست اتصال', 'Test connection')}
            </Button>
            <Button onClick={save} disabled={busy || testing === 'draft' || !f.name.trim() || !f.url.trim() || !f.username.trim() || (!editing && !f.password)}>
              {busy ? L('در حال ذخیره…', 'Saving…') : L('ذخیرهٔ نود', 'Save node')}
            </Button>
          </>
        }
      >
        <div className="grid gap-4">
          <Field label={L('نام نود', 'Node name')}>
            <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={L('مثلاً هلند ۱', 'e.g. Netherlands 1')} />
          </Field>
          <Field label={L('آدرس پنل', 'Panel URL')} hint={L('آدرس https یا http؛ برای http حتماً پورت را هم وارد کنید، مثل http://1.2.3.4:2053', 'An https or http address; for http always include the port, e.g. http://1.2.3.4:2053')}>
            <Input dir="ltr" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder="https://panel.example.com یا http://1.2.3.4:2053" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={L('نام کاربری مدیر', 'Admin username')}>
              <Input dir="ltr" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="off" />
            </Field>
            <Field label={L('رمز عبور', 'Password')} hint={editing ? L('خالی بگذارید تا رمز فعلی بماند', 'leave empty to keep the current password') : undefined}>
              <Input dir="ltr" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" />
            </Field>
          </div>
          <Field label={L('لوکیشن‌ها', 'Locations')} hint={L('کد دو حرفی کشور، با کاما جدا شود: NL, DE, SE — هر نود می‌تواند چند لوکیشن داشته باشد', 'Two-letter country codes, comma separated: NL, DE, SE — a node may carry several')}>
            <Input dir="ltr" value={f.codes} onChange={(e) => setF({ ...f, codes: e.target.value })} placeholder="NL, DE" />
          </Field>
          {codes.length ? (
            <div className="flex flex-wrap gap-1">
              {codes.map((c) => <Flag key={c} c={{ code: c }} withName />)}
            </div>
          ) : null}
          <Field label={L('توضیحات', 'Note')}>
            <Textarea rows={2} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
          </Field>
          <Toggle checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label={L('فعال باشد', 'enabled')} />
          {result ? <p className={`text-sm ${result.ok ? 'text-ok' : 'text-bad'}`}>{result.text}</p> : null}
          {err ? <p className="text-sm text-bad">{err}</p> : null}
        </div>
      </Modal>
      {/* keyed by node so search (and its debounce) starts fresh for every node */}
      <RemoteUsers key={usersOf?.id ?? 'none'} node={usersOf} onClose={() => setUsersOf(null)} />
    </>
  );
}

/** The users that exist on one remote panel, straight from that panel's API. */
function RemoteUsers({ node, onClose }: { node: NodeItem | null; onClose: () => void }) {
  const [search, setSearch] = useState('');
  // a fresh node starts with a fresh search (the component stays mounted between nodes)
  useEffect(() => {
    setSearch('');
  }, [node?.id]);
  const q = useDebounced(search.trim(), 350);
  const { data, error } = useApi<any>(node ? `/api/admin/nodes/${node.id}/users?pageSize=100${q ? `&search=${encodeURIComponent(q)}` : ''}` : null);
  return (
    <Modal open={!!node} onClose={onClose} title={L(`کاربران ${node?.instanceName ?? node?.name ?? ''}`, `Users on ${node?.instanceName ?? node?.name ?? ''}`)} wide>
      <div className="space-y-3">
        <Input dir="ltr" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={L('جستجوی نام کاربر', 'search username')} />
        {error ? <p className="text-sm text-bad">{error}</p> : !data ? <Loading /> : !data.items.length ? <EmptyState title={L('کاربری پیدا نشد', 'No users found')} /> : (
          <div className="divide-y divide-line">
            {data.items.map((u: any) => (
              <div key={u.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <span className="ltr min-w-0 flex-1 truncate">{u.username}</span>
                <Badge tone={u.effectiveStatus === 'active' ? 'ok' : u.effectiveStatus === 'limited' || u.effectiveStatus === 'expired' ? 'bad' : 'default'}>{u.effectiveStatus}</Badge>
                {/* quota and expiry are the remote's own numbers, not this panel's */}
                <span className="ltr text-xs text-muted">{u.quotaBytes > 0 ? `${(u.used / 1e9).toFixed(2)} / ${(u.quotaBytes / 1e9).toFixed(2)} GB` : `${(u.used / 1e9).toFixed(2)} GB`}</span>
                <span className="ltr text-xs text-muted">{u.expireAt ? new Date(u.expireAt).toISOString().slice(0, 10) : L('بدون انقضا', 'no expiry')}</span>
                {u.linked ? <Badge tone="blue" >{u.linkedBy === 'remote-id' ? L('متصل به پنل اصلی', 'linked') : L('متصل (با نام)', 'linked by name')}</Badge> : <Badge tone="warn">{L('فقط روی نود', 'remote-only')}</Badge>}
                <span className="ltr text-xs text-muted" title={L('شناسه روی نود / شناسه در این پنل', 'id on the node / id here')}>{`#${u.id}${u.localUserId ? ` / #${u.localUserId}` : ''}`}</span>
              </div>
            ))}
          </div>
        )}
        {data ? (
          <p className="text-xs text-muted">
            {L('مجموع', 'total')}: {data.total}
            {data.total > data.items.length ? ` · ${L('۱۰۰ مورد اول نمایش داده می‌شود', 'showing the first 100')}` : ''}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
