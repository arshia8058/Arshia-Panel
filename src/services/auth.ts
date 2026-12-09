import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/database.js';
import type { SettingsService } from './settings.js';
import type { AppConfig } from '../config.js';
import type { LogService } from './logging.js';
import { hashPassword, verifyPassword, passwordProblems } from '../security/password.js';
import { randomToken, safeEqual, sha256 } from '../security/crypto.js';

export interface Admin {
  id: number;
  username: string;
  role: string;
  totpEnabled: boolean;
  disabled: boolean;
  createdAt: number;
  passwordChangedAt: number;
  lastLoginAt: number | null;
  /** Max configs this admin may create (owner sets it). -1 = unlimited. */
  configLimit: number;
  /** Configs currently counted against the limit (sum of config_count of the users this admin created). */
  configUsed: number;
}

export interface SessionInfo {
  admin: Admin;
  idHash: string;
  expiresAt: number;
}

export class AuthService {
  private setupToken: string | null = null;
  private dummyHash: string | null = null;

  constructor(private readonly db: DB, private readonly settings: SettingsService, private readonly config: AppConfig) {}

  hasAdmin(): boolean {
    const r = this.db.prepare('SELECT COUNT(*) c FROM admins').get() as { c: number };
    return r.c > 0;
  }

  get setupTokenFile() {
    return path.join(this.config.dataDir, 'setup-token.txt');
  }

  /** First-run bootstrap: env credentials or a one-time setup token. */
  async bootstrap(logs: LogService) {
    this.dummyHash = await hashPassword(randomToken(16));
    if (this.hasAdmin()) {
      this.clearSetupToken();
      return;
    }
    if (this.config.adminUsername && this.config.adminPassword) {
      const prob = passwordProblems(this.config.adminPassword);
      if (prob) throw new Error(`ADMIN_PASSWORD rejected: ${prob}`);
      await this.createAdmin(this.config.adminUsername, this.config.adminPassword);
      logs.event('info', 'auth', `Admin account "${this.config.adminUsername}" created from environment variables.`);
      return;
    }
    this.setupToken = randomToken(18);
    try {
      fs.writeFileSync(this.setupTokenFile, this.setupToken + '\n', { mode: 0o600 });
    } catch {
      /* ignore */
    }
    // The token is printed by index.ts in the READY block, next to the panel URL.
  }

  /** For tests. */
  currentSetupToken(): string | null {
    return this.setupToken;
  }

