import { Card, PageHeader } from '../components/ui';
import { L } from '../lib/i18n';
import { UpdatePanel } from './UpdatePanel';
import type { Can } from '../App';

/** Standalone update page: check GitHub releases, install, upload a ZIP, roll back. */
export function UpdatePage({ can }: { can: Can }) {
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow={L('سیستم', 'System')}
        title={L('به‌روزرسانی', 'Update')}
        desc={L('بررسی نسخه‌های جدید، نصب با پشتیبان‌گیری خودکار، نصب از فایل ZIP و بازگشت به نسخهٔ قبل.', 'Check new releases, install with automatic backup, install from a ZIP file, and roll back.')}
      />
      {can('system.manage') ? (
        <UpdatePanel />
      ) : (
        <Card>
          <div className="text-sm text-muted">{L('برای مدیریت به‌روزرسانی دسترسی ندارید.', 'You do not have permission to manage updates.')}</div>
        </Card>
      )}
    </div>
  );
}
