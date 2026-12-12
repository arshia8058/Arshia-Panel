import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

/** Telegram Bot API stand-in (the real api.telegram.org needs the owner's bot token). */
const sent: Array<{ chat_id: number; text: string }> = [];
let queue: any[] = [];
let server: http.Server;
let t: Awaited<ReturnType<typeof makeApp>>;
const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url || '');
      const reply = (result: unknown, ok = true) => res.end(JSON.stringify(ok ? { ok, result } : { ok, description: result }));
      if (!m || m[1] !== TOKEN) return reply('Unauthorized', false);
      const b = body ? JSON.parse(body) : {};
      if (m[2] === 'getMe') return reply({ id: 1, username: 'arshia_test_bot' });
      if (m[2] === 'sendMessage') {
        sent.push({ chat_id: b.chat_id, text: b.text });
        return reply({ message_id: sent.length });
      }
      if (m[2] === 'getUpdates') {
        const out = queue.filter((u) => u.update_id >= (b.offset || 0));
        queue = [];
        if (out.length) return reply(out);
        return void setTimeout(() => reply([]), 200);
      }
      reply('unknown method', false);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${(server.address() as any).port}`;
  t = await makeApp();
});
afterAll(async () => {
  await t.close();
  server.close();
  delete process.env.TELEGRAM_API_BASE;
});

const waitFor = async (fn: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe('Telegram bot', () => {
  it('rejects an invalid token, stores a valid one encrypted, answers only admin chats', async () => {
    const call = api(t.app, await login(t.app));
    expect((await call('PUT', '/api/admin/telegram', { token: '999999:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' })).status).toBe(400);
    const r = await call('PUT', '/api/admin/telegram', { token: TOKEN, adminChatIds: [42], enabled: true });
    expect(r.json.botUsername).toBe('arshia_test_bot');
    expect(r.body).not.toContain(TOKEN);
    const row = t.ctx.db.prepare('SELECT bot_token_enc FROM telegram_integrations').get() as any;
    expect(row.bot_token_enc).not.toContain('AAAAAAAA');
    await call('POST', '/api/admin/users', { username: 'botuser', quotaGb: 1 });
    queue.push({ update_id: 1, message: { chat: { id: 7 }, text: '/users' } }, { update_id: 2, message: { chat: { id: 42 }, text: '/users' } }, { update_id: 3, message: { chat: { id: 42 }, text: '/suspend botuser' } }, { update_id: 4, message: { chat: { id: 7 }, text: '/start' } });
    await waitFor(() => sent.length >= 3);
    expect(sent.find((s) => s.chat_id === 42 && s.text.includes('Users: 1'))).toBeTruthy();
    expect(sent.find((s) => s.chat_id === 7 && s.text.includes('Your chat id: 7'))).toBeTruthy();
    expect(sent.some((s) => s.chat_id === 7 && s.text.includes('Users:'))).toBe(false);
    await waitFor(() => t.ctx.core.users.getByUsername('botuser')!.effectiveStatus === 'suspended');
    const act = await call('GET', '/api/admin/activity?action=users.suspend');
    expect(act.json.items[0].actor).toBe('tg:42');
  });
  it('broadcasts notifications to admin chats', async () => {
    const before = sent.length;
    t.ctx.notifications.add('warn', 'user.expired', 'User x expired');
    await waitFor(() => sent.length > before);
    expect(sent[sent.length - 1]).toMatchObject({ chat_id: 42 });
  });
});
