import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, del, get, post } from '../lib/api';
import { useApi } from '../lib/hooks';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Field,
  Input,
  Loading,
  Modal,
  PageHeader,
  Select,
  StatCard,
  Tabs,
  Toggle,
  useConfirm,
  useToast
} from '../components/ui';
import { ago } from '../lib/format';
import { L } from '../lib/i18n';
import type { Can } from '../App';

/* ------------------------------------------------------------------ types */

interface ProviderCaps {
  proxyToggle: boolean;
  sslStatus: boolean;
  nameservers: boolean;
  priority: boolean;
  recordTypes: string[];
}

interface CatalogEntry {
  id: string;
  label: string;
  docsUrl: string;
  tokenHint: { fa: string; en: string };
  capabilities: ProviderCaps;
}

interface Account {
  id: number;
  name: string;
  provider: string;
  providerLabel: string;
  enabled: boolean;
  tokenSet: boolean;
  domainCount: number;
  lastCheckedAt: number | null;
  lastStatus: string;
  lastError: string | null;
}

interface Origin {
  id: number;
  host: string;
  ip: string;
  port: number;
  proto: string;
  proxy: boolean;
}

interface Domain {
  id: number;
  accountId: number;
  accountName: string | null;
  provider: string | null;
  name: string;
  zoneId: string;
  status: string;
  enabled: boolean;
  sslMode: string | null;
  sslStatus: string;
  nameservers: { expected: string[]; actual: string[]; propagation: string; checkedAt: number | null };
  proxyMode: string;
  origin: { ip: string | null; port: number | null; proto: string };
  origins: Origin[];
}

interface Summary {
  accounts: number;
  domains: number;
  activeAccounts: number;
  errorAccounts: number;
  ssl: { active: number; other: number };
  ns: { match: number; partial: number; mismatch: number; unknown: number };
  providers: Array<{ id: string; label: string; accounts: number }>;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  priority: number | null;
}

interface NsCheck {
  expected: string[];
  actual: string[];
  perResolver: Array<{ label: string; nameservers: string[]; error: string | null }>;
  matchesExpected: boolean;
  propagation: string;
  checkedAt: number;
}

/* ---------------------------------------------------------------- helpers */

const NS_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'default'> = {
  match: 'ok',
  partial: 'warn',
  mismatch: 'bad',
  unknown: 'default'
};
const NS_LABEL: Record<string, string> = {
  match: L('هم‌خوان است', 'In sync'),
  partial: L('نیمه‌اعمال', 'Partial'),
  mismatch: L('هم‌خوان نیست', 'Mismatch'),
  unknown: L('نامشخص', 'Unknown')
};
const SSL_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'default'> = {
  active: 'ok',
  flexible: 'warn',
  off: 'bad',
  unknown: 'default'
};
const SSL_LABEL: Record<string, string> = {
  active: L('فعال', 'Active'),
  flexible: L('Flexible', 'Flexible'),
  off: L('خاموش', 'Off'),
  unknown: L('نامشخص', 'Unknown')
};
const PROP_LABEL: Record<string, string> = {
  active: L('فعال', 'Active'),
  pending: L('در انتظار NS', 'Pending NS'),
  moved: L('منتقل‌شده', 'Moved'),
  unknown: L('نامشخص', 'Unknown')
};

