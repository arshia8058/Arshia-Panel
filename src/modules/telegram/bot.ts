import type { DB } from '../../db/database.js';
import type { SecretBox } from '../../security/crypto.js';
import type { LogService } from '../../services/logging.js';
import type { ActivityService } from '../../services/activity.js';
import type { PanelCore } from '../../services/core.js';
import { redact } from '../../services/logging.js';
import { jsonArray, jsonObject } from '../../utils/json.js';

export interface BotConfig {
  enabled: boolean;
  botUsername: string | null;
  adminChatIds: number[];
  alerts: { expiry: boolean; quota: boolean; health: boolean; errors: boolean; dailyReport: boolean };
  lastError: string | null;
  lastOkAt: number | null;
  hasToken: boolean;
}

const DEFAULT_ALERTS = { expiry: true, quota: true, health: true, errors: true, dailyReport: false };
const fmtBytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);

/**
 * Telegram admin bot via the Bot API (long polling, no webhook needed — works behind NAT / on shared hosts).
 * Only chats listed in adminChatIds may run commands. Tokens are stored encrypted and never logged.
 */
export class TelegramBot {
  private running = false;
  private abort: AbortController | null = null;
  private apiBase = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

  constructor(private readonly db: DB, private readonly box: SecretBox, private readonly logs: LogService, private readonly activity: ActivityService, private readonly core: PanelCore) {
    db.prepare('INSERT OR IGNORE INTO telegram_integrations(id) VALUES (1)').run();
  }

  private row(): any {
    return this.db.prepare('SELECT * FROM telegram_integrations WHERE id = 1').get();
  }

  config(): BotConfig {
    const r = this.row();
    return {
      enabled: !!r.enabled,
      botUsername: r.bot_username,
      adminChatIds: jsonArray<number>(r.admin_chat_ids),
      alerts: { ...DEFAULT_ALERTS, ...jsonObject<Partial<BotConfig['alerts']>>(r.alerts, {}) },
      lastError: r.last_error,
      lastOkAt: r.last_ok_at,
      hasToken: !!r.bot_token_enc
    };
  }

  private token(): string | null {
    const r = this.row();
    return r.bot_token_enc ? this.box.decrypt(r.bot_token_enc) : null;
  }

