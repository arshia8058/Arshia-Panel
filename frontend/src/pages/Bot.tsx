import { useState } from 'react';
import { useApi } from '../lib/hooks';
import { post, put } from '../lib/api';
import { Badge, Button, Card, Field, Input, Loading, PageHeader, Toggle, useToast } from '../components/ui';
import { L } from '../lib/i18n';
import { ago } from '../lib/format';
import type { Can } from '../App';

export function BotPage({ can }: { can: Can }) {
  const { data: c, reload, error } = useApi<any>(can('bot.manage') ? '/api/admin/telegram' : null);
  const [token, setToken] = useState('');
  const [chats, setChats] = useState<string | null>(null);
  const toast = useToast();
  if (!can('bot.manage')) return <div className="text-sm text-muted">{L('دسترسی ندارید', 'No permission')}</div>;
  if (!c) return error ? <div className="text-bad">{error}</div> : <Loading />;
  const save = async (body: any) => { try { await put('/api/admin/telegram', body); toast(L('ذخیره شد', 'Saved')); reload(); } catch (e) { toast((e as Error).message, 'bad'); } };
  return (
    <div className="space-y-4">
      <PageHeader eyebrow={L('پایش', 'Monitor')} title={L('ربات تلگرام', 'Telegram bot')} desc={L('هشدار انقضا، اتمام حجم، خرابی سرویس و دستورهای مدیریتی پایه. توکن رمزگذاری‌شده ذخیره می‌شود و فقط شناسه‌های چت مجاز می‌توانند فرمان بدهند. ربات با long-polling کار می‌کند و به پورت ورودی نیاز ندارد.', 'Expiry, quota and service alerts plus basic admin commands. The token is stored encrypted; only the listed chat IDs can run commands. Uses long polling (no inbound port needed).')} />
      <Card title={L('اتصال', 'Connection')}>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={c.hasToken ? 'ok' : 'default'}>{c.hasToken ? `@${c.botUsername}` : L('توکن تنظیم نشده', 'no token')}</Badge>
            <Toggle checked={c.enabled} disabled={!c.hasToken} onChange={(v) => save({ enabled: v })} label={L('فعال', 'Enabled')} />
            {c.lastOkAt && <span className="text-xs text-muted">{L('آخرین ارتباط موفق', 'last OK')} {ago(c.lastOkAt)}</span>}
          </div>
          {c.lastError && <div className="text-xs text-bad">{c.lastError}</div>}
          <Field label={L('توکن ربات (از @BotFather)', 'Bot token (from @BotFather)')} hint={L('با getMe واقعی اعتبارسنجی می‌شود.', 'Validated with a real getMe call.')}>
            <div className="flex gap-2"><Input className="ltr" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={c.hasToken ? '••••••••' : '123456:ABC…'} /><Button onClick={() => token && save({ token })}>{L('ذخیره', 'Save')}</Button>{c.hasToken && <Button variant="danger" onClick={() => save({ token: null })}>{L('حذف', 'Remove')}</Button>}</div>
          </Field>
          <Field label={L('شناسهٔ چت‌های مدیر (با کاما)', 'Admin chat IDs (comma separated)')} hint={L('در ربات /id را بفرستید تا شناسه را ببینید.', 'Send /id to the bot to see your chat id.')}>
            <div className="flex gap-2"><Input className="ltr" value={chats ?? c.adminChatIds.join(', ')} onChange={(e) => setChats(e.target.value)} /><Button onClick={() => save({ adminChatIds: (chats ?? '').split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x !== 0) })}>{L('ذخیره', 'Save')}</Button></div>
          </Field>
          <Button size="sm" icon="play" onClick={async () => { try { const r = await post<any>('/api/admin/telegram/test'); toast(r.results.map((x: any) => `${x.chatId}: ${x.ok ? 'OK' : x.error}`).join(' · ')); } catch (e) { toast((e as Error).message, 'bad'); } }}>{L('ارسال پیام آزمایشی', 'Send test message')}</Button>
        </div>
      </Card>
      <Card title={L('هشدارها', 'Alerts')}>
        <div className="grid gap-3 sm:grid-cols-2">
          {([['expiry', L('انقضای کاربران', 'User expiry')], ['quota', L('اتمام/۹۰٪ حجم', 'Quota 90% / reached')], ['health', L('خرابی سرویس', 'Service down')], ['errors', L('خطاها', 'Errors')]] as const).map(([k, label]) => <Toggle key={k} checked={c.alerts[k]} onChange={(v) => save({ alerts: { [k]: v } })} label={label} />)}
        </div>
      </Card>
      <Card title={L('دستورها', 'Commands')}>
        <pre className="ltr text-xs leading-6 text-muted">{'/status  /users  /user <name>\n/suspend <name>  /activate <name>\n/renew <name> <days>  /resetusage <name>\n/report  /id'}</pre>
      </Card>
    </div>
  );
}
