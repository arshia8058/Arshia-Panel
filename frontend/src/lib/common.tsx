import { useEffect, useState } from 'react';
import { post } from './api';
import { L } from './i18n';
import { Badge, Button, Modal, useToast } from '../components/ui';
import { copyText } from './format';

export const STATUS_LABEL: Record<string, [string, 'ok' | 'warn' | 'bad' | 'default' | 'accent' | 'blue']> = {
  fully_operational: [L('کاملاً عملیاتی', 'Fully Operational'), 'ok'],
  partially_supported: [L('پشتیبانی جزئی', 'Partially Supported'), 'warn'],
  configuration_only: [L('فقط پیکربندی', 'Configuration Only'), 'blue'],
  unsupported: [L('پشتیبانی‌نشده', 'Unsupported'), 'bad'],
  not_tested: [L('آزمایش‌نشده', 'Not Tested'), 'default'],
  service_offline: [L('سرویس خاموش', 'Service Offline'), 'bad']
};
export function StatusLabel({ label }: { label: string }) {
  const [t, tone] = STATUS_LABEL[label] ?? [label, 'default'];
  return <Badge tone={tone}>{t}</Badge>;
}

export const USER_STATUS: Record<string, [string, 'ok' | 'warn' | 'bad' | 'default' | 'blue']> = {
  active: [L('فعال', 'Active'), 'ok'],
  on_hold: [L('در انتظار اتصال', 'On hold'), 'blue'],
  suspended: [L('معلق', 'Suspended'), 'default'],
  expired: [L('منقضی', 'Expired'), 'bad'],
  limited: [L('اتمام حجم', 'Limited'), 'warn']
};
export function UserStatus({ s }: { s: string }) {
  const [t, tone] = USER_STATUS[s] ?? [s, 'default'];
  return <Badge tone={tone}>{t}</Badge>;
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const toast = useToast();
  return (
    <Button size="sm" variant="ghost" icon="copy" onClick={async () => toast((await copyText(text)) ? L('کپی شد', 'Copied') : L('کپی نشد', 'Copy failed'), 'ok')}>
      {label ?? L('کپی', 'Copy')}
    </Button>
  );
}

/** QR code rendered on the server (SVG), shown in a modal. */
export function QrButton({ text, title }: { text: string; title?: string }) {
  const [open, setOpen] = useState(false);
  const [svg, setSvg] = useState('');
  useEffect(() => {
    if (open && !svg) post<{ svg: string }>('/api/admin/qr', { text }).then((r) => setSvg(r.svg)).catch(() => setSvg(''));
  }, [open, svg, text]);
  return (
    <>
      <Button size="sm" variant="ghost" icon="qr" onClick={() => setOpen(true)}>
        QR
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={title ?? 'QR'}>
        <div className="mx-auto w-64 rounded-xl bg-white p-2 [&_svg]:h-auto [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />
        <div className="ltr mt-3 break-all text-center text-[11px] text-muted">{text.slice(0, 160)}{text.length > 160 ? '…' : ''}</div>
      </Modal>
    </>
  );
}

export const GB = 1024 ** 3;
