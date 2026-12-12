import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomToken } from '../security/crypto.js';
import type { SettingsService } from './settings.js';
import type { SecretBox } from '../security/crypto.js';
import type { LogService } from './logging.js';

const RELEASE_URL = 'https://github.com/SUDOKU-ASCII/sudoku/releases/download/v0.5.2-1/sudoku-linux-amd64.tar.gz';
const DEFAULT_PORT = 8388;
const DEFAULT_CONTROLLER_PORT = 29090;

interface SudokuUser {
  id: string;
  alias: string;
  /** Panel users.id that owns this account. null = a standalone Sudoku account. */
  panelUserId?: number | null;
  /** 'panel' = managed by a panel account, 'standalone' = created on the Sudoku page. */
  origin?: 'panel' | 'standalone';
  key: string; // plaintext in memory; encrypted at rest
  bandwidth: [number, number];
  data: number; // GB
  /** GB already used in the core's own monthly counter when the panel last reset the account. */
  dataOffsetGb?: number;
  /** An admin blocked this Sudoku user by hand; a panel sync must never clear it. */
  manualBlocked?: boolean;
  blocked: boolean;
  createdAt: number;
  expiresAt: number; // 0 = no expiry
}

interface LiveUser {
  name: string;
  blocked: boolean;
  exceeded: boolean;
  conns: number;
  up: number;
  down: number;
  upTotal: number;
  downTotal: number;
  used: number;
  limit: number;
}

export interface SudokuStatus {
  installed: boolean;
  binaryPath: string;
  version: string | null;
  state: 'stopped' | 'running' | 'error';
  pid: number | null;
  startedAt: number | null;
  lastError: string | null;
  /** Last error from the Sudoku controller when reading the per-user counters (null = last read was valid). */
  trafficError: string | null;
  trafficCheckedAt: number | null;
  port: number;
  controllerPort: number;
  controllerUrl: string;
  masterPublicKey: string | null;
  users: SudokuUser[];
  live: { count: number; active: number; up: number; down: number; users: LiveUser[] } | null;
  traffic: { up: number; down: number; upTotal: number; downTotal: number } | null;
  memory: { inuse: number; oslimit: number } | null;
  logs: string[];
  logFile: string;
}

