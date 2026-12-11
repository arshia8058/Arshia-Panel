import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';

const sent: Array<{ token: string; chat_id: number; text: string }> = [];
const queues: Record<string, any[]> = {};
let server: http.Server;
let t: Awaited<ReturnType<typeof makeApp>>;
const TOKEN_A = '111111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TOKEN_B = '222222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url || '');
      const reply = (result: unknown, ok = true) => res.end(JSON.stringify(ok ? { ok, result } : { ok, description: result }));
      if (!m) return reply('bad path', false);
      const token = m[1];
      if (token !== TOKEN_A && token !== TOKEN_B) return reply('Unauthorized', false);
      const b = body ? JSON.parse(body) : {};
      if (m[2] === 'getMe') return reply({ id: token === TOKEN_A ? 1 : 2, username: token === TOKEN_A ? 'bot_a' : 'bot_b' });
      if (m[2] === 'sendMessage') {
        sent.push({ token, chat_id: b.chat_id, text: b.text });
        return reply({ message_id: sent.length });
      }
      if (m[2] === 'getUpdates') {
        const q = queues[token] || [];
        const out = q.filter((u) => u.update_id >= (b.offset || 0));
        queues[token] = [];
        if (out.length) return reply(out);
        return void setTimeout(() => reply([]), 100);
      }
      if (m[2] === 'setWebhook' || m[2] === 'deleteWebhook') return reply(true);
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

const waitFor = async (fn: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe('Operator Telegram bots', () => {
  let opA: number, opB: number;
  let cookie: string;

  it('creates two operators', async () => {
    cookie = await login(t.app);
    const call = api(t.app, cookie);
    const a = await call('POST', '/api/admin/operators', { username: 'opA', password: 'OpAPass-123', quotaGb: 5 });
    const b = await call('POST', '/api/admin/operators', { username: 'opB', password: 'OpBPass-123', quotaGb: 5 });
    opA = a.json.item.id;
    opB = b.json.item.id;
    expect(opA).toBeTruthy();
    expect(opB).toBeTruthy();
  });

  it('connects bot A and bot B independently', async () => {
    const call = api(t.app, cookie);
    const ra = await call('PUT', `/api/admin/operators/${opA}/telegram`, { token: TOKEN_A, adminChatIds: [100], enabled: true });
    const rb = await call('PUT', `/api/admin/operators/${opB}/telegram`, { token: TOKEN_B, adminChatIds: [200], enabled: true });
    expect(ra.json.botUsername).toBe('bot_a');
    expect(rb.json.botUsername).toBe('bot_b');
    // token not leaked
    expect(ra.body).not.toContain('AAAA');
    const rowA = t.ctx.db.prepare('SELECT bot_token_enc FROM operator_telegram_bots WHERE admin_id = ?').get(opA) as any;
    expect(rowA.bot_token_enc).not.toContain('AAAA');
  });

  it('isolates data between bots', async () => {
    const call = api(t.app, cookie);
    // create via operator sessions below
    // Login as opA
    const cookieA = await login(t.app, 'opA', 'OpAPass-123');
    const callA = api(t.app, cookieA);
    await callA('POST', '/api/admin/users', { username: 'userA', quotaGb: 1 });
    const cookieB = await login(t.app, 'opB', 'OpBPass-123');
    const callB = api(t.app, cookieB);
    await callB('POST', '/api/admin/users', { username: 'userB', quotaGb: 1 });

    queues[TOKEN_A] = [{ update_id: 1, message: { chat: { id: 100 }, text: '/users' } }];
    queues[TOKEN_B] = [{ update_id: 1, message: { chat: { id: 200 }, text: '/users' } }];
    await waitFor(() => sent.filter((s) => s.token === TOKEN_A).length >= 1 && sent.filter((s) => s.token === TOKEN_B).length >= 1);
    const msgA = sent.find((s) => s.token === TOKEN_A && s.chat_id === 100);
    const msgB = sent.find((s) => s.token === TOKEN_B && s.chat_id === 200);
    expect(msgA?.text).toContain('Users: 1');
    expect(msgB?.text).toContain('Users: 1');

    // bot A cannot see userB
    queues[TOKEN_A] = [{ update_id: 2, message: { chat: { id: 100 }, text: '/user userB' } }];
    const before = sent.length;
    await waitFor(() => sent.length > before);
    const reply = sent[sent.length - 1];
    expect(reply.token).toBe(TOKEN_A);
    expect(reply.text).toContain('User not found');
  });

  it('disconnects bot A without affecting bot B', async () => {
    const call = api(t.app, cookie);
    await call('POST', `/api/admin/operators/${opA}/telegram/disconnect`, {});
    const cfgA = (await call('GET', `/api/admin/operators/${opA}/telegram`)).json;
    const cfgB = (await call('GET', `/api/admin/operators/${opB}/telegram`)).json;
    expect(cfgA.hasToken).toBe(false);
    expect(cfgB.hasToken).toBe(true);
  });

  it('rejects fake webhook', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/telegram/operator-webhook/' + 'f'.repeat(32), headers: { 'content-type': 'application/json' }, payload: { update_id: 1 } });
    expect(res.statusCode).toBe(403);
  });
});
