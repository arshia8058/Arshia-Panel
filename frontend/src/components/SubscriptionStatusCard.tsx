import { useState } from 'react';
import { L } from '../lib/i18n';
import { bytes, fa } from '../lib/format';
import { Icon } from './icons';

export interface SubscriptionStatusCardData {
  username?: string;
  effectiveStatus?: string;
  status?: string;
  used?: number;
  usedUp?: number;
  usedDown?: number;
  quotaBytes?: number;
  expireAt?: number | null;
  remainingBytes?: number | null;
  remainingDays?: number | null;
  unlimitedVolume?: boolean;
  unlimitedTime?: boolean;
  expired?: boolean;
  configTypes?: string[];
  configs?: Array<{ protocol?: string; transport?: string; security?: string; variant?: string | null }>;
  onAction?: (action: string) => void;
}

function fmtVolume(n: number | null | undefined): string {
  if (n == null) return L('نامشخص', 'Unknown');
  return bytes(n);
}

function configTypeLabel(c: { protocol?: string; transport?: string; security?: string; variant?: string | null }): string {
  const proto = (c.protocol === 'mtproto' ? 'MTProto' : c.protocol === 'shadowsocks' ? 'Shadowsocks' : c.protocol === 'vmess' ? 'VMess' : (c.protocol || '').toUpperCase()) || L('نامشخص', 'Unknown');
  const transport = (c.variant || c.transport || '').toUpperCase() || L('نامشخص', 'Unknown');
  const security = c.security === 'none' ? L('بدون TLS', 'None') : c.security === 'tls' ? 'TLS' : c.security === 'reality' ? 'REALITY' : (c.security ? String(c.security).toUpperCase() : L('نامشخص', 'Unknown'));
  return `${proto} · ${transport} / ${security}`;
}

export function SubscriptionStatusCard({ data, onAction }: { data: SubscriptionStatusCardData; onAction?: (action: string) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const status = data.effectiveStatus || data.status || 'active';
  const quotaBytes = data.quotaBytes ?? 0;
  const used = data.used ?? (data.usedUp ?? 0) + (data.usedDown ?? 0);
  const remainingBytes = data.remainingBytes != null ? data.remainingBytes : (quotaBytes > 0 ? Math.max(0, quotaBytes - used) : null);
  const remainingDays = data.remainingDays != null ? data.remainingDays : (data.expireAt ? Math.max(0, Math.ceil((data.expireAt - Date.now()) / 86400000)) : null);
  const ended = data.expired || status === 'expired' || status === 'limited';
  const configTypes = (data.configTypes && data.configTypes.length ? data.configTypes : null) ||
    (data.configs ? [...new Set(data.configs.map(configTypeLabel))] : []);
  const typeLine = configTypes && configTypes.length ? configTypes.join(' · ') : L('نامشخص', 'Unknown');

  const volumeText = quotaBytes <= 0 || data.unlimitedVolume ? L('نامحدود', 'Unlimited') : fmtVolume(remainingBytes);
  const daysText = data.unlimitedTime || !data.expireAt ? L('نامحدود', 'Unlimited') : `${fa(remainingDays ?? 0)} ${L('روز', 'days')}`;

  return (
    <div className="relative overflow-hidden rounded-2xl border border-line/70 bg-panel/80 p-4 shadow-lg">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {ended ? (
            <div className="text-sm font-semibold text-bad">{L('پایان اشتراک', 'Subscription ended')}</div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <span className="text-muted">{L('باقی‌مانده', 'Remaining')}</span>
              <span className="ltr num">{volumeText}</span>
              <span className="text-muted">{L('و', 'and')}</span>
              <span className="ltr num">{daysText}</span>
            </div>
          )}
        </div>
        {onAction && (
          <div className="relative">
            <button
              type="button"
              aria-label={L('منو', 'Menu')}
              className="grid h-8 w-8 place-items-center rounded-lg text-muted transition hover:bg-panel2 hover:text-fg"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Icon name="dots" className="h-4 w-4" />
            </button>
            {menuOpen && (
              <div className="absolute end-0 top-9 z-20 min-w-[160px] rounded-xl border border-line bg-panel p-1 shadow-xl">
                <MenuItem label={L('کپی لینک اشتراک', 'Copy sub link')} onClick={() => { onAction('copy'); setMenuOpen(false); }} />
                <MenuItem label={L('تمدید', 'Renew')} onClick={() => { onAction('renew'); setMenuOpen(false); }} />
                <MenuItem label={L('صفر کردن مصرف', 'Reset usage')} onClick={() => { onAction('reset-traffic'); setMenuOpen(false); }} />
                <MenuItem label={L('لینک جدید', 'New link')} onClick={() => { onAction('regenerate-token'); setMenuOpen(false); }} />
              </div>
            )}
          </div>
        )}
      </div>
      <div className="mt-3 border-t border-line/60 pt-3 text-xs text-muted">
        <span className="ltr">{typeLine}</span>
      </div>
    </div>
  );
}

function MenuItem({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="block w-full rounded-lg px-3 py-2 text-start text-xs text-fg transition hover:bg-panel2">
      {label}
    </button>
  );
}