export class SudokuService {
  private readonly binDir: string;
  private readonly baseDir: string;
  private readonly configFile: string;
  private readonly usageFile: string;
  private readonly logFile: string;
  private readonly usersFile: string;
  private readonly lockFile: string;
  private proc: ReturnType<typeof spawn> | null = null;
  private stopping = false;
  private crashTimer: NodeJS.Timeout | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  state: 'stopped' | 'running' | 'error' = 'stopped';
  pid: number | null = null;
  startedAt: number | null = null;
  lastError: string | null = null;
  lastTrafficError: string | null = null;
  lastTrafficCheckedAt: number | null = null;
  private autoRestart = true;
  private restartAttempts = 0;
  private readonly maxRestartAttempts = 5;
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private opQueue: Promise<unknown> = Promise.resolve();
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  constructor(
    private readonly dataDir: string,
    private readonly settings: SettingsService,
    private readonly box: SecretBox,
    private readonly logs: LogService
  ) {
    this.baseDir = path.join(dataDir, 'sudoku');
    this.binDir = path.join(dataDir, 'bin');
    this.configFile = path.join(this.baseDir, 'config.json');
    this.usageFile = path.join(this.baseDir, 'config.usage.json');
    this.logFile = path.join(this.baseDir, 'sudoku.log');
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.binDir, { recursive: true, mode: 0o700 });
    this.usersFile = path.join(this.baseDir, 'users.json');
    this.lockFile = path.join(this.baseDir, 'sudoku.lock');
  }

  get binaryPath(): string {
    return path.join(this.binDir, 'sudoku');
  }

  installed(): boolean {
    try {
      return fs.statSync(this.binaryPath).isFile();
    } catch {
      return false;
    }
  }

  private getState(key: string): string | null {
    return this.settings.getState(`sudoku.${key}`);
  }
  private setState(key: string, value: string): void {
    this.settings.setState(`sudoku.${key}`, value);
  }

  port(): number {
    const v = this.getState('port');
    const n = v ? Number(v) : DEFAULT_PORT;
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
  }
  setPort(p: number): void {
    this.setState('port', String(p));
  }
  controllerPort(): number {
    const v = this.getState('controllerPort');
    const n = v ? Number(v) : DEFAULT_CONTROLLER_PORT;
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : DEFAULT_CONTROLLER_PORT;
  }
  setControllerPort(p: number): void {
    this.setState('controllerPort', String(p));
  }
  controllerSecret(): string {
    let s = this.getState('controllerSecret');
    if (!s) {
      s = randomToken(24);
      this.setState('controllerSecret', s);
    }
    return s;
  }
  masterPublicKey(): string | null {
    const enc = this.getState('masterPublicKey');
    if (!enc) return null;
    try { return this.box.decrypt(enc); } catch { return null; }
  }
  masterPrivateKey(): string | null {
    const enc = this.getState('masterPrivateKey');
    if (!enc) return null;
    try { return this.box.decrypt(enc); } catch { return null; }
  }

  async ensureKeys(): Promise<{ publicKey: string; privateKey: string }> {
    let pub = this.masterPublicKey();
    let priv = this.masterPrivateKey();
    if (pub && priv) return { publicKey: pub, privateKey: priv };
    if (!this.installed()) await this.installBinary();
    const out = execFileSync(this.binaryPath, ['-keygen'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
    const mPub = /Master Public Key:\s*([0-9a-fA-F]+)/.exec(out);
    const mPriv = /Master Private Key:\s*([0-9a-fA-F]+)/.exec(out);
    if (!mPub || !mPriv) throw new Error('failed to parse keygen output');
    pub = mPub[1].trim();
    priv = mPriv[1].trim();
    this.setState('masterPublicKey', this.box.encrypt(pub));
    this.setState('masterPrivateKey', this.box.encrypt(priv));
    return { publicKey: pub, privateKey: priv };
  }

  async installBinary(): Promise<void> {
    if (this.installed()) return;
    this.logs.event('info', 'sudoku', 'downloading sudoku binary');
    const tmp = path.join(os.tmpdir(), `sudoku-${Date.now()}.tar.gz`);
    await download(RELEASE_URL, tmp);
    execFileSync('tar', ['-xzf', tmp, '-C', this.binDir], { stdio: 'ignore', timeout: 60000 });
    // tar may extract 'sudoku' directly or in subdir
    if (!fs.existsSync(this.binaryPath)) {
      // find
      const found = findFile(this.binDir, 'sudoku');
      if (found && found !== this.binaryPath) fs.renameSync(found, this.binaryPath);
    }
    fs.chmodSync(this.binaryPath, 0o755);
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (!this.installed()) throw new Error('sudoku binary not found after extraction');
    this.logs.event('info', 'sudoku', 'sudoku binary installed');
  }

  async install(): Promise<{ ok: true }> {
    await this.installBinary();
    await this.ensureKeys();
    this.writeConfig();
    this.logs.event('info', 'sudoku', 'sudoku installed');
    return { ok: true };
  }

  private isEncryptedKey(v: string): boolean {
    const parts = v.split(':');
    return parts.length === 4 && parts[0] === 'v1';
  }
  private decryptKey(v: string): string {
    if (!v) return v;
    if (!this.isEncryptedKey(v)) return v; // legacy plaintext
    try { return this.box.decrypt(v); } catch { return v; }
  }
  private encryptKey(v: string): string {
    if (!v) return v;
    if (this.isEncryptedKey(v)) return v;
    return this.box.encrypt(v);
  }
  isExpired(u: SudokuUser): boolean {
    return !!u.expiresAt && u.expiresAt > 0 && u.expiresAt < Date.now();
  }

  private readUsers(): SudokuUser[] {
    try {
      const raw = fs.readFileSync(this.usersFile, 'utf8');
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const migrated = arr.map((u: any) => ({
        id: String(u.id),
        alias: String(u.alias ?? ''),
        panelUserId: u.panelUserId == null || u.panelUserId === '' ? null : Number(u.panelUserId) || null,
        origin: u.origin === 'panel' || u.origin === 'standalone' ? u.origin : undefined,
        key: this.decryptKey(String(u.key ?? '')),
        bandwidth: (Array.isArray(u.bandwidth) && u.bandwidth.length === 2 ? [Number(u.bandwidth[0]) || 0, Number(u.bandwidth[1]) || 0] : [0, 0]) as [number, number],
        data: Number(u.data) || 0,
        dataOffsetGb: Number(u.dataOffsetGb) || 0,
        manualBlocked: !!u.manualBlocked,
        blocked: !!u.blocked,
        createdAt: Number(u.createdAt) || Date.now(),
        expiresAt: Number(u.expiresAt) || 0
      }));
      // migrate legacy plaintext keys to encrypted storage
      if (!raw.includes('v1:')) {
        try { this.writeUsers(migrated); } catch { /* ignore */ }
      }
      return migrated;
    } catch {
      return [];
    }
  }
  private writeUsers(users: SudokuUser[]): void {
    const enc = users.map((u) => ({ ...u, key: this.encryptKey(u.key) }));
    fs.writeFileSync(this.usersFile, JSON.stringify(enc, null, 2), { mode: 0o600 });
  }

  writeConfig(): boolean {
    const keys = { publicKey: this.masterPublicKey(), privateKey: this.masterPrivateKey() };
    if (!keys.publicKey) throw new Error('master keys not initialized');
    const users = this.readUsers();
    const cfg = {
      mode: 'server',
      transport: 'tcp',
      local_port: this.port(),
      fallback_address: '127.0.0.1:80',
      key: keys.publicKey,
      aead: 'chacha20-poly1305',
      suspicious_action: 'fallback',
      padding_min: 5,
      padding_max: 15,
      custom_table: '',
      custom_tables: [],
      ascii: 'prefer_entropy',
      enable_pure_downlink: true,
      multiplex: 'off',
      httpmask: { disable: false, mode: 'auto', tls: false, host: '', path_root: '' },
      reverse: { listen: '' },
      external_controller: `127.0.0.1:${this.controllerPort()}`,
      secret: this.controllerSecret(),
      users: users.map((u) => ({
        alias: u.alias,
        key: u.key,
        bandwidth: u.bandwidth,
        data: u.data,
        blocked: u.blocked || this.isExpired(u)
      }))
    };
    const content = JSON.stringify(cfg, null, 2);
    let changed = true;
    try { changed = fs.readFileSync(this.configFile, 'utf8') !== content; } catch { changed = true; }
    if (changed) fs.writeFileSync(this.configFile, content, { mode: 0o600 });
    return changed;
  }

  private acquireLock(): void {
    try {
      if (fs.existsSync(this.lockFile)) {
        const pid = Number(fs.readFileSync(this.lockFile, 'utf8').trim());
        if (pid && pid !== process.pid) {
          try {
            process.kill(pid, 0);
            throw new Error(`sudoku already managed by pid ${pid}`);
          } catch (e: any) {
            if (e && e.code !== 'ESRCH') throw e;
            // stale lock
            try { fs.rmSync(this.lockFile, { force: true }); } catch { /* ignore */ }
          }
        }
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('sudoku already managed')) throw e;
    }
    fs.writeFileSync(this.lockFile, String(process.pid), { mode: 0o600 });
  }
  private releaseLock(): void {
    try {
      if (fs.existsSync(this.lockFile)) {
        const pid = Number(fs.readFileSync(this.lockFile, 'utf8').trim());
        if (!pid || pid === process.pid) fs.rmSync(this.lockFile, { force: true });
      }
    } catch { /* ignore */ }
  }

  async start(): Promise<void> {
    if (this.proc && this.state === 'running') return;
    this.acquireLock();
    if (!this.installed()) await this.installBinary();
    if (!this.masterPublicKey()) await this.ensureKeys();
    this.writeConfig();
    this.stopping = false;
    if (this.crashTimer) { clearTimeout(this.crashTimer); this.crashTimer = null; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    // kill stale
    this.killStale();
    const out = fs.openSync(this.logFile, 'a');
    const child = spawn(this.binaryPath, ['-c', this.configFile], {
      env: { ...process.env, GODEBUG: 'multipathtcp=0' },
      stdio: ['ignore', out, out],
      detached: false
    });
    this.proc = child;
    this.pid = child.pid ?? null;
    this.startedAt = Date.now();
    this.state = 'running';
    this.lastError = null;
    this.startExpiryTimer();
    child.on('exit', (code, signal) => {
      if (this.stopping) {
        this.state = 'stopped';
        this.proc = null;
        this.pid = null;
        return;
      }
      this.state = 'error';
      this.lastError = `exited code=${code} signal=${signal}`;
      this.logs.event('error', 'sudoku', `sudoku exited: code=${code} signal=${signal}`);
      this.proc = null;
      this.pid = null;
      // crash recovery with backoff and attempt limit
      if (this.autoRestart && !this.stopping) {
        if (this.restartAttempts >= this.maxRestartAttempts) {
          this.logs.event('error', 'sudoku', `sudoku restart aborted after ${this.maxRestartAttempts} attempts`);
          return;
        }
        const delay = Math.min(30000, 5000 * Math.pow(2, this.restartAttempts));
        this.restartAttempts += 1;
        this.crashTimer = setTimeout(() => {
          void this.start().catch((e) => { this.lastError = (e as Error).message; this.logs.event('error', 'sudoku', `restart failed: ${(e as Error).message}`); });
        }, delay);
      }
    });
    child.on('error', (e) => {
      this.lastError = e.message;
      this.state = 'error';
      this.logs.event('error', 'sudoku', `sudoku spawn error: ${e.message}`);
    });
    // verify startup after short delay by checking process alive
    setTimeout(() => {
      if (this.proc === child && this.state === 'running') {
        // try controller
        void this.fetchVersion().catch((e) => { this.lastError = `controller: ${(e as Error).message}`; });
      }
    }, 1500);
    // reset restart attempts once the process stays alive for 30s
    if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
    this.stabilityTimer = setTimeout(() => {
      if (this.proc === child && this.state === 'running') this.restartAttempts = 0;
    }, 30000);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.autoRestart = false;
    if (this.crashTimer) { clearTimeout(this.crashTimer); this.crashTimer = null; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    if (this.stabilityTimer) { clearTimeout(this.stabilityTimer); this.stabilityTimer = null; }
    if (this.expiryTimer) { clearInterval(this.expiryTimer); this.expiryTimer = null; }
    if (this.proc) {
      try { this.proc.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 1000));
      if (this.proc && !this.proc.killed) {
        try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
      this.proc = null;
      this.pid = null;
    }
    this.killStale();
    this.state = 'stopped';
    this.startedAt = null;
    this.autoRestart = true;
    this.releaseLock();
  }

  async restart(): Promise<void> {
    await this.stop();
    this.stopping = false;
    await this.start();
  }

  private killStale(): void {
    // best effort: kill any sudoku process using our config file
    try {
      const ps = execFileSync('pgrep', ['-f', this.configFile], { encoding: 'utf8', timeout: 5000 }).trim();
      for (const line of ps.split(/\s+/)) {
        const pid = Number(line);
        if (pid && pid !== process.pid) {
          try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
        }
      }
    } catch { /* no matches */ }
  }

  private startExpiryTimer(): void {
    if (this.expiryTimer) clearInterval(this.expiryTimer);
    this.expiryTimer = setInterval(() => { void this.enforceExpiry(); }, 60_000);
  }

  async enforceExpiry(): Promise<void> {
    const users = this.readUsers();
    let changed = false;
    for (const u of users) {
      if (this.isExpired(u) && !u.blocked) {
        u.blocked = true;
        changed = true;
      }
    }
    if (changed) {
      this.writeUsers(users);
      const cfgChanged = this.writeConfig();
      if (cfgChanged && this.state === 'running') {
        try { await this.restart(); } catch { /* ignore */ }
      }
    }
  }

  // ---- external controller client ----
  private async fetchJson(pathname: string): Promise<any> {
    const url = `http://127.0.0.1:${this.controllerPort()}${pathname}`;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.controllerSecret()}` },
        signal: ac.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  async fetchVersion(): Promise<any> {
    return this.fetchJson('/version');
  }
  async fetchUsers(): Promise<any> {
    return this.fetchJson('/users');
  }
  async fetchTraffic(): Promise<any> {
    return this.fetchFirstJson('/traffic');
  }
  async fetchMemory(): Promise<any> {
    return this.fetchFirstJson('/memory');
  }

  private async fetchFirstJson(pathname: string): Promise<any> {
    const url = `http://127.0.0.1:${this.controllerPort()}${pathname}`;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.controllerSecret()}` },
        signal: ac.signal
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: true });
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          try { reader.cancel(); } catch { /* ignore */ }
          return line ? JSON.parse(line) : null;
        }
        if (done) break;
      }
      return buf.trim() ? JSON.parse(buf.trim()) : null;
    } finally {
      clearTimeout(t);
    }
  }

  tailLogs(lines = 80): string[] {
    try {
      const raw = fs.readFileSync(this.logFile, 'utf8');
      return raw.split(/\n/).filter(Boolean).slice(-lines);
    } catch {
      return [];
    }
  }

  // ---- user management ----
  listUsers(): SudokuUser[] {
    return this.readUsers();
  }

  async createUser(input: { alias: string; bandwidthUp?: number; bandwidthDown?: number; data?: number; blocked?: boolean; expiresAt?: number }): Promise<SudokuUser> {
    return this.withLock(async () => {
      if (!this.masterPrivateKey()) await this.ensureKeys();
    const priv = this.masterPrivateKey()!;
    const out = execFileSync(this.binaryPath, ['-keygen', '-more', priv], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
    const m = /Split Private Key:\s*([0-9a-fA-F]+)/.exec(out);
    if (!m) throw new Error('failed to generate user key');
    const key = m[1].trim();
    const expiresAt = Number(input.expiresAt) || 0;
    const user: SudokuUser = {
      id: randomToken(8),
      alias: input.alias,
      panelUserId: null,
      origin: 'standalone',
      key,
      bandwidth: [input.bandwidthUp ?? 0, input.bandwidthDown ?? 0],
      data: input.data ?? 0,
      dataOffsetGb: 0,
      manualBlocked: !!input.blocked,
      blocked: !!input.blocked || (expiresAt > 0 && expiresAt < Date.now()),
      createdAt: Date.now(),
      expiresAt
    };
    const users = this.readUsers();
    if (users.some((u) => u.alias === user.alias)) throw new Error('alias already exists');
    users.push(user);
    this.writeUsers(users);
    const cfgChanged = this.writeConfig();
    if (cfgChanged && this.state === 'running') await this.restart();
    return user;
    });
  }

  async updateUser(id: string, patch: Partial<{ alias: string; bandwidthUp: number; bandwidthDown: number; data: number; blocked: boolean; expiresAt: number }>): Promise<SudokuUser> {
    return this.withLock(async () => {
      const users = this.readUsers();
    const idx = users.findIndex((u) => u.id === id);
    if (idx < 0) throw new Error('user not found');
    const u = users[idx];
    if (patch.alias !== undefined) {
      // a panel-linked alias is owned by the panel: the next sync would overwrite a manual rename
      if (u.origin === 'panel') throw new Error('the alias of a panel-linked Sudoku user follows the panel username');
      u.alias = patch.alias;
    }
    if (patch.bandwidthUp !== undefined || patch.bandwidthDown !== undefined) {
      u.bandwidth = [patch.bandwidthUp ?? u.bandwidth[0], patch.bandwidthDown ?? u.bandwidth[1]];
    }
    if (patch.data !== undefined) u.data = patch.data;
    if (patch.expiresAt !== undefined) u.expiresAt = Number(patch.expiresAt) || 0;
    if (patch.blocked !== undefined) {
      // do not allow activating an expired user unless expiry extended
      if (patch.blocked === false && this.isExpired(u)) {
        throw new Error('cannot activate expired user; extend expiry first');
      }
      u.blocked = patch.blocked;
      // a hand-made block/unblock is remembered, so the next panel sync does not undo it
      u.manualBlocked = patch.blocked;
    }
    if (this.isExpired(u)) u.blocked = true;
    users[idx] = u;
    this.writeUsers(users);
    const cfgChanged = this.writeConfig();
    if (cfgChanged && this.state === 'running') await this.restart();
    return u;
    });
  }

  async deleteUser(id: string): Promise<void> {
    return this.withLock(async () => {
      const users = this.readUsers().filter((u) => u.id !== id);
    this.writeUsers(users);
    const cfgChanged = this.writeConfig();
    if (cfgChanged && this.state === 'running') await this.restart();
    });
  }

  findUserByAlias(alias: string): SudokuUser | undefined {
    return this.readUsers().find((u) => u.alias === alias);
  }

  findUserByPanelId(panelUserId: number): SudokuUser | undefined {
    return this.readUsers().find((u) => u.panelUserId === panelUserId);
  }

  /** Persists identity decisions taken by the safe migration (panel id or standalone marker for each account). */
  async applyIdentity(decisions: Array<{ id: string; panelUserId: number | null; origin: 'panel' | 'standalone' }>): Promise<void> {
    if (!decisions.length) return;
    await this.withLock(async () => {
      const users = this.readUsers();
      const byId = new Map(decisions.map((d) => [d.id, d]));
      let changed = false;
      for (const u of users) {
        const d = byId.get(u.id);
        if (!d) continue;
        if (u.panelUserId !== d.panelUserId || u.origin !== d.origin) {
          u.panelUserId = d.panelUserId;
          u.origin = d.origin;
          changed = true;
        }
      }
      if (changed) this.writeUsers(users);
    });
  }

  userCount(): number {
    return this.readUsers().length;
  }

  /**
   * Real per-user counters from the Sudoku controller. `upTotal`/`downTotal` are cumulative since the core
   * started; a read that fails or has an invalid shape returns ok:false — it is never treated as zero traffic.
   */
  async trafficSnapshot(): Promise<{ ok: boolean; users: Array<{ name: string; upTotal: number; downTotal: number; used: number; limit: number }>; error: string | null }> {
    if (this.state !== 'running') {
      const error = this.state === 'stopped' ? 'service is stopped' : `service state: ${this.state}`;
      this.lastTrafficError = error;
      this.lastTrafficCheckedAt = Date.now();
      return { ok: false, users: [], error };
    }
    try {
      const data = await this.fetchUsers();
      if (!data || !Array.isArray(data.users)) throw new Error('controller /users did not return a users array');
      const out: Array<{ name: string; upTotal: number; downTotal: number; used: number; limit: number }> = [];
      for (const r of data.users) {
        const name = typeof r?.name === 'string' ? r.name : '';
        const up = Number(r?.upTotal);
        const down = Number(r?.downTotal);
        if (!name || !Number.isFinite(up) || !Number.isFinite(down) || up < 0 || down < 0) {
          throw new Error(`controller returned invalid counters for ${name || 'an unnamed user'}`);
        }
        const used = Number(r?.used);
        const limit = Number(r?.limit);
        out.push({ name, upTotal: Math.floor(up), downTotal: Math.floor(down), used: Number.isFinite(used) && used >= 0 ? used : 0, limit: Number.isFinite(limit) && limit >= 0 ? limit : 0 });
      }
      this.lastTrafficError = null;
      this.lastTrafficCheckedAt = Date.now();
      return { ok: true, users: out, error: null };
    } catch (e) {
      this.lastTrafficError = (e as Error).message;
      this.lastTrafficCheckedAt = Date.now();
      return { ok: false, users: [], error: this.lastTrafficError };
    }
  }

  /**
   * Rebase the core's own monthly quota after a panel reset. Returns ok:false when the controller could not
   * report the usage, so the caller never reports a successful Sudoku reset without evidence.
   */
  async resetQuotaForUser(panelUserId: number, quotaBytes: number): Promise<{ ok: boolean; detail: string }> {
    return this.withLock(async () => {
      const users = this.readUsers();
      const u = users.find((x) => x.panelUserId === panelUserId);
      if (!u) return { ok: true, detail: 'no Sudoku user for this account' };
      const alias = u.alias;
      if (this.state !== 'running') return { ok: true, detail: 'service is stopped; no live Sudoku counter to rebase' };
      const snap = await this.trafficSnapshot();
      if (!snap.ok) return { ok: false, detail: `controller did not report the Sudoku usage: ${snap.error}` };
      const live = snap.users.find((x) => x.name === alias);
      if (!live) return { ok: false, detail: 'controller does not list this user' };
      if (quotaBytes > 0) u.dataOffsetGb = live.used / 1e9;
      u.data = quotaBytes > 0 ? quotaBytes / 1e9 + (u.dataOffsetGb ?? 0) : 0;
      this.writeUsers(users);
      const cfgChanged = this.writeConfig();
      if (cfgChanged && this.state === 'running') await this.restart();
      return { ok: true, detail: quotaBytes > 0 ? `Sudoku quota rebased after ${Math.round(live.used)} bytes` : 'Sudoku has no quota limit' };
    });
  }

  async syncUser(input: { panelUserId: number; username: string; quotaBytes: number; expireAt: number | null; allowed: boolean; canConnect: boolean }): Promise<SudokuUser | null> {
    const [u] = await this.syncUsers([input]);
    return u ?? null;
  }

  /** A free alias for a panel user. A standalone account keeps its own name; the panel account gets a suffix. */
  private aliasFor(username: string, panelUserId: number, users: SudokuUser[], exceptId?: string): string {
    const taken = (a: string) => users.some((u) => u.id !== exceptId && u.alias.toLowerCase() === a.toLowerCase());
    if (!taken(username)) return username;
    const withId = `${username}-u${panelUserId}`;
    if (!taken(withId)) return withId;
    return `${withId}-${randomToken(3)}`;
  }

  /**
   * One panel sync for every account. Applies all changes with one config write and one restart (the old
   * per-user sync restarted the core for every user). A hand-made block is kept: the panel decides access only
   * for accounts that were never blocked by an admin on the Sudoku page.
   */
  async syncUsers(
    inputs: Array<{ panelUserId: number; username: string; quotaBytes: number; expireAt: number | null; allowed: boolean; canConnect: boolean }>,
    opts: { create?: boolean } = {}
  ): Promise<Array<SudokuUser | null>> {
    if (!inputs.length) return [];
    const create = opts.create !== false;
    return this.withLock(async () => {
      const users = this.readUsers();
      const out: Array<SudokuUser | null> = [];
      let changed = false;
      const now = Date.now();
      for (const input of inputs) {
        // the panel id is the identity; an alias is only a display name and may change
        const idx = users.findIndex((u) => u.panelUserId === input.panelUserId);
        if (!input.allowed) {
          if (idx >= 0 && !users[idx].blocked) {
            users[idx].blocked = true;
            changed = true;
          }
          out.push(idx >= 0 ? users[idx] : null);
          continue;
        }
        // a panel reset moves the core quota start with it (dataOffsetGb), so old Sudoku usage is not counted twice
        const offsetGb = input.quotaBytes > 0 ? Number(users[idx]?.dataOffsetGb) || 0 : 0;
        const data = input.quotaBytes > 0 ? input.quotaBytes / 1e9 + offsetGb : 0;
        const expiresAt = input.expireAt ?? 0;
        const expired = expiresAt > 0 && expiresAt < now;
        const blocked = !!users[idx]?.manualBlocked || !input.canConnect || expired;
        if (idx >= 0) {
          const u = users[idx];
          const alias = this.aliasFor(input.username, input.panelUserId, users, u.id);
          if (u.data !== data || u.expiresAt !== expiresAt || u.blocked !== blocked || u.alias !== alias || u.origin !== 'panel') {
            u.data = data;
            u.expiresAt = expiresAt;
            u.blocked = blocked;
            u.alias = alias;
            u.panelUserId = input.panelUserId;
            u.origin = 'panel';
            changed = true;
          }
          out.push(u);
          continue;
        }
        if (!create) {
          out.push(null);
          continue;
        }
        if (!this.masterPrivateKey()) await this.ensureKeys();
        const priv = this.masterPrivateKey()!;
        const gen = execFileSync(this.binaryPath, ['-keygen', '-more', priv], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
        const m = /Split Private Key:\s*([0-9a-fA-F]+)/.exec(gen);
        if (!m) throw new Error('failed to generate user key');
        const user: SudokuUser = {
          id: randomToken(8),
          alias: this.aliasFor(input.username, input.panelUserId, users),
          panelUserId: input.panelUserId,
          origin: 'panel',
          key: m[1].trim(),
          bandwidth: [0, 0],
          data,
          dataOffsetGb: 0,
          manualBlocked: false,
          blocked,
          createdAt: now,
          expiresAt
        };
        users.push(user);
        changed = true;
        out.push(user);
      }
      if (changed) {
        this.writeUsers(users);
        const cfgChanged = this.writeConfig();
        if (cfgChanged && this.state === 'running') await this.restart();
      }
      return out;
    });
  }

  async status(): Promise<SudokuStatus> {
    const live = await this.safeLive();
    return {
      installed: this.installed(),
      binaryPath: this.binaryPath,
      version: await this.safeVersion(),
      state: this.state,
      pid: this.pid,
      startedAt: this.startedAt,
      lastError: this.lastError,
      trafficError: this.lastTrafficError,
      trafficCheckedAt: this.lastTrafficCheckedAt,
      port: this.port(),
      controllerPort: this.controllerPort(),
      controllerUrl: `http://127.0.0.1:${this.controllerPort()}`,
      masterPublicKey: this.masterPublicKey(),
      users: this.readUsers(),
      live: live.users ? { count: live.users.count, active: live.users.active, up: live.users.up, down: live.users.down, users: live.users.users } : null,
      traffic: live.traffic,
      memory: live.memory,
      logs: this.tailLogs(),
      logFile: this.logFile
    };
  }

  private async safeVersion(): Promise<string | null> {
    try {
      const v = await this.fetchVersion();
      return v?.version ?? null;
    } catch {
      return null;
    }
  }
  private async safeLive(): Promise<{ users: any; traffic: any; memory: any }> {
    const out: any = { users: null, traffic: null, memory: null };
    try { out.users = await this.fetchUsers(); } catch { /* ignore */ }
    try { out.traffic = await this.fetchTraffic(); } catch { /* ignore */ }
    try { out.memory = await this.fetchMemory(); } catch { /* ignore */ }
    return out;
  }

  /**
   * Real client-side values of the config this core runs with, for one user (mihomo YAML output).
   * Read from the written server config so the YAML always matches what the server really uses.
   */
  clientProfile(userId: string, publicHost: string) {
    const u = this.readUsers().find((x) => x.id === userId);
    if (!u) throw new Error('user not found');
    let cfg: any = null;
    try { cfg = JSON.parse(fs.readFileSync(this.configFile, 'utf8')); } catch { cfg = null; }
    if (!cfg || !cfg.local_port) throw new Error('sudoku server config is not written yet; start the service once');
    const host = (publicHost || '').trim() || '127.0.0.1';
    const m = /^(.*):(\d+)$/.exec(host);
    const server = (m ? m[1] : host).replace(/^\[|\]$/g, '');
    const hm = cfg.httpmask && typeof cfg.httpmask === 'object' ? cfg.httpmask : {};
    return {
      name: u.alias,
      server,
      port: Number(cfg.local_port) || this.port(),
      key: u.key,
      aead: String(cfg.aead || 'chacha20-poly1305'),
      paddingMin: Number(cfg.padding_min) || 0,
      paddingMax: Number(cfg.padding_max) || 0,
      tableType: String(cfg.ascii || 'prefer_entropy'),
      enablePureDownlink: cfg.enable_pure_downlink !== false,
      multiplex: String(cfg.multiplex || 'off'),
      httpmask: {
        disable: !!hm.disable,
        mode: String(hm.mode || 'legacy'),
        tls: !!hm.tls,
        host: String(hm.host || ''),
        pathRoot: String(hm.path_root || '')
      }
    };
  }

  async exportLink(publicHost: string): Promise<string> {
    if (!this.installed()) throw new Error('not installed');
    this.writeConfig();
    const args = ['-c', this.configFile, '-export-link'];
    if (publicHost) args.push('-public-host', publicHost);
    const out = execFileSync(this.binaryPath, args, { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
    const m = /Short link .*?:\s*(sudoku:\/\/\S+)/.exec(out);
    if (!m) throw new Error('failed to export link');
    return m[1].trim();
  }

  exportUserLink(userId: string, publicHost: string): string {
    const users = this.readUsers();
    const u = users.find((x) => x.id === userId);
    if (!u) throw new Error('user not found');
    if (!this.installed()) throw new Error('not installed');
    const cfg: any = {
      mode: 'client',
      local_port: 1080,
      server_address: publicHost || `127.0.0.1:${this.port()}`,
      key: u.key,
      aead: 'chacha20-poly1305',
      padding_min: 5,
      padding_max: 15,
      custom_table: '',
      ascii: 'prefer_entropy',
      rule_urls: ['global'],
      httpmask: { disable: false, mode: 'auto', tls: false, host: '', path_root: '' }
    };
    const tmp = path.join(os.tmpdir(), `sudoku-client-${Date.now()}.json`);
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    try {
      const out = execFileSync(this.binaryPath, ['-c', tmp, '-export-link'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
      const m = /Short link .*?:\s*(sudoku:\/\/\S+)/.exec(out);
      if (!m) throw new Error('failed to export link');
      return m[1].trim();
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

async function download(url: string, dest: string): Promise<void> {
  const { get } = await import('node:https');
  await new Promise<void>((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.rmSync(dest, { force: true });
        download(res.headers.location, dest).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve()));
    }).on('error', (e) => { try { fs.rmSync(dest, { force: true }); } catch {} reject(e); });
  });
}

function findFile(dir: string, name: string): string | null {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory()) {
        const r = findFile(p, name);
        if (r) return r;
      }
    }
  } catch { /* ignore */ }
  return null;
}