export function CdnPage({ can }: { can: Can }) {
  const toastRaw = useToast();
  const toast = { success: (m: string) => toastRaw(m, 'ok'), error: (m: string) => toastRaw(m, 'bad') };
  const confirm = useConfirm();
  const readOnly = !can('servers.manage');

  const [tab, setTab] = useState<'accounts' | 'domains'>('accounts');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const { data: accountsData, loading: accLoading, error: accError, reload: reloadAccounts } =
    useApi<{ items: Account[] }>('/api/admin/cdn/accounts');
  const { data: domainsData, loading: domLoading, error: domError, reload: reloadDomains } =
    useApi<{ items: Domain[] }>('/api/admin/cdn/domains');

  const accounts = accountsData?.items ?? [];
  const domains = domainsData?.items ?? [];

  const reloadSummary = useCallback(async () => {
    try {
      setSummary(await get<Summary>('/api/admin/cdn/summary'));
    } catch {
      /* the stat row simply stays empty; the lists report the real error */
    }
  }, []);

  useEffect(() => {
    void reloadSummary();
    get<{ items: CatalogEntry[] }>('/api/admin/cdn/providers')
      .then((r) => setCatalog(r.items))
      .catch(() => setCatalog([]));
  }, [reloadSummary]);

  const refreshAll = useCallback(() => {
    reloadAccounts();
    reloadDomains();
    void reloadSummary();
  }, [reloadAccounts, reloadDomains, reloadSummary]);

  /* ----------------------------------------------------------- account form */
  const [accForm, setAccForm] = useState<{ open: boolean; id?: number; name: string; provider: string; token: string }>({
    open: false,
    name: '',
    provider: 'cloudflare',
    token: ''
  });
  const [busy, setBusy] = useState<string | null>(null);

  const selectedProvider = catalog.find((c) => c.id === accForm.provider);

  async function saveAccount() {
    setBusy('account');
    try {
      if (accForm.id) {
        await api('PATCH', `/api/admin/cdn/accounts/${accForm.id}`, {
          name: accForm.name,
          ...(accForm.token ? { token: accForm.token } : {})
        });
        toast.success(L('حساب به‌روزرسانی شد', 'Account updated'));
      } else {
        await post('/api/admin/cdn/accounts', { name: accForm.name, provider: accForm.provider, token: accForm.token });
        toast.success(L('حساب اضافه شد و توکن تأیید شد', 'Account added and token verified'));
      }
      setAccForm({ open: false, name: '', provider: 'cloudflare', token: '' });
      refreshAll();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function testAccount(a: Account) {
    setBusy(`test-${a.id}`);
    try {
      await post(`/api/admin/cdn/accounts/${a.id}/test`);
      toast.success(L('اتصال سالم است', 'Connection is healthy'));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
      refreshAll();
    }
  }

  async function toggleAccount(a: Account, enabled: boolean) {
    try {
      await api('PATCH', `/api/admin/cdn/accounts/${a.id}`, { enabled });
      refreshAll();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function removeAccount(a: Account) {
    if (!(await confirm({ title: L('حذف حساب CDN', 'Delete CDN account'), message: L(`«${a.name}» و ${a.domainCount} دامنهٔ آن از پنل حذف می‌شوند. این کار روی سرویس‌دهنده تغییری نمی‌دهد.`, `“${a.name}” and its ${a.domainCount} domain(s) are removed from the panel. Nothing changes at the provider.`), danger: true })))
      return;
    try {
      await del(`/api/admin/cdn/accounts/${a.id}`);
      toast.success(L('حساب حذف شد', 'Account deleted'));
      refreshAll();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  /* -------------------------------------------------------- import a zone */
  const [importFor, setImportFor] = useState<Account | null>(null);
  const [zones, setZones] = useState<Array<{ id: string; name: string; status: string; nameservers: string[] }>>([]);
  const [zonesLoading, setZonesLoading] = useState(false);

  async function openImport(a: Account) {
    setImportFor(a);
    setZones([]);
    setZonesLoading(true);
    try {
      const r = await get<{ items: any[] }>(`/api/admin/cdn/accounts/${a.id}/zones`);
      setZones(r.items);
    } catch (e) {
      toast.error((e as Error).message);
      setImportFor(null);
    } finally {
      setZonesLoading(false);
    }
  }

  async function importZone(zoneId: string) {
    if (!importFor) return;
    setBusy(`zone-${zoneId}`);
    try {
      await post('/api/admin/cdn/domains', { accountId: importFor.id, zoneId });
      toast.success(L('دامنه اضافه شد', 'Domain added'));
      setImportFor(null);
      setTab('domains');
      refreshAll();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /* --------------------------------------------------------- domain detail */
  const [detailId, setDetailId] = useState<number | null>(null);
  const detail = domains.find((d) => d.id === detailId) ?? null;

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('شبکه', 'Network')}
        title={L('مدیریت CDN', 'CDN Management')}
        desc={L(
          'دامنه‌ها، DNS و Nameserver را از داخل پنل مدیریت کن. وضعیت‌ها از API خودِ سرویس‌دهنده و از DNS واقعی خوانده می‌شوند.',
          'Manage domains, DNS and nameservers from the panel. Status comes from the provider API and from real DNS.'
        )}
        actions={
          !readOnly ? (
            <Button icon="plus" onClick={() => setAccForm({ open: true, name: '', provider: catalog[0]?.id ?? 'cloudflare', token: '' })}>
              {L('افزودن CDN', 'Add CDN')}
            </Button>
          ) : null
        }
      />

      {/* summary */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label={L('حساب‌های CDN', 'CDN accounts')} value={summary?.accounts ?? '—'} icon="globe" hint={L('توکن تأییدشده', 'verified tokens')} />
        <StatCard label={L('دامنه‌های متصل', 'Connected domains')} value={summary?.domains ?? '—'} icon="server" />
        <StatCard label={L('فعال', 'Active')} value={summary?.activeAccounts ?? '—'} tone="ok" icon="check" />
        <StatCard label={L('دارای خطا', 'With errors')} value={summary?.errorAccounts ?? '—'} tone={summary && summary.errorAccounts > 0 ? 'bad' : 'default'} icon="alert" />
      </div>

      {summary && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={summary.ssl.active > 0 ? 'ok' : 'default'}>
            SSL {L('فعال', 'active')}: {summary.ssl.active}
          </Badge>
          <Badge tone={summary.ssl.other > 0 ? 'warn' : 'default'}>
            SSL {L('دیگر', 'other')}: {summary.ssl.other}
          </Badge>
          <Badge tone={summary.ns.match ? 'ok' : 'default'}>NS {L('هم‌خوان', 'in sync')}: {summary.ns.match}</Badge>
          {summary.ns.partial > 0 && <Badge tone="warn">NS {L('نیمه', 'partial')}: {summary.ns.partial}</Badge>}
          {summary.ns.mismatch > 0 && <Badge tone="bad">NS {L('ناهمخوان', 'mismatch')}: {summary.ns.mismatch}</Badge>}
          {summary.ns.unknown > 0 && <Badge tone="default">NS {L('نامشخص', 'unknown')}: {summary.ns.unknown}</Badge>}
        </div>
      )}

      <div className="overflow-x-auto">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'accounts', label: `${L('حساب‌ها', 'Accounts')} (${accounts.length})` },
            { value: 'domains', label: `${L('دامنه‌ها', 'Domains')} (${domains.length})` }
          ]}
        />
      </div>

      {/* ------------------------------------------------------------ accounts */}
      {tab === 'accounts' && (
        <div className="space-y-3">
          <ErrorBanner error={accError} onRetry={reloadAccounts} />
          {accLoading && !accounts.length && <Loading />}
          {!accLoading && !accounts.length && !accError && (
            <EmptyState
              icon="globe"
              title={L('هنوز حسابی اضافه نشده', 'No account yet')}
              desc={L('برای مدیریت دامنه‌ها، ابتدا یک توکن API از Cloudflare یا ArvanCloud اضافه کن.', 'Add an API token from Cloudflare or ArvanCloud to start managing domains.')}
              action={!readOnly ? <Button icon="plus" onClick={() => setAccForm({ open: true, name: '', provider: catalog[0]?.id ?? 'cloudflare', token: '' })}>{L('افزودن CDN', 'Add CDN')}</Button> : undefined}
            />
          )}
          {accounts.map((a) => (
            <Card key={a.id} className="p-0">
              <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[14px] font-semibold">{a.name}</span>
                    <Badge tone="blue">{a.providerLabel}</Badge>
                    <Badge tone={a.lastStatus === 'ok' ? 'ok' : a.lastStatus === 'error' ? 'bad' : 'default'}>
                      {a.lastStatus === 'ok' ? L('سالم', 'Healthy') : a.lastStatus === 'error' ? L('خطا', 'Error') : L('بررسی‌نشده', 'Unchecked')}
                    </Badge>
                    {!a.enabled && <Badge tone="warn">{L('غیرفعال', 'Disabled')}</Badge>}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-fg3">
                    <span>{L('دامنه', 'Domains')}: {a.domainCount}</span>
                    <span>{L('آخرین بررسی', 'Last check')}: {a.lastCheckedAt ? ago(a.lastCheckedAt) : '—'}</span>
                    {a.lastError && <span className="text-bad">{a.lastError}</span>}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Toggle checked={a.enabled} onChange={(v) => void toggleAccount(a, v)} disabled={readOnly} label={L('فعال', 'On')} />
                  <Button variant="ghost" size="sm" icon="refresh" loading={busy === `test-${a.id}`} onClick={() => void testAccount(a)}>
                    {L('تست', 'Test')}
                  </Button>
                  <Button variant="ghost" size="sm" icon="plus" onClick={() => void openImport(a)} disabled={readOnly}>
                    {L('افزودن دامنه', 'Add domain')}
                  </Button>
                  <Button variant="ghost" size="sm" icon="edit" onClick={() => setAccForm({ open: true, id: a.id, name: a.name, provider: a.provider, token: '' })} disabled={readOnly}>
                    {L('ویرایش', 'Edit')}
                  </Button>
                  <Button variant="ghost" size="sm" icon="trash" onClick={() => void removeAccount(a)} disabled={readOnly}>
                    {L('حذف', 'Delete')}
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* ------------------------------------------------------------- domains */}
      {tab === 'domains' && (
        <div className="space-y-3">
          <ErrorBanner error={domError} onRetry={reloadDomains} />
          {domLoading && !domains.length && <Loading />}
          {!domLoading && !domains.length && !domError && (
            <EmptyState icon="globe" title={L('دامنه‌ای اضافه نشده', 'No domain yet')} desc={L('از تب حساب‌ها، «افزودن دامنه» را بزن تا دامنه‌های سرویس‌دهنده خوانده شوند.', 'Use “Add domain” on an account to load its zones.')} />
          )}
          {domains.map((d) => (
            <Card key={d.id} className="p-0">
              <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[14px] font-semibold" dir="ltr">{d.name}</span>
                    <Badge tone={d.status === 'active' ? 'ok' : 'warn'}>{PROP_LABEL[d.status] ?? d.status}</Badge>
                    <Badge tone={NS_TONE[d.nameservers.propagation] ?? 'default'}>NS {NS_LABEL[d.nameservers.propagation] ?? d.nameservers.propagation}</Badge>
                    <Badge tone={SSL_TONE[d.sslStatus] ?? 'default'}>SSL {SSL_LABEL[d.sslStatus] ?? d.sslStatus}</Badge>
                    <Badge tone={d.proxyMode === 'proxied' ? 'accent' : 'default'}>{d.proxyMode === 'proxied' ? L('Proxy روشن', 'Proxied') : L('فقط DNS', 'DNS only')}</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-fg3" dir="ltr">
                    <span>{d.accountName} · {d.provider}</span>
                    {d.origin.ip && <span>origin {d.origin.ip}:{d.origin.port ?? 443}</span>}
                    <span>{L('بررسی', 'checked')}: {d.nameservers.checkedAt ? ago(d.nameservers.checkedAt) : '—'}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" icon="eye" onClick={() => setDetailId(d.id)}>
                    {L('جزئیات', 'Details')}
                  </Button>
                  <Button variant="ghost" size="sm" icon="refresh" loading={busy === `dom-${d.id}`} onClick={async () => {
                    setBusy(`dom-${d.id}`);
                    try {
                      await post(`/api/admin/cdn/domains/${d.id}/refresh`);
                      toast.success(L('وضعیت تازه شد', 'Status refreshed'));
                    } catch (e) {
                      toast.error((e as Error).message);
                    } finally {
                      setBusy(null);
                      refreshAll();
                    }
                  }}>
                    {L('به‌روزرسانی', 'Refresh')}
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* ------------------------------------------------------- account modal */}
      <Modal
        open={accForm.open}
        onClose={() => setAccForm({ open: false, name: '', provider: 'cloudflare', token: '' })}
        title={accForm.id ? L('ویرایش حساب CDN', 'Edit CDN account') : L('افزودن حساب CDN', 'Add CDN account')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAccForm({ open: false, name: '', provider: 'cloudflare', token: '' })}>
              {L('انصراف', 'Cancel')}
            </Button>
            <Button loading={busy === 'account'} disabled={!accForm.name.trim() || (!accForm.id && accForm.token.trim().length < 8)} onClick={() => void saveAccount()}>
              {accForm.id ? L('ذخیره', 'Save') : L('تأیید و ذخیره', 'Verify & save')}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={L('نام دلخواه', 'Display name')}>
            <Input value={accForm.name} onChange={(e) => setAccForm({ ...accForm, name: e.target.value })} placeholder={L('مثلاً Cloudflare اصلی', 'e.g. Main Cloudflare')} />
          </Field>
          {!accForm.id && (
            <Field label={L('سرویس‌دهنده', 'Provider')}>
              <Select value={accForm.provider} onChange={(e) => setAccForm({ ...accForm, provider: e.target.value })}>
                {catalog.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field
            label={L('کلید API', 'API token')}
            hint={
              accForm.id
                ? L('خالی بگذار تا توکن فعلی تغییر نکند.', 'Leave empty to keep the current token.')
                : selectedProvider && (
                    <span>
                      {L(selectedProvider.tokenHint.fa, selectedProvider.tokenHint.en)}{' '}
                      <a className="text-accent underline" href={selectedProvider.docsUrl} target="_blank" rel="noreferrer">
                        {L('ساخت توکن', 'Create token')}
                      </a>
                    </span>
                  )
            }
          >
            <Input
              type="password"
              autoComplete="off"
              value={accForm.token}
              onChange={(e) => setAccForm({ ...accForm, token: e.target.value })}
              placeholder={accForm.id ? L('بدون تغییر', 'unchanged') : ''}
              dir="ltr"
            />
          </Field>
          <p className="text-[11px] leading-6 text-fg4">
            {L(
              'توکن با AES-256-GCM روی سرور رمز می‌شود و هیچ‌وقت در پاسخ API یا رابط کاربری برنمی‌گردد.',
              'The token is encrypted with AES-256-GCM on the server and is never returned by the API or the UI.'
            )}
          </p>
        </div>
      </Modal>

      {/* -------------------------------------------------------- zones modal */}
      <Modal open={!!importFor} onClose={() => setImportFor(null)} title={L('افزودن دامنه از سرویس‌دهنده', 'Add a domain from the provider')} wide>
        {zonesLoading ? (
          <Loading />
        ) : zones.length === 0 ? (
          <EmptyState icon="globe" title={L('دامنه‌ای در این حساب نیست', 'No zone in this account')} desc={L('ابتدا دامنه را در پنل سرویس‌دهنده اضافه کن.', 'Add the zone at the provider first.')} />
        ) : (
          <div className="space-y-2">
            {zones.map((z) => {
              const already = domains.some((d) => d.zoneId === z.id && d.accountId === importFor?.id);
              return (
                <div key={z.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft bg-s2/50 px-3 py-2">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium" dir="ltr">{z.name}</div>
                    <div className="font-mono text-[10.5px] text-fg4" dir="ltr">{z.nameservers.join(' · ') || '—'}</div>
                  </div>
                  <Button size="sm" disabled={already} loading={busy === `zone-${z.id}`} onClick={() => void importZone(z.id)}>
                    {already ? L('اضافه شده', 'Added') : L('افزودن', 'Add')}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      {detail && (
        <DomainDetail
          key={detail.id}
          domain={detail}
          readOnly={readOnly}
          caps={catalog.find((c) => c.id === detail.provider)?.capabilities}
          onClose={() => setDetailId(null)}
          onChanged={refreshAll}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------- detail view */

function DomainDetail({
  domain,
  readOnly,
  caps,
  onClose,
  onChanged
}: {
  domain: Domain;
  readOnly: boolean;
  caps?: ProviderCaps;
  onClose: () => void;
  onChanged: () => void;
}) {
  const toastRaw = useToast();
  const toast = { success: (m: string) => toastRaw(m, 'ok'), error: (m: string) => toastRaw(m, 'bad') };
  const confirm = useConfirm();
  const [tab, setTab] = useState<'ns' | 'dns' | 'origin'>('ns');
  const [records, setRecords] = useState<DnsRecord[] | null>(null);
  const [recError, setRecError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<NsCheck | null>(null);

  const loadRecords = useCallback(async () => {
    setRecError(null);
    try {
      const r = await get<{ items: DnsRecord[] }>(`/api/admin/cdn/domains/${domain.id}/records`);
      setRecords(r.items);
    } catch (e) {
      setRecords([]);
      setRecError((e as Error).message);
    }
  }, [domain.id]);

  useEffect(() => {
    if (tab === 'dns' && records === null) void loadRecords();
  }, [tab, records, loadRecords]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(L('کپی شد', 'Copied'));
    } catch {
      toast.error(L('کپی نشد', 'Copy failed'));
    }
  };

  async function runCheck() {
    setBusy('ns');
    try {
      const r = await post<{ check: NsCheck; domain: Domain }>(`/api/admin/cdn/domains/${domain.id}/check-ns`);
      setCheck(r.check);
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /* record editor */
  const [recForm, setRecForm] = useState<{ open: boolean; id?: string; type: string; name: string; content: string; ttl: number; proxied: boolean; priority: number | null }>({
    open: false,
    type: 'A',
    name: domain.name,
    content: '',
    ttl: 1,
    proxied: true,
    priority: null
  });

  async function saveRecord() {
    setBusy('rec');
    try {
      const body = { type: recForm.type, name: recForm.name, content: recForm.content, ttl: recForm.ttl, proxied: recForm.proxied, priority: recForm.priority };
      if (recForm.id) await api('PATCH', `/api/admin/cdn/domains/${domain.id}/records/${recForm.id}`, body);
      else await post(`/api/admin/cdn/domains/${domain.id}/records`, body);
      toast.success(L('رکورد ذخیره شد', 'Record saved'));
      setRecForm({ ...recForm, open: false });
      await loadRecords();
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function deleteRecord(r: DnsRecord) {
    if (!(await confirm({ title: L('حذف رکورد', 'Delete record'), message: `${r.type} ${r.name}`, danger: true }))) return;
    try {
      await del(`/api/admin/cdn/domains/${domain.id}/records/${r.id}`);
      toast.success(L('حذف شد', 'Deleted'));
      await loadRecords();
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function toggleProxy(r: DnsRecord) {
    try {
      await api('PATCH', `/api/admin/cdn/domains/${domain.id}/records/${r.id}/proxy`, { proxied: !r.proxied });
      await loadRecords();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  /* origin editor */
  const [oriForm, setOriForm] = useState({ host: domain.name, ip: '', port: 443, proto: 'https', proxy: true });

  async function addOrigin() {
    setBusy('origin');
    try {
      await post(`/api/admin/cdn/domains/${domain.id}/origins`, oriForm);
      toast.success(L('Origin ذخیره شد', 'Origin saved'));
      setOriForm({ ...oriForm, ip: '' });
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const expected = check?.expected ?? domain.nameservers.expected;
  const actual = check?.actual ?? domain.nameservers.actual;
  const propagation = check?.propagation ?? domain.nameservers.propagation;

  return (
    <Modal open onClose={onClose} title={domain.name} wide
      footer={<Button variant="ghost" onClick={onClose}>{L('بستن', 'Close')}</Button>}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={propagation === 'match' ? 'ok' : propagation === 'mismatch' ? 'bad' : 'warn'}>
            NS {NS_LABEL[propagation] ?? propagation}
          </Badge>
          <Badge tone={SSL_TONE[domain.sslStatus] ?? 'default'}>SSL {SSL_LABEL[domain.sslStatus] ?? domain.sslStatus}</Badge>
          <Badge tone="blue">{domain.provider}</Badge>
          <Badge tone={domain.proxyMode === 'proxied' ? 'accent' : 'default'}>{domain.proxyMode === 'proxied' ? 'Proxy' : 'DNS only'}</Badge>
          <span className="font-mono text-[10.5px] text-fg4" dir="ltr">zone {domain.zoneId}</span>
        </div>

        <div className="overflow-x-auto">
          <Tabs
            value={tab}
            onChange={setTab}
            items={[
              { value: 'ns', label: L('Nameserver', 'Nameserver') },
              { value: 'dns', label: L('رکوردهای DNS', 'DNS records') },
              { value: 'origin', label: L('Origin و دامنه', 'Origin & domain') }
            ]}
          />
        </div>

        {tab === 'ns' && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-line-soft bg-s2/50 p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-fg3">{L('NS موردنیاز سرویس‌دهنده', 'Required by the provider')}</div>
                {expected.length === 0 && <p className="text-[12px] text-fg4">{L('سرویس‌دهنده NS اختصاصی اعلام نکرده است.', 'The provider did not report dedicated nameservers.')}</p>}
                <div className="space-y-1">
                  {expected.map((ns) => (
                    <div key={ns} className="flex items-center justify-between gap-2 rounded-lg bg-field px-2.5 py-1.5">
                      <code className="truncate font-mono text-[11.5px]" dir="ltr">{ns}</code>
                      <button className="text-fg4 hover:text-accent" onClick={() => void copy(ns)} aria-label="copy" type="button">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
                      </button>
                    </div>
                  ))}
                </div>
                {expected.length > 0 && (
                  <Button variant="ghost" size="sm" className="mt-2" onClick={() => void copy(expected.join('\n'))}>
                    {L('کپی همه', 'Copy all')}
                  </Button>
                )}
              </div>

              <div className="rounded-xl border border-line-soft bg-s2/50 p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-fg3">{L('NS فعلی دامنه', 'Nameservers currently live')}</div>
                {actual.length === 0 && <p className="text-[12px] text-fg4">{L('هنوز پاسخی از DNS نیامده — «بررسی مجدد» را بزن.', 'No DNS answer yet — run the check again.')}</p>}
                <div className="space-y-1">
                  {actual.map((ns) => (
                    <div key={ns} className="rounded-lg bg-field px-2.5 py-1.5">
                      <code className="font-mono text-[11.5px]" dir="ltr">{ns}</code>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {check && (
              <div className="rounded-xl border border-line-soft bg-s2/40 p-3">
                <div className="mb-1 text-[11px] font-semibold text-fg3">{L('از دید هر Resolver', 'Seen by each resolver')}</div>
                <div className="space-y-1">
                  {check.perResolver.map((r) => (
                    <div key={r.label} className="flex flex-wrap items-center gap-2 font-mono text-[10.5px]" dir="ltr">
                      <span className="w-20 text-fg3">{r.label}</span>
                      {r.error ? <span className="text-bad">{r.error}</span> : <span className="text-fg2">{r.nameservers.join(', ') || '—'}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" icon="refresh" loading={busy === 'ns'} onClick={() => void runCheck()}>
                {L('بررسی مجدد NS', 'Check NS again')}
              </Button>
              <span className="text-[11px] text-fg4">
                {L('آخرین بررسی', 'Last check')}: {ago(check?.checkedAt ?? domain.nameservers.checkedAt ?? 0) || '—'}
              </span>
            </div>

            <div className="rounded-xl border border-line-soft bg-s2/30 p-3 text-[11.5px] leading-7 text-fg3">
              <div className="mb-1 font-semibold text-fg2">{L('تغییر NS از پنل ثبت‌کننده انجام می‌شود', 'Nameservers change at the registrar')}</div>
              {L(
                'پنل CDN نمی‌تواند NS دامنه را عوض کند؛ این کار فقط از پنل ثبت‌کننده (Registrar) یا پنل DNS والد انجام می‌شود. مراحل: ۱) وارد پنل ثبت‌کننده شو. ۲) دامنه → Nameservers / DNS. ۳) NSهای فعلی را با NSهای بالا جایگزین کن. ۴) ذخیره کن و تا ۲۴ ساعت (معمولاً ۱–۲ ساعت) صبر کن. ۵) اینجا «بررسی مجدد NS» را بزن.',
                'A CDN panel cannot change a domain’s nameservers; only the registrar (or the parent DNS provider) can. Steps: 1) open the registrar. 2) Domain → Nameservers / DNS. 3) replace the current NS with the ones above. 4) save and wait up to 24h (usually 1–2h). 5) press “Check NS again”.'
              )}
            </div>
          </div>
        )}

        {tab === 'dns' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11.5px] text-fg3">
                {L('رکوردها مستقیم از API سرویس‌دهنده خوانده و نوشته می‌شوند.', 'Records are read from and written to the provider API directly.')}
              </p>
              <Button size="sm" icon="plus" disabled={readOnly} onClick={() => setRecForm({ open: true, type: 'A', name: domain.name, content: '', ttl: 1, proxied: true, priority: null })}>
                {L('رکورد جدید', 'New record')}
              </Button>
            </div>

            <ErrorBanner error={recError} onRetry={() => void loadRecords()} />
            {records === null && <Loading />}
            {records?.length === 0 && !recError && <EmptyState icon="config" title={L('رکوردی نیست', 'No record')} />}

            {!!records?.length && (
              <div className="overflow-x-auto rounded-xl border border-line-soft">
                <table className="tbl min-w-[560px]">
                  <thead>
                    <tr>
                      <th>{L('نوع', 'Type')}</th>
                      <th>{L('نام', 'Name')}</th>
                      <th>{L('مقدار', 'Content')}</th>
                      <th>TTL</th>
                      <th>Proxy</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {records.map((r) => (
                      <tr key={r.id}>
                        <td><Badge tone="blue">{r.type}</Badge></td>
                        <td className="font-mono text-[11.5px]" dir="ltr">{r.name}</td>
                        <td className="max-w-[240px] truncate font-mono text-[11.5px]" dir="ltr" title={r.content}>{r.content}</td>
                        <td className="font-mono text-[11px] text-fg3">{r.ttl === 1 ? 'auto' : r.ttl}</td>
                        <td>
                          {caps?.proxyToggle && (r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME') ? (
                            <Toggle checked={r.proxied} onChange={() => void toggleProxy(r)} disabled={readOnly} />
                          ) : (
                            <span className="text-[11px] text-fg4">—</span>
                          )}
                        </td>
                        <td>
                          <div className="flex items-center gap-1">
                            <Button variant="ghost" size="sm" icon="edit" disabled={readOnly}
                              onClick={() => setRecForm({ open: true, id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: r.proxied, priority: r.priority })}>
                              {L('ویرایش', 'Edit')}
                            </Button>
                            <Button variant="ghost" size="sm" icon="trash" disabled={readOnly} onClick={() => void deleteRecord(r)}>
                              {L('حذف', 'Delete')}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'origin' && (
          <div className="space-y-3">
            <div className="rounded-xl border border-line-soft">
              {domain.origins.length === 0 ? (
                <div className="p-4 text-[12px] text-fg4">{L('Origin ثبت نشده است.', 'No origin configured.')}</div>
              ) : (
                domain.origins.map((o) => (
                  <div key={o.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-3 py-2 last:border-0">
                    <div className="min-w-0">
                      <div className="font-mono text-[12px]" dir="ltr">{o.host} → {o.ip}:{o.port}</div>
                      <div className="text-[10.5px] text-fg4">{o.proto.toUpperCase()} · {o.proxy ? L('پروکسی‌شده', 'proxied') : L('مستقیم', 'direct')}</div>
                    </div>
                    <Button variant="ghost" size="sm" icon="trash" disabled={readOnly} onClick={async () => {
                      try {
                        await del(`/api/admin/cdn/domains/${domain.id}/origins/${o.id}`);
                        onChanged();
                      } catch (e) {
                        toast.error((e as Error).message);
                      }
                    }}>
                      {L('حذف', 'Delete')}
                    </Button>
                  </div>
                ))
              )}
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <Field label={L('زیردامنه', 'Hostname')}>
                <Input dir="ltr" value={oriForm.host} onChange={(e) => setOriForm({ ...oriForm, host: e.target.value })} />
              </Field>
              <Field label={L('IP سرور مبدأ', 'Origin IP')}>
                <Input dir="ltr" value={oriForm.ip} onChange={(e) => setOriForm({ ...oriForm, ip: e.target.value })} placeholder="203.0.113.10" />
              </Field>
              <Field label={L('پورت', 'Port')}>
                <Input dir="ltr" type="number" value={oriForm.port} onChange={(e) => setOriForm({ ...oriForm, port: Number(e.target.value) })} />
              </Field>
              <Field label={L('پروتکل', 'Protocol')}>
                <Select value={oriForm.proto} onChange={(e) => setOriForm({ ...oriForm, proto: e.target.value })}>
                  <option value="https">HTTPS</option>
                  <option value="http">HTTP</option>
                </Select>
              </Field>
            </div>
            <div className="flex items-center gap-3">
              <Toggle checked={oriForm.proxy} onChange={(v) => setOriForm({ ...oriForm, proxy: v })} label={L('پشت CDN (Proxy)', 'Behind CDN (proxy)')} />
              <Button size="sm" icon="plus" loading={busy === 'origin'} disabled={readOnly || !oriForm.ip.trim()} onClick={() => void addOrigin()}>
                {L('افزودن Origin', 'Add origin')}
              </Button>
            </div>

            <div className="rounded-xl border border-line-soft bg-s2/30 p-3 text-[11.5px] leading-7 text-fg3">
              {L(
                'CDN فقط ترافیک HTTP/HTTPS همین دامنه را عبور می‌دهد. کانفیگ‌های VLESS/VMess/Trojan/Shadowsocks/WireGuard/OpenVPN از این مسیر عبور نمی‌کنند مگر آن‌که پروتکل و Transport واقعاً توسط همان سرویس‌دهنده پشتیبانی شود.',
                'A CDN only proxies HTTP/HTTPS for this domain. VLESS/VMess/Trojan/Shadowsocks/WireGuard/OpenVPN traffic does not pass through it unless that provider and transport genuinely support it.'
              )}
            </div>
          </div>
        )}
      </div>

      {/* record modal */}
      <Modal
        open={recForm.open}
        onClose={() => setRecForm({ ...recForm, open: false })}
        title={recForm.id ? L('ویرایش رکورد', 'Edit record') : L('رکورد جدید', 'New record')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRecForm({ ...recForm, open: false })}>{L('انصراف', 'Cancel')}</Button>
            <Button loading={busy === 'rec'} disabled={!recForm.name.trim() || !recForm.content.trim()} onClick={() => void saveRecord()}>
              {L('ذخیره', 'Save')}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={L('نوع', 'Type')}>
              <Select value={recForm.type} onChange={(e) => setRecForm({ ...recForm, type: e.target.value })}>
                {(caps?.recordTypes ?? ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV']).map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </Select>
            </Field>
            <Field label="TTL" hint={L('۱ = خودکار سرویس‌دهنده', '1 = provider auto')}>
              <Input dir="ltr" type="number" value={recForm.ttl} onChange={(e) => setRecForm({ ...recForm, ttl: Number(e.target.value) })} />
            </Field>
          </div>
          <Field label={L('نام', 'Name')} hint={L('نام کامل، مثل www.example.com', 'Full name, e.g. www.example.com')}>
            <Input dir="ltr" value={recForm.name} onChange={(e) => setRecForm({ ...recForm, name: e.target.value })} />
          </Field>
          <Field
            label={L('مقدار', 'Content')}
            hint={recForm.type === 'SRV' ? L('قالب: priority weight port target', 'Format: priority weight port target') : undefined}
          >
            <Input dir="ltr" value={recForm.content} onChange={(e) => setRecForm({ ...recForm, content: e.target.value })} />
          </Field>
          {(recForm.type === 'MX' || recForm.type === 'SRV') && (
            <Field label={L('اولویت', 'Priority')}>
              <Input dir="ltr" type="number" value={recForm.priority ?? 10} onChange={(e) => setRecForm({ ...recForm, priority: Number(e.target.value) })} />
            </Field>
          )}
          {caps?.proxyToggle && (recForm.type === 'A' || recForm.type === 'AAAA' || recForm.type === 'CNAME') && (
            <Toggle checked={recForm.proxied} onChange={(v) => setRecForm({ ...recForm, proxied: v })} label={L('پشت CDN (Proxy)', 'Behind CDN (proxy)')} />
          )}
        </div>
      </Modal>
    </Modal>
  );
}
