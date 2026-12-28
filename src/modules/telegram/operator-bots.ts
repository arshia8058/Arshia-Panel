import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import type { LogService } from '../../services/logging.js';
import type { ActivityService } from '../../services/activity.js';
import type { PanelCore } from '../../services/core.js';
import type { OperatorService } from '../../services/operators.js';
import type { AppContext } from '../../context.js';
import { redact } from '../../services/logging.js';
import { jsonArray, jsonObject } from '../../utils/json.js';
import crypto from 'node:crypto';

export interface OperatorBotConfig {
  enabled: boolean;
  botUsername: string | null;
  adminChatIds: number[];
  alerts: { expiry: boolean; quota: boolean; health: boolean; errors: boolean; dailyReport: boolean };
  lastError: string | null;
  lastOkAt: number | null;
  hasToken: boolean;
  webhookActive: boolean;
}

const DEFAULT_ALERTS = { expiry: true, quota: true, health: true, errors: true, dailyReport: false };
const fmtBytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);

interface BotRuntime {
  adminId: number;
  running: boolean;
  abort: AbortController | null;
  processed: Set<number>;
}

export class OperatorBotManager {
  private readonly runtimes = new Map<number, BotRuntime>();
  private apiBase = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

  constructor(
    private readonly db: DB,
    private readonly box: SecretBox,
    private readonly logs: LogService,
    private readonly activity: ActivityService,
    private readonly core: PanelCore,
    private readonly operators: OperatorService,
    private readonly publicUrl: { value?: { origin?: string } | null; savedOrigin?: string | null } | null
  ) {}

  private row(adminId: number): any {
    let r = this.db.prepare('SELECT * FROM operator_telegram_bots WHERE admin_id = ?').get(adminId);
    if (!r) {
      const now = Date.now();
      this.db.prepare('INSERT OR IGNORE INTO operator_telegram_bots(admin_id, created_at, updated_at) VALUES (?, ?, ?)').run(adminId, now, now);
      r = this.db.prepare('SELECT * FROM operator_telegram_bots WHERE admin_id = ?').get(adminId);
    }
    return r;
  }

  private isHttps(): boolean {
    const o = this.publicUrl?.value?.origin || this.publicUrl?.savedOrigin;
    return !!o && String(o).startsWith('https://');
  }

  config(adminId: number): OperatorBotConfig {
    const r = this.row(adminId);
    return {
      enabled: !!r.enabled,
      botUsername: r.bot_username ?? null,
      adminChatIds: jsonArray<number>(r.admin_chat_ids),
      alerts: { ...DEFAULT_ALERTS, ...jsonObject<Partial<OperatorBotConfig['alerts']>>(r.alerts, {}) },
      lastError: r.last_error ?? null,
      lastOkAt: r.last_ok_at ?? null,
      hasToken: !!r.bot_token_enc,
      webhookActive: !!r.webhook_secret && !!r.bot_token_enc && this.isHttps()
    };
  }

  private token(adminId: number): string | null {
    const r = this.row(adminId);
    return r.bot_token_enc ? this.box.decrypt(r.bot_token_enc) : null;
  }