  private clearSetupToken() {
    this.setupToken = null;
    try {
      fs.rmSync(this.setupTokenFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  async createAdmin(username: string, password: string, role = 'owner', configLimit = -1): Promise<Admin> {
    const now = Date.now();
    const hash = await hashPassword(password);
    const info = this.db.prepare('INSERT INTO admins(username, password_hash, role, created_at, password_changed_at, config_limit) VALUES (?, ?, ?, ?, ?, ?)').run(username, hash, role, now, now, configLimit);
    return this.getAdmin(Number(info.lastInsertRowid))!;
  }

  async setup(username: string, password: string, token: string): Promise<{ ok: true; admin: Admin } | { ok: false; error: string; status: number }> {
    if (this.hasAdmin()) return { ok: false, error: 'راه‌اندازی اولیه قبلاً انجام شده است', status: 409 };
    if (!this.setupToken || !safeEqual(token.trim(), this.setupToken)) return { ok: false, error: 'توکن راه‌اندازی نادرست است', status: 403 };
    const prob = passwordProblems(password);
    if (prob) return { ok: false, error: prob, status: 400 };
    const admin = await this.createAdmin(username, password);
    this.clearSetupToken();
    return { ok: true, admin };
  }

  getAdmin(id: number): Admin | undefined {
    const r = this.db.prepare('SELECT * FROM admins WHERE id = ?').get(id) as any;
    return r
      ? { id: r.id, username: r.username, role: r.role, totpEnabled: !!r.totp_enabled, disabled: !!r.disabled, createdAt: r.created_at, passwordChangedAt: r.password_changed_at, lastLoginAt: r.last_login_at, configLimit: r.config_limit ?? -1, configUsed: this.configUsed(r.id) }
      : undefined;
  }

  async verifyCredentials(username: string, password: string): Promise<Admin | null> {
    const r = this.db.prepare('SELECT * FROM admins WHERE username = ?').get(username) as any;
    if (!r) {
      // equalise timing for unknown users
      if (this.dummyHash) await verifyPassword(password, this.dummyHash);
      return null;
    }
    const ok = await verifyPassword(password, r.password_hash);
    return ok && !r.disabled ? this.getAdmin(r.id)! : null;
  }

  async changePassword(adminId: number, current: string, next: string): Promise<string | null> {
    const r = this.db.prepare('SELECT * FROM admins WHERE id = ?').get(adminId) as any;
    if (!r) return 'حساب یافت نشد';
    if (!(await verifyPassword(current, r.password_hash))) return 'رمز فعلی نادرست است';
    const prob = passwordProblems(next);
    if (prob) return prob;
    const hash = await hashPassword(next);
    this.db.prepare('UPDATE admins SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(hash, Date.now(), adminId);
    return null;
  }

  createSession(adminId: number, ip: string, ua: string): { token: string; expiresAt: number } {
    const token = randomToken(32);
    const now = Date.now();
    const expiresAt = now + this.settings.general.sessionTtlHours * 3600_000;
    this.db
      .prepare('INSERT INTO sessions(id_hash, admin_id, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha256(token), adminId, now, expiresAt, now, ip.slice(0, 64), ua.slice(0, 200));
    return { token, expiresAt };
  }

  validateSession(token: string | undefined): SessionInfo | null {
    if (!token || token.length > 200) return null;
    const idHash = sha256(token);
    const r = this.db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(idHash) as any;
    if (!r) return null;
    const now = Date.now();
    if (r.expires_at <= now) {
      this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
      return null;
    }
    const admin = this.getAdmin(r.admin_id);
    if (!admin || admin.disabled) return null;
    if (now - r.last_seen_at > 60_000) this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').run(now, idHash);
    return { admin, idHash, expiresAt: r.expires_at };
  }

  destroySession(idHash: string) {
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
  }

  destroyOtherSessions(adminId: number, keepIdHash: string | null) {
    this.db.prepare('DELETE FROM sessions WHERE admin_id = ? AND id_hash != ?').run(adminId, keepIdHash ?? '');
  }

  listSessions(adminId: number) {
    return (this.db.prepare('SELECT id_hash, created_at, expires_at, last_seen_at, ip, user_agent FROM sessions WHERE admin_id = ? ORDER BY last_seen_at DESC').all(adminId) as any[]).map((r) => ({
      id: r.id_hash.slice(0, 12),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      lastSeenAt: r.last_seen_at,
      ip: r.ip,
      userAgent: r.user_agent
    }));
  }

  pruneSessions() {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  }

  recordLogin(username: string, adminId: number | null, ip: string, ua: string, success: boolean, reason: string | null) {
    this.db.prepare('INSERT INTO login_history(ts, admin_id, username, ip, user_agent, success, reason) VALUES (?, ?, ?, ?, ?, ?, ?)').run(Date.now(), adminId, username.slice(0, 60), ip.slice(0, 64), ua.slice(0, 200), success ? 1 : 0, reason);
    if (success && adminId) this.db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').run(Date.now(), adminId);
  }

  loginHistory(limit = 100, adminId?: number) {
    return adminId
      ? this.db.prepare('SELECT * FROM login_history WHERE admin_id = ? ORDER BY id DESC LIMIT ?').all(adminId, limit)
      : this.db.prepare('SELECT * FROM login_history ORDER BY id DESC LIMIT ?').all(limit);
  }

  listAdmins(): Admin[] {
    return (this.db.prepare('SELECT id FROM admins ORDER BY id').all() as Array<{ id: number }>).map((r) => this.getAdmin(r.id)!);
  }

  totpSecretEnc(adminId: number): string | null {
    return (this.db.prepare('SELECT totp_secret_enc FROM admins WHERE id = ?').get(adminId) as any)?.totp_secret_enc ?? null;
  }

  setTotp(adminId: number, secretEnc: string | null, enabled: boolean) {
    this.db.prepare('UPDATE admins SET totp_secret_enc = ?, totp_enabled = ? WHERE id = ?').run(secretEnc, enabled ? 1 : 0, adminId);
  }

  /** Configs counted against one admin's limit (deleting a user frees its count immediately). */
  configUsed(adminId: number): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(config_count), 0) n FROM users WHERE created_by = ?').get(adminId) as { n: number };
    return Number(r?.n ?? 0);
  }

  updateAdmin(adminId: number, patch: { role?: string; disabled?: boolean; configLimit?: number }) {
    if (patch.role !== undefined) this.db.prepare('UPDATE admins SET role = ? WHERE id = ?').run(patch.role, adminId);
    if (patch.configLimit !== undefined) this.db.prepare('UPDATE admins SET config_limit = ? WHERE id = ?').run(patch.configLimit, adminId);
    if (patch.disabled !== undefined) {
      this.db.prepare('UPDATE admins SET disabled = ? WHERE id = ?').run(patch.disabled ? 1 : 0, adminId);
      if (patch.disabled) this.db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(adminId);
    }
  }

  async setPassword(adminId: number, password: string): Promise<string | null> {
    const prob = passwordProblems(password);
    if (prob) return prob;
    this.db.prepare('UPDATE admins SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(await hashPassword(password), Date.now(), adminId);
    this.db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(adminId);
    return null;
  }

  deleteAdmin(adminId: number) {
    this.db.prepare('DELETE FROM admins WHERE id = ?').run(adminId);
  }

  ownerCount(): number {
    return (this.db.prepare("SELECT COUNT(*) c FROM admins WHERE role = 'owner' AND disabled = 0").get() as { c: number }).c;
  }

  revokeSessionByPrefix(adminId: number, prefix: string) {
    if (!/^[a-f0-9]{12}$/.test(prefix)) return 0;
    return this.db.prepare('DELETE FROM sessions WHERE admin_id = ? AND substr(id_hash, 1, 12) = ?').run(adminId, prefix).changes;
  }
}