  async call(method: string, body: Record<string, unknown> = {}, token = this.token(), signal?: AbortSignal): Promise<any> {
    if (!token) throw new Error('bot token not set');
    const res = await fetch(`${this.apiBase}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    const data: any = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
    return data.result;
  }

  async save(patch: { token?: string | null; enabled?: boolean; adminChatIds?: number[]; alerts?: Partial<BotConfig['alerts']> }): Promise<BotConfig> {
    if (patch.token) {
      const me = await this.call('getMe', {}, patch.token); // validates the token for real
      this.db.prepare('UPDATE telegram_integrations SET bot_token_enc = ?, bot_username = ?, last_update_id = 0, last_error = NULL WHERE id = 1').run(this.box.encrypt(patch.token), me.username ?? null);
    } else if (patch.token === null) {
      this.db.prepare('UPDATE telegram_integrations SET bot_token_enc = NULL, bot_username = NULL, enabled = 0 WHERE id = 1').run();
    }
    if (patch.adminChatIds) this.db.prepare('UPDATE telegram_integrations SET admin_chat_ids = ? WHERE id = 1').run(JSON.stringify(patch.adminChatIds));
    if (patch.alerts) this.db.prepare('UPDATE telegram_integrations SET alerts = ? WHERE id = 1').run(JSON.stringify({ ...this.config().alerts, ...patch.alerts }));
    if (patch.enabled !== undefined) this.db.prepare('UPDATE telegram_integrations SET enabled = ? WHERE id = 1').run(patch.enabled && this.config().hasToken ? 1 : 0);
    await this.restart();
    return this.config();
  }

  async restart() {
    this.stop();
    if (this.config().enabled && this.token()) this.start();
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.loop().catch((e) => this.logs.event('warn', 'telegram', `bot loop ended: ${redact((e as Error).message).slice(0, 300)}`));
  }

  stop() {
    this.running = false;
    this.abort?.abort();
  }

  private async loop() {
    let backoff = 2000;
    while (this.running) {
      this.abort = new AbortController();
      try {
        const offset = this.row().last_update_id + 1;
        const updates = await this.call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, this.token(), this.abort.signal);
        this.db.prepare('UPDATE telegram_integrations SET last_ok_at = ?, last_error = NULL WHERE id = 1').run(Date.now());
        backoff = 2000;
        for (const u of updates) {
          this.db.prepare('UPDATE telegram_integrations SET last_update_id = ? WHERE id = 1').run(u.update_id);
          if (u.message?.text) await this.onMessage(u.message).catch((e) => this.logs.event('warn', 'telegram', `command failed: ${(e as Error).message}`));
        }
      } catch (e) {
        if (!this.running) break;
        const msg = redact((e as Error).message).slice(0, 300);
        this.db.prepare('UPDATE telegram_integrations SET last_error = ? WHERE id = 1').run(msg);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60000);
      }
    }
  }

  async send(chatId: number, text: string) {
    return this.call('sendMessage', { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true });
  }

  /** Sends an alert to every admin chat (used by the notification service). Never includes secrets. Returns true on success. */
  async broadcast(kind: string, text: string): Promise<boolean> {
    const c = this.config();
    if (!c.enabled || !c.hasToken) return false;
    const k = kind.startsWith('user.expir') ? 'expiry' : kind.startsWith('user.quota') || kind === 'user.limited' ? 'quota' : kind.startsWith('service') ? 'health' : kind.startsWith('error') ? 'errors' : null;
    if (k && !c.alerts[k as keyof BotConfig['alerts']]) return true; // skipped by config counts as success
    if (!c.adminChatIds.length) return true;
    let ok = false;
    for (const id of c.adminChatIds) {
      try { await this.send(id, redact(text)); ok = true; } catch { /* ignore */ }
    }
    return ok;
  }

  private async onMessage(m: any) {
    const chatId: number = m.chat?.id;
    const text: string = String(m.text || '').trim();
    const [cmdRaw, ...args] = text.split(/\s+/);
    const cmd = cmdRaw.split('@')[0].toLowerCase();
    const c = this.config();
    if (!c.adminChatIds.includes(chatId)) {
      if (cmd === '/start' || cmd === '/id') await this.send(chatId, `Arshia-Panel bot.\nYour chat id: ${chatId}\nAsk the panel owner to add it under Telegram Bot → Admin chat IDs.`);
      return;
    }
    const reply = (t: string) => this.send(chatId, t);
    const users = this.core.users;
    const find = (name?: string) => (name ? users.getByUsername(name) : null);
    const act = (action: string, target: string) => this.activity.log('bot', `tg:${chatId}`, action, target);
    switch (cmd) {
      case '/start':
      case '/help':
        return reply('Commands:\n/status — service status\n/users — user counts\n/user <name> — user details\n/suspend <name>\n/activate <name>\n/renew <name> <days>\n/resetusage <name>\n/report — traffic report');
      case '/status': {
        const lines = this.core.protocolStatus().map((p) => `${p.name}: ${p.text.en}`);
        return reply(`Xray: ${this.core.xray.state}\nMTProto: ${this.core.mtproto.health().detail}\n${lines.join('\n')}`);
      }
      case '/users': {
        const n = users.counts();
        return reply(`Users: ${n.total}\nActive: ${n.active}\nOn hold: ${n.on_hold}\nSuspended: ${n.suspended}\nExpired: ${n.expired}\nLimited: ${n.limited}\nOnline now: ${this.core.online.size}`);
      }
      case '/user': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        return reply(`${u.username}\nStatus: ${u.effectiveStatus}\nUsed: ${fmtBytes(u.used)}${u.quotaBytes ? ` / ${fmtBytes(u.quotaBytes)}` : ' (unlimited)'}\nExpires: ${u.expireAt ? new Date(u.expireAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never'}\nProtocols: ${u.allowedProtocols.join(', ')}`);
      }
      case '/suspend':
      case '/activate': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        users.setStatus(u.id, cmd === '/suspend' ? 'suspended' : 'active');
        if (cmd === '/suspend') this.core.conns.revokeUser(u.id, 'user_disabled');
        await this.core.syncSudokuUser(users.get(u.id)!);
        act(cmd === '/suspend' ? 'users.suspend' : 'users.reactivate', u.username);
        return reply(`${u.username}: ${cmd === '/suspend' ? 'suspended' : 'reactivated'}`);
      }
      case '/renew': {
        const u = find(args[0]);
        const days = Number(args[1]);
        if (!u || !Number.isInteger(days) || days <= 0 || days > 3650) return reply('Usage: /renew <name> <days>');
        // same rule as the panel: reviving an expired operator user reserves its quota again
        if (u.createdBy != null) {
          this.db.transaction(() => { this.core.operators.reserveRenewal(u.id); users.renew(u.id, days); })();
          this.db.flush();
        } else users.renew(u.id, days);
        await this.core.syncSudokuUser(users.get(u.id)!);
        act('users.renew', u.username);
        return reply(`${u.username}: +${days} days`);
      }
      case '/resetusage': {
        const u = find(args[0]);
        if (!u) return reply('User not found');
        users.resetTraffic(u.id);
        await this.core.syncSudokuUser(users.get(u.id)!);
        act('users.reset_traffic', u.username);
        return reply(`${u.username}: usage reset`);
      }
      case '/report': {
        const d = this.core.dashboard();
        return reply(`Last 30 days: ↑ ${fmtBytes(d.traffic30d.up)} ↓ ${fmtBytes(d.traffic30d.down)}\nLifetime: ${fmtBytes(d.lifetimeTraffic)}\nOnline: ${d.online.count}`);
      }
      default:
        return reply('Unknown command. /help');
    }
  }
}
