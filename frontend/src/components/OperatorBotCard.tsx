import { useEffect, useState } from 'react';
import { useApi } from '../lib/hooks';
import { del, post, put } from '../lib/api';
import { Badge, Button, Card, Field, Input, Loading, useToast } from './ui';
import { L } from '../lib/i18n';
import { ago } from '../lib/format';

export function OperatorBotCard({ adminId, self }: { adminId?: number; self?: boolean }) {
  const base = self ? '/api/admin/my/telegram' : `/api/admin/operators/${adminId}/telegram`;
  const { data: c, reload, error } = useApi<any>(base);
  const [token, setToken] = useState('');
  const [chats, setChats] = useState<string | null>(null);
  const toast = useToast();
  useEffect(() => { setChats(null); }, [adminId]);
  if (error) return <div className="text-xs text-bad">{error}</div>;
  if (!c) return <Loading />;
  const save = async (body: any) => {
    try {
      const url = self ? '/api/admin/my/telegram' : `/api/admin/operators/${adminId}/telegram`;
      await put(url, body);
      toast(L('ذخیره شد', 'Saved'));
      setToken('');
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const disconnect = async () => {
    try {
      const url = self ? '/api/admin/my/telegram/disconnect' : `/api/admin/operators/${adminId}/telegram/disconnect`;
      await post(url, {});
      toast(L('قطع شد', 'Disconnected'));
      reload();
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const test = async () => {
    try {
      const url = self ? '/api/admin/my/telegram/test' : `/api/admin/operators/${adminId}/telegram/test`;
      const r: any = await post(url, {});
      toast((r.results || []).map((x: any) => `${x.chatId}: ${x.ok ? 'OK' : x.error}`).join(' · '));
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  return (
    <Card title={L('ربات تلگرام من', 'My Telegram bot')} bodyClass="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone={c.hasToken ? 'ok' : 'default'}>{c.hasToken ? `@${c.botUsername}` : L('توکن تنظیم نشده', 'no token')}</Badge>
        <span className="text-xs text-muted">{c.enabled ? L('فعال', 'enabled') : L('غیرفعال', 'disabled')}</span>
        {c.lastOkAt && <span className="text-xs text-muted">{L('آخرین ارتباط', 'last OK')} {ago(c.lastOkAt)}</span>}
      </div>
      {c.lastError && <div className="text-xs text-bad">{c.lastError}</div>}
      <Field label={L('توکن ربات', 'Bot token')}>
        <div className="flex gap-2">
          <Input className="ltr" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={c.hasToken ? '••••••••' : '123456:ABC…'} />
          <Button onClick={() => token && save({ token })} disabled={!token}>{L('اتصال', 'Connect')}</Button>
          {c.hasToken && <Button variant="danger" onClick={disconnect}>{L('قطع', 'Disconnect')}</Button>}
        </div>
      </Field>
      <Field label={L('شناسهٔ چت‌های مدیر (با کاما)', 'Admin chat IDs (comma)')}>
        <div className="flex gap-2">
          <Input className="ltr" value={chats ?? (c.adminChatIds || []).join(', ')} onChange={(e) => setChats(e.target.value)} />
          <Button onClick={() => save({ adminChatIds: (chats ?? '').split(',').map((x: string) => Number(x.trim())).filter((x: number) => Number.isInteger(x) && x !== 0) })}>{L('ذخیره', 'Save')}</Button>
        </div>
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => save({ enabled: !c.enabled })}>{c.enabled ? L('غیرفعال', 'Disable') : L('فعال', 'Enable')}</Button>
        {c.hasToken && <Button size="sm" variant="ghost" onClick={test}>{L('تست', 'Test')}</Button>}
      </div>
    </Card>
  );
}