  async call(adminId: number, method: string, body: Record<string, unknown> = {}, token?: string | null, signal?: AbortSignal): Promise<any> {
    const t = token ?? this.token(adminId);
    if (!t) throw new Error('bot token not set');
    const res = await fetch(`${this.apiBase}/bot${t}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    const data: any = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
    return data.result;
  }

  async save(adminId: number, patch: { token?: string | null; enabled?: boolean; adminChatIds?: number[]; alerts?: Partial<OperatorBotConfig['alerts']> }): Promise<OperatorBotConfig> {
    const r = this.row(adminId);
    const now = Date.now();
    if (patch.token) {
      const me = await this.call(adminId, 'getMe', {}, patch.token);
      let secret = r.webhook_secret;
      if (!secret) secret = crypto.randomBytes(24).toString('base64url');
      let secToken = r.secret_token;
      if (!secToken) secToken = crypto.randomBytes(24).toString('base64url');
      this.db.prepare('UPDATE operator_telegram_bots SET bot_token_enc = ?, bot_username = ?, webhook_secret = ?, secret_token = ?, last_update_id = 0, last_error = NULL, updated_at = ? WHERE admin_id = ?')
        .run(this.box.encrypt(patch.token), me.username ?? null, secret, secToken, now, adminId);
    } else if (patch.token === null) {
      await this.stopBot(adminId);
      // best-effort delete webhook
      const t = this.token(adminId);
      if (t) await this.call(adminId, 'deleteWebhook', { drop_pending_updates: false }, t).catch(() => undefined);
      this.db.prepare('UPDATE operator_telegram_bots SET bot_token_enc = NULL, bot_username = NULL, enabled = 0, webhook_secret = NULL, secret_token = NULL, last_error = NULL, updated_at = ? WHERE admin_id = ?').run(now, adminId);
    }
    if (patch.adminChatIds) this.db.prepare('UPDATE operator_telegram_bots SET admin_chat_ids = ?, updated_at = ? WHERE admin_id = ?').run(JSON.stringify(patch.adminChatIds), now, adminId);
    if (patch.alerts) {
      const cur = this.config(adminId).alerts;
      this.db.prepare('UPDATE operator_telegram_bots SET alerts = ?, updated_at = ? WHERE admin_id = ?').run(JSON.stringify({ ...cur, ...patch.alerts }), now, adminId);
    }
    if (patch.enabled !== undefined) {
      const hasToken = this.config(adminId).hasToken || !!patch.token;
      const en = patch.enabled && hasToken ? 1 : 0;
      this.db.prepare('UPDATE operator_telegram_bots SET enabled = ?, updated_at = ? WHERE admin_id = ?').run(en, now, adminId);
    }
    this.db.flush();
    // start/stop runtime
    const cfg = this.config(adminId);
    if (cfg.enabled && cfg.hasToken) await this.startBot(adminId);
    else await this.stopBot(adminId);
    return cfg;
  }

  async disconnect(adminId: number): Promise<void> {
    await this.save(adminId, { token: null });
  }

  async setEnabled(adminId: number, enabled: boolean): Promise<OperatorBotConfig> {
    return this.save(adminId, { enabled });
  }

  async test(adminId: number): Promise<{ results: Array<{ chatId: number; ok: boolean; error?: string }> }> {
    const c = this.config(adminId);
    if (!c.hasToken || !c.adminChatIds.length) throw new Error('set a token and at least one admin chat id first');
    const results: Array<{ chatId: number; ok: boolean; error?: string }> = [];
    for (const id of c.adminChatIds) {
      try {
        await this.call(adminId, 'sendMessage', { chat_id: id, text: `✅ Arshia-Panel operator bot test (${new Date().toISOString()})` });
        results.push({ chatId: id, ok: true });
      } catch (e) {
        results.push({ chatId: id, ok: false, error: (e as Error).message });
      }
    }
    return { results };
  }

  async startBot(adminId: number) {
    const rt = this.runtimes.get(adminId) ?? { adminId, running: false, abort: null, processed: new Set() };
    if (rt.running) return;
    // webhook mode
    if (this.isHttps()) {
      const r = this.row(adminId);
      const token = this.token(adminId);
      const origin = this.publicUrl?.value?.origin || this.publicUrl?.savedOrigin;
      const url = `${origin}/api/telegram/operator-webhook/${r.webhook_secret}`;
      try {
        await this.call(adminId, 'setWebhook', { url, secret_token: r.secret_token, allowed_updates: ['message'], drop_pending_updates: false }, token);
        this.db.prepare('UPDATE operator_telegram_bots SET last_error = NULL, last_ok_at = ? WHERE admin_id = ?').run(Date.now(), adminId);
        this.db.flush();
      } catch (e) {
        const msg = redact((e as Error).message).slice(0, 300);
        this.db.prepare('UPDATE operator_telegram_bots SET last_error = ? WHERE admin_id = ?').run(msg, adminId);
        this.db.flush();
      }
      rt.running = true; // webhook deliveries handled by route
      this.runtimes.set(adminId, rt);
      return;
    }
    // polling mode
    rt.running = true;
    rt.abort = null;
    this.runtimes.set(adminId, rt);
    void this.loop(adminId, rt).catch((e) => this.logs.event('warn', 'telegram', `operator bot loop ended: ${redact((e as Error).message).slice(0, 300)}`));
  }

  async stopBot(adminId: number) {
    const rt = this.runtimes.get(adminId);
    if (rt) {
      rt.running = false;
      rt.abort?.abort();
    }
    this.runtimes.delete(adminId);
  }

  private async loop(adminId: number, rt: BotRuntime) {
    let backoff = 2000;
    while (rt.running) {
      rt.abort = new AbortController();
      try {
        const token = this.token(adminId);
        if (!token) break;
        const offset = (this.row(adminId).last_update_id ?? 0) + 1;
        const updates = await this.call(adminId, 'getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, token, rt.abort.signal);
        this.db.prepare('UPDATE operator_telegram_bots SET last_ok_at = ?, last_error = NULL WHERE admin_id = ?').run(Date.now(), adminId);
        backoff = 2000;
        for (const u of updates ?? []) {
          await this.handleUpdate(adminId, u, rt);
        }
      } catch (e) {
        if (!rt.running) break;
        const msg = redact((e as Error).message).slice(0, 300);
        this.db.prepare('UPDATE operator_telegram_bots SET last_error = ? WHERE admin_id = ?').run(msg, adminId);
        this.db.flush();
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60000);
      }
    }
  }

  async handleUpdate(adminId: number, update: any, rt?: BotRuntime) {
    if (!update || typeof update.update_id !== 'number') return;
    const row = this.row(adminId);
    if (update.update_id <= (row.last_update_id ?? 0)) return; // dedup
    const r = rt ?? this.runtimes.get(adminId) ?? { adminId, running: true, abort: null, processed: new Set() };
    if (r.processed.has(update.update_id)) return;
    r.processed.add(update.update_id);
    if (r.processed.size > 1000) {
      const first = r.processed.values().next().value as number | undefined;
      if (first !== undefined) r.processed.delete(first);
    }
    this.db.prepare('UPDATE operator_telegram_bots SET last_update_id = ? WHERE admin_id = ?').run(update.update_id, adminId);
    this.db.flush();
    if (update.message?.text) {
      await this.onMessage(adminId, update.message).catch((e) => this.logs.event('warn', 'telegram', `operator bot command failed: ${(e as Error).message}`));
    }
  }

  async handleWebhook(secret: string, secretTokenHeader: string | undefined, update: any): Promise<boolean> {
    const r = this.db.prepare('SELECT * FROM operator_telegram_bots WHERE webhook_secret = ?').get(secret) as any;
    if (!r) return false;
    if (!r.secret_token || secretTokenHeader !== r.secret_token) return false;
    if (!r.enabled || !r.bot_token_enc) return false;
    await this.handleUpdate(r.admin_id, update);
    return true;
  }

  private async onMessage(adminId: number, m: any) {
    const chatId: number = m.chat?.id;
    const text: string = String(m.text || '').trim();
    const [cmdRaw, ...args] = text.split(/\s+/);
    const cmd = cmdRaw.split('@')[0].toLowerCase();
    const c = this.config(adminId);
    const reply = (t: string) => this.call(adminId, 'sendMessage', { chat_id: chatId, text: t.slice(0, 4000), disable_web_page_preview: true });
    if (!c.adminChatIds.includes(chatId)) {
      if (cmd === '/start' || cmd === '/id') await reply(`Operator bot.\nYour chat id: ${chatId}\nAsk the panel owner to add it.`);
      return;
    }
    const users = this.core.users;
    const owned = (u: any) => !!u && (users.get(u.id)?.createdBy === adminId);
    const find = (name?: string) => {
      const u = name ? users.getByUsername(name) : null;
      if (!u || u.createdBy !== adminId) return null;
      return u;
    };
    switch (cmd) {
      case '/start':
      case '/help':
        return reply('Commands:\n/status — service status\n/users — user counts\n/user <name>\n/suspend <name>\n/activate <name>\n/renew <name> <days>\n/resetusage <name>\n/credit — credit status\n/id');
      case '/status': {
        const lines = this.core.protocolStatus().map((p: any) => `${p.name}: ${p.text?.en ?? p.text}`);
        return reply(`Xray: ${this.core.xray.state}\nMTProto: ${this.core.mtproto.health().detail}\n${lines.join('\n')}`);
      }
      case '/users': {
        const rows = users.statusRowsFor(adminId);
        const counts: Record<string, number> = { total: 0, active: 0, on_hold: 0, suspended: 0, expired: 0, limited: 0 };
        for (const u of rows) { counts.total++; counts[u.effectiveStatus] = (counts[u.effectiveStatus] ?? 0) + 1; }
        return reply(`Users: ${counts.total}\nActive: ${counts.active}\nOn hold: ${counts.on_hold}\nSuspended: ${counts.suspended}\nExpired: ${counts.expired}\nLimited: ${counts.limited}`);
      }
      case '/user': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        return reply(`${u.username}\nStatus: ${u.effectiveStatus}\nUsed: ${fmtBytes(u.used)}${u.quotaBytes ? ` / ${fmtBytes(u.quotaBytes)}` : ' (unlimited)'}\nExpires: ${u.expireAt ? new Date(u.expireAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never'}`);
      }
      case '/suspend':
      case '/activate': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        users.setStatus(u.id, cmd === '/suspend' ? 'suspended' : 'active');
        if (cmd === '/suspend') this.core.conns.revokeUser(u.id, 'user_disabled');
        await this.core.syncSudokuUser(users.get(u.id)!);
        this.activity.log('bot', `tg:${chatId}`, cmd === '/suspend' ? 'users.suspend' : 'users.reactivate', u.username);
        return reply(`${u.username}: ${cmd === '/suspend' ? 'suspended' : 'reactivated'}`);
      }
      case '/renew': {
        const u = find(args[0]);
        const days = Number(args[1]);
        if (!u || !Number.isInteger(days) || days <= 0 || days > 3650) return reply('Usage: /renew <name> <days>');
        this.db.transaction(() => {
          if (u.createdBy != null) this.operators.reserveRenewal(u.id);
          users.renew(u.id, days);
        })();
        this.db.flush();
        await this.core.syncSudokuUser(users.get(u.id)!);
        this.activity.log('bot', `tg:${chatId}`, 'users.renew', u.username);
        return reply(`${u.username}: +${days} days`);
      }
      case '/resetusage': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        users.resetTraffic(u.id);
        await this.core.syncSudokuUser(users.get(u.id)!);
        this.activity.log('bot', `tg:${chatId}`, 'users.reset_traffic', u.username);
        return reply(`${u.username}: usage reset`);
      }
      case '/credit': {
        const cr = this.operators.credit(adminId);
        return reply(`Credit: total ${fmtBytes(cr.total)} reserved ${fmtBytes(cr.reserved)} consumed ${fmtBytes(cr.consumed)} free ${fmtBytes(cr.free)}`);
      }
      case '/id':
        return reply(`Your chat id: ${chatId}`);
      default:
        return reply('Unknown command. /help');
    }
  }

  ownerList(): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT a.id, a.username, a.disabled FROM admins a WHERE a.role = ? ORDER BY a.id').all('operator') as any[];
    return rows.map((a) => {
      const cfg = this.config(a.id);
      return { adminId: a.id, username: a.username, disabled: !!a.disabled, enabled: cfg.enabled, hasToken: cfg.hasToken, botUsername: cfg.botUsername, lastError: cfg.lastError, lastOkAt: cfg.lastOkAt, adminChatIds: cfg.adminChatIds };
    });
  }

  async startAll() {
    const rows = this.db.prepare('SELECT b.admin_id FROM operator_telegram_bots b JOIN admins a ON a.id = b.admin_id WHERE b.enabled = 1 AND b.bot_token_enc IS NOT NULL AND a.disabled = 0').all() as any[];
    for (const r of rows) {
      try { await this.startBot(r.admin_id); } catch (e) { this.logs.event('warn', 'telegram', `operator bot start failed: ${(e as Error).message}`); }
    }
  }

  async stopAll() {
    for (const id of [...this.runtimes.keys()]) await this.stopBot(id);
  }
}
