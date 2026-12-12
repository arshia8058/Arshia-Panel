import { useApi } from '../lib/hooks';
import { post } from '../lib/api';
import { Button, Card, EmptyState, Loading, PageHeader, useConfirm, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago, fa } from '../lib/format';
import { CopyButton, QrButton, UserStatus } from '../lib/common';
import type { Can } from '../App';

const FORMATS: Array<[string, string]> = [['', L('هوشمند (تشخیص اپ)', 'Smart (auto-detect)')], ['base64', 'Base64 (V2rayNG/V2rayN/Hiddify)'], ['clash', 'Clash Meta / FlClash'], ['singbox', 'sing-box'], ['xray', 'Xray JSON'], ['fragment', 'Xray + Fragment'], ['yaml', L('YAML سودوکو (mihomo)', 'Sudoku YAML (mihomo)')], ['plain', L('متن ساده', 'Plain links')]];

export function SubscriptionsPage({ can }: { can: Can }) {
  const { data, reload } = useApi<any>('/api/admin/subscriptions', { interval: 60_000 });
  const confirm = useConfirm();
  const toast = useToast();
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('مدیریت', 'Manage')} title={L('اشتراک‌ها', 'Subscriptions')} desc={L('هر کاربر یک لینک اختصاصی دارد. اپ از روی User-Agent تشخیص داده می‌شود؛ با ?format= قالب، با ?proto= پروتکل و با ?limit= تعداد را انتخاب کنید. هدر subscription-userinfo مصرف و انقضا را به اپ می‌دهد.', 'One private link per user. The client app is detected from its User-Agent; ?format= picks a format, ?proto= filters a protocol, ?limit= caps the count. The subscription-userinfo header gives apps usage and expiry.')} />
      {!data ? <Loading /> : !data.items.length ? <EmptyState title={L('کاربری نیست', 'No users')} /> : (
        <div className="space-y-3">
          {data.items.map((s: any) => (
            <Card key={s.id} bodyClass="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="ltr font-medium">{s.username}</span>
                <UserStatus s={s.effectiveStatus} />
                <span className="text-xs text-muted">{L('آخرین دریافت', 'Last fetch')}: {ago(s.lastAccessAt)} · {fa(s.accessCount)}×</span>
                {s.lastUserAgent && <span className="ltr truncate text-[11px] text-muted">{s.lastUserAgent}</span>}
                {can('subscriptions.manage') && <Button size="sm" variant="ghost" icon="refresh" className="ms-auto" onClick={async () => { if (await confirm({ title: L('لینک جدید', 'New link'), message: L('لینک فعلی باطل می‌شود.', 'The current link will stop working.'), danger: true })) { await post(`/api/admin/users/${s.id}/regenerate-token`); toast(L('لینک جدید ساخته شد', 'New link created')); reload(); } }}>{L('لینک جدید', 'Regenerate')}</Button>}
              </div>
              {s.urls.map((u: any) => (
                <div key={u.url} className="flex flex-wrap items-center gap-1">
                  <span className="text-[11px] text-muted">{u.name}</span>
                  {FORMATS.map(([f, label]) => {
                    const url = f ? `${u.url}?format=${f}` : u.url;
                    return <span key={f} className="inline-flex items-center rounded-lg border border-line ps-2 text-[11px]">{label}<CopyButton text={url} label="" /><QrButton text={url} title={`${s.username} · ${label}`} /></span>;
                  })}
                </div>
              ))}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
