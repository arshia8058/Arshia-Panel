import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { randomToken } from '../security/crypto.js';
import { download, httpGet, tcpProbe } from '../utils/net.js';
import type { SettingsService } from './settings.js';
import type { SecretBox } from '../security/crypto.js';
import type { LogService } from './logging.js';

/**
 * Pinned Sudoku core release. The asset is per-architecture: an amd64 binary on an arm64 host (or the
 * reverse) can never run, so the arch is mapped explicitly and an unmapped arch is an honest error,
 * not a download that "succeeds" and then fails to exec forever.
 */
export function sudokuAsset(platform: string = process.platform, arch: string = process.arch): string | null {
  if (platform !== 'linux') return null;
  if (arch === 'x64') return 'sudoku-linux-amd64.tar.gz';
  if (arch === 'arm64') return 'sudoku-linux-arm64.tar.gz';
  return null;
}
export function sudokuReleaseUrl(asset: string): string {
  return `https://github.com/SUDOKU-ASCII/sudoku/releases/download/v${SUDOKU_CORE_VERSION}/${asset}`;
}

/**
 * Client compatibility: Sudoku cores before 0.5.0 and Mihomo builds older than 1.19.31 disagree on the KIP
 * handshake — the client fails with "Failed to read KIP message: EOF" and the core silently falls back to
 * 127.0.0.1:80, i.e. a TCP connection that carries no traffic. The panel ships core v0.5.2-1, so 1.19.31 is the
 * real minimum: anything older is unsupported, not "untested".
 */
export const SUDOKU_CORE_VERSION = '0.5.2-1';
export const SUDOKU_MIN_MIHOMO = '1.19.31';
const DEFAULT_PORT = 8388;
const DEFAULT_CONTROLLER_PORT = 29090;
/** How long a minted per-user link may be reused before the core is asked again. */
const LINK_TTL_MS = 10 * 60_000;
/** Upper bound for the link cache; the oldest entry is dropped first. */
const LINK_CACHE_MAX = 512;

interface SudokuUser {
  id: string;
  alias: string;
  key: string; // plaintext in memory; encrypted at rest
  bandwidth: [number, number];
  data: number; // GB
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

export type SudokuState = 'stopped' | 'starting' | 'running' | 'error';

export interface SudokuStatus {
  installed: boolean;
  /** The binary on disk actually executes (probed), not merely exists. */
  runnable: boolean;
  /** Release asset for this host's architecture, or null when upstream has no build we can use. */
  asset: string | null;
  binaryPath: string;
  version: string | null;
  state: SudokuState;
  pid: number | null;
  startedAt: number | null;
  lastError: string | null;
  port: number;
  controllerPort: number;
  controllerUrl: string;
  masterPublicKey: string | null;
  users: SudokuUser[];
  live: { count: number; active: number; up: number; down: number; users: LiveUser[] } | null;
  traffic: { up: number; down: number; upTotal: number; downTotal: number } | null;
  /** Where `traffic` came from: the controller's own stream, or the sum of the per-user rows. */
  trafficSource: 'controller' | 'users' | null;
  /** True only when the controller answered /version; a spawned-but-dead core is not "running". */
  controllerOk: boolean;
  /** First controller failure this poll, so the UI can report it instead of showing zeros. */
  controllerError: string | null;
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
  state: SudokuState = 'stopped';
  pid: number | null = null;
  startedAt: number | null = null;
  lastError: string | null = null;
  private autoRestart = true;
  private restartAttempts = 0;
  private readonly maxRestartAttempts = 5;
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private opQueue: Promise<unknown> = Promise.resolve();
  /**
   * Minted per-user links, keyed by everything the output depends on (user id, the user's private key,
   * advertised host:port, master key). Every call used to spawn the core binary synchronously — up to 30 s
   * per subscription/config request — to mint the same link again. Any write to users.json, a port change
   * or a re-key clears the map, so a rotated, blocked or moved user can never be served from it.
   */
  private linkCache = new Map<string, { at: number; link: string }>();
  private clearLinkCache(): void {
    this.linkCache.clear();
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  constructor(
    private readonly dataDir: string,
    private readonly settings: SettingsService,
    private readonly box: SecretBox,
    private readonly logs: LogService,
    private readonly opts: {
      /** Test seams: controller/listener readiness probes (defaults: controller /version + listener check). */
      probeController?: () => Promise<boolean>;
      probeListener?: (port: number) => Promise<boolean>;
      /** How long start() waits for controller+listener before declaring the core not running. */
      startTimeoutMs?: number;
      /** Test seam: fetch the release tarball (default: HTTPS download with SHA-256). */
      fetchTarball?: (url: string, dest: string) => Promise<{ sha256: string; size: number }>;
    } = {}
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

  private runnableCache: { key: string; ok: boolean; error: string | null } | null = null;
  /**
   * Does the binary on disk actually execute on this host? Probed with `-keygen` (the same invocation
   * key generation uses; output is discarded). A corrupt/truncated/wrong-arch file exists but is not
   * installed in any useful sense — callers must replace it, not spawn it and report "running".
   * Cached on size+mtime so status polls do not spawn the core every time.
   */
  runnable(): { ok: boolean; error: string | null } {
    let key = '';
    try {
      const st = fs.statSync(this.binaryPath);
      if (!st.isFile()) return { ok: false, error: 'not installed' };
      key = `${st.size}:${st.mtimeMs}`;
    } catch {
      return { ok: false, error: 'not installed' };
    }
    if (this.runnableCache?.key === key) return { ok: this.runnableCache.ok, error: this.runnableCache.error };
    let ok = false;
    let error: string | null = null;
    try {
      fs.accessSync(this.binaryPath, fs.constants.X_OK);
      const out = execFileSync(this.binaryPath, ['-keygen'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
      ok = /Master Public Key:/.test(out);
      if (!ok) error = 'binary ran but did not answer -keygen like a Sudoku core';
    } catch (e: any) {
      error = e?.code || (e as Error).message;
    }
    this.runnableCache = { key, ok, error };
    return { ok, error };
  }

  private get checksumFile(): string {
    return `${this.binaryPath}.sha256`;
  }
  /** SHA-256 recorded when the current binary was installed (tarball hash), if any. */
  recordedChecksum(): string | null {
    try {
      const m = /([a-f0-9]{64})/.exec(fs.readFileSync(this.checksumFile, 'utf8'));
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  private getState(key: string): string | null {
    return this.settings.getState(`sudoku.${key}`);
  }
  private setState(key: string, value: string): void {
    this.settings.setState(`sudoku.${key}`, value);
  }

  /** The config the core is actually running with (parsed copy) — used by the Sudoku self-test. Read-only. */
  coreConfig(): any | null {
    try {
      return JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    } catch {
      return null;
    }
  }

  port(): number {
    const v = this.getState('port');
    const n = v ? Number(v) : DEFAULT_PORT;
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
  }
  setPort(p: number): void {
    this.setState('port', String(p));
    // Links carry host:port, so every cached one is stale for the new listener.
    this.clearLinkCache();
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
    if (!this.runnable().ok) await this.installBinary();
    const out = execFileSync(this.binaryPath, ['-keygen'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
    const mPub = /Master Public Key:\s*([0-9a-fA-F]+)/.exec(out);
    const mPriv = /Master Private Key:\s*([0-9a-fA-F]+)/.exec(out);
    if (!mPub || !mPriv) throw new Error('failed to parse keygen output');
    pub = mPub[1].trim();
    priv = mPriv[1].trim();
    this.setState('masterPublicKey', this.box.encrypt(pub));
    this.setState('masterPrivateKey', this.box.encrypt(priv));
    // The master key is part of every link's key; a new pair invalidates every cached link.
    this.clearLinkCache();
    return { publicKey: pub, privateKey: priv };
  }

  /**
   * Install (or replace) the core binary. A present-but-unrunnable file (corrupt download, wrong arch,
   * truncated copy) is replaced, never kept. The tarball is checksum-verified when a checksum is known:
   * SUDOKU_SHA256 (operator pin) wins, else a `<asset>.sha256` sidecar from the same release when the
   * release publishes one; when neither exists the download is still recorded (hash written next to the
   * binary) and the extracted binary must pass the runnable probe before it replaces anything.
   */
  async installBinary(): Promise<void> {
    const probe = this.runnable();
    if (probe.ok) return;
    const asset = sudokuAsset();
    if (!asset) throw new Error(`Sudoku core has no build for ${process.platform}/${process.arch} handled by this panel`);
    const url = sudokuReleaseUrl(asset);
    this.logs.event('info', 'sudoku', this.installed() ? `sudoku binary is not runnable (${probe.error}); replacing it` : `downloading sudoku binary (${asset})`);
    const tmp = path.join(os.tmpdir(), `sudoku-${Date.now()}.tar.gz`);
    const extractDir = path.join(this.binDir, `.sudoku-extract-${Date.now()}`);
    try {
      const got = this.opts.fetchTarball ? await this.opts.fetchTarball(url, tmp) : await download(url, tmp, { timeout: 120000 });
      const expected = await this.expectedTarballSha256(url, asset);
      if (expected && got.sha256 !== expected) {
        throw new Error(`Sudoku tarball checksum mismatch (expected ${expected}, got ${got.sha256}) — refusing to run it`);
      }
      if (!expected) this.logs.event('warn', 'sudoku', 'no published checksum for the Sudoku tarball; recording the downloaded SHA-256 and probing the binary before use');
      fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      execFileSync('tar', ['-xzf', tmp, '-C', extractDir], { stdio: 'ignore', timeout: 60000 });
      const found = findFile(extractDir, 'sudoku');
      if (!found) throw new Error('sudoku binary not found after extraction');
      fs.chmodSync(found, 0o755);
      // Probe the candidate in place: only a binary that executes on this host may replace the old file.
      const candidate = `${this.binaryPath}.new`;
      fs.copyFileSync(found, candidate);
      fs.chmodSync(candidate, 0o755);
      try {
        const out = execFileSync(candidate, ['-keygen'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
        if (!/Master Public Key:/.test(out)) throw new Error('downloaded sudoku binary did not answer -keygen like a Sudoku core');
      } catch (e) {
        fs.rmSync(candidate, { force: true });
        throw new Error(`downloaded sudoku binary is not runnable on this host: ${(e as Error).message}`);
      }
      fs.renameSync(candidate, this.binaryPath);
      this.runnableCache = null;
      fs.writeFileSync(this.checksumFile, `${got.sha256}  ${asset} v${SUDOKU_CORE_VERSION}
`, { mode: 0o600 });
      this.logs.event('info', 'sudoku', `sudoku binary installed (${asset}${expected ? ', SHA-256 verified' : ''})`);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (!this.runnable().ok) throw new Error('sudoku binary is not runnable after installation');
  }

  private async expectedTarballSha256(url: string, asset: string): Promise<string | null> {
    const pin = (process.env.SUDOKU_SHA256 || '').trim().toLowerCase();
    if (/^[a-f0-9]{64}$/.test(pin)) return pin;
    if (pin) throw new Error('SUDOKU_SHA256 is set but is not a SHA-256 hex digest');
    try {
      const r = await httpGet(`${url}.sha256`, { timeout: 15000, maxBytes: 64 * 1024 });
      if (r.status === 200) {
        const m = /([a-f0-9]{64})/i.exec(r.body.toString('utf8'));
        if (m) return m[1].toLowerCase();
      }
    } catch {
      /* no sidecar: fall through to recorded-hash + runnable probe */
    }
    void asset;
    return null;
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
        key: this.decryptKey(String(u.key ?? '')),
        bandwidth: (Array.isArray(u.bandwidth) && u.bandwidth.length === 2 ? [Number(u.bandwidth[0]) || 0, Number(u.bandwidth[1]) || 0] : [0, 0]) as [number, number],
        data: Number(u.data) || 0,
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
    // Any user write can rotate a key, block, expire or delete the account: no cached link may survive it.
    this.clearLinkCache();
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
        // The core reads bandwidth as [server->client, client->server] (download first); the panel
        // stores the user's upload first, so translate here instead of writing the pair as-is.
        bandwidth: coreBandwidth(u.bandwidth),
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

  /** Controller answered /version (the core's own API), with a short bound. */
  private async controllerReady(): Promise<boolean> {
    if (this.opts.probeController) return this.opts.probeController().catch(() => false);
    try {
      const v = await this.fetchVersion();
      return !!v;
    } catch {
      return false;
    }
  }

  /** Something is listening on the Sudoku port (passive /proc check where available, else a TCP connect). */
  private async listenerReady(port: number): Promise<boolean> {
    if (this.opts.probeListener) return this.opts.probeListener(port).catch(() => false);
    const ports = listeningPorts();
    if (ports.size) return ports.has(port);
    return (await tcpProbe('127.0.0.1', port, 500)).ok;
  }

  /**
   * Re-verify a core believed to be running. A controller that stopped answering or a listener that
   * vanished lowers the state to 'error' — "running" must never be a spawn-time memory. Returns the
   * (possibly lowered) state. Does not restart anything; the crash handler / admin action owns that.
   */
  async verifyRunning(): Promise<SudokuState> {
    if (this.state !== 'running') return this.state;
    const [controller, listener] = await Promise.all([this.controllerReady(), this.listenerReady(this.port())]);
    if (this.state === 'running' && (!controller || !listener)) {
      this.state = 'error';
      this.lastError = !controller ? 'controller stopped answering' : `nothing is listening on port ${this.port()}`;
      this.logs.event('error', 'sudoku', `sudoku health check failed: ${this.lastError}`);
    }
    return this.state;
  }

  async start(): Promise<void> {
    if (this.proc && this.state === 'running') return;
    this.acquireLock();
    if (!this.runnable().ok) await this.installBinary();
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
    // Spawned is not running: the state stays 'starting' until the controller answers AND the proxy
    // port is listening. Only then may links be issued or the UI say the core is up.
    this.state = 'starting';
    this.startedAt = null;
    this.lastError = null;
    this.startExpiryTimer();
    let exited = false;
    child.on('exit', (code, signal) => {
      exited = true;
      if (this.stopping) {
        this.state = 'stopped';
        this.proc = null;
        this.pid = null;
        return;
      }
      const wasStarting = this.state === 'starting';
      this.state = 'error';
      if (!wasStarting || !this.lastError) this.lastError = `exited code=${code} signal=${signal}`;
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
      exited = true;
      this.lastError = e.message;
      this.state = 'error';
      this.logs.event('error', 'sudoku', `sudoku spawn error: ${e.message}`);
    });
    const timeoutMs = this.opts.startTimeoutMs ?? Number(process.env.SUDOKU_START_TIMEOUT_MS) ?? 10000;
    const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000);
    let controller = false;
    let listener = false;
    while (Date.now() < deadline && !exited && this.proc === child && !this.stopping) {
      [controller, listener] = await Promise.all([this.controllerReady(), this.listenerReady(this.port())]);
      if (controller && listener) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.proc === child && !exited && controller && listener) {
      this.state = 'running';
      this.startedAt = Date.now();
      this.lastError = null;
      this.logs.event('info', 'sudoku', `sudoku running (controller ok, listening on ${this.port()})`);
    } else if (this.proc === child && !this.stopping) {
      // Alive but not serving (bind failure, controller dead): say so and kill it, so the crash
      // recovery above retries from a clean state instead of leaving a zombie "running" core.
      this.state = 'error';
      this.lastError = exited
        ? this.lastError || 'core exited during startup'
        : `core did not become ready: controller ${controller ? 'ok' : 'not answering'}, listener on ${this.port()} ${listener ? 'ok' : 'missing'}`;
      this.logs.event('error', 'sudoku', this.lastError);
      if (!exited) {
        try { child.kill('SIGTERM'); } catch { /* gone */ }
      }
    }
    // reset restart attempts once the process stays running for 30s
    if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
    this.stabilityTimer = setTimeout(() => {
      if (this.proc === child && this.state === 'running') this.restartAttempts = 0;
    }, 30000);
    this.stabilityTimer.unref?.();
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
    this.expiryTimer = setInterval(() => { void this.enforceExpiry().catch((e) => this.logs.event('warn', 'sudoku', `expiry enforcement failed: ${(e as Error).message}`)); }, 60_000);
    this.expiryTimer.unref();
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
      key,
      bandwidth: [input.bandwidthUp ?? 0, input.bandwidthDown ?? 0],
      data: input.data ?? 0,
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
    if (patch.alias !== undefined) u.alias = patch.alias;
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

  /** Last `lines` lines of the core log (diagnostics only; never contains user keys). */
  recentLog(lines = 120): string {
    try {
      const raw = fs.readFileSync(this.logFile, 'utf8');
      return raw.split('\n').slice(-Math.max(1, lines)).join('\n');
    } catch {
      return '';
    }
  }

  userCount(): number {
    return this.readUsers().length;
  }

  /**
   * Push one panel user into the Sudoku core. `bandwidthUp`/`bandwidthDown` are the per-account Mbps caps the core
   * itself shapes against — every device of that account shares them, which is exactly the "one limit per user"
   * rule the panel promises (0 = unlimited).
   */
  async syncUser(input: { username: string; quotaBytes: number; expireAt: number | null; allowed: boolean; canConnect: boolean; bandwidthUp?: number; bandwidthDown?: number }): Promise<SudokuUser | null> {
    return this.withLock(async () => {
      const users = this.readUsers();
    const idx = users.findIndex((u) => u.alias === input.username);
    const data = input.quotaBytes > 0 ? input.quotaBytes / 1e9 : 0;
    const expiresAt = input.expireAt ?? 0;
    const blocked = !input.allowed || !input.canConnect || (expiresAt > 0 && expiresAt < Date.now());
    // undefined = "leave the stored caps alone" (a periodic sync must never wipe a limit set from the form)
    const bandwidth: [number, number] | null =
      input.bandwidthUp === undefined && input.bandwidthDown === undefined
        ? null
        : [Math.max(0, Math.round(input.bandwidthUp ?? 0)), Math.max(0, Math.round(input.bandwidthDown ?? 0))];
    if (!input.allowed) {
      if (idx >= 0 && !users[idx].blocked) {
        users[idx].blocked = true;
        this.writeUsers(users);
        const cfgChanged = this.writeConfig();
        if (cfgChanged && this.state === 'running') await this.restart();
      }
      return idx >= 0 ? users[idx] : null;
    }
    if (idx >= 0) {
      const u = users[idx];
      const changed =
        u.data !== data ||
        u.expiresAt !== expiresAt ||
        u.blocked !== blocked ||
        (bandwidth !== null && ((u.bandwidth?.[0] ?? 0) !== bandwidth[0] || (u.bandwidth?.[1] ?? 0) !== bandwidth[1]));
      if (changed) {
        u.data = data;
        u.expiresAt = expiresAt;
        u.blocked = blocked;
        if (bandwidth) u.bandwidth = bandwidth;
        users[idx] = u;
        this.writeUsers(users);
        const cfgChanged = this.writeConfig();
        if (cfgChanged && this.state === 'running') await this.restart();
      }
      return users[idx];
    }
    if (!this.masterPrivateKey()) await this.ensureKeys();
    const priv = this.masterPrivateKey()!;
    const out = execFileSync(this.binaryPath, ['-keygen', '-more', priv], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GODEBUG: 'multipathtcp=0' } });
    const m = /Split Private Key:\s*([0-9a-fA-F]+)/.exec(out);
    if (!m) throw new Error('failed to generate user key');
    const key = m[1].trim();
    const user: SudokuUser = {
      id: randomToken(8),
      alias: input.username,
      key,
      bandwidth: bandwidth ?? [0, 0],
      data,
      blocked,
      createdAt: Date.now(),
      expiresAt
    };
    users.push(user);
    this.writeUsers(users);
    const cfgChanged = this.writeConfig();
    if (cfgChanged && this.state === 'running') await this.restart();
    return user;
    });
  }

  async status(): Promise<SudokuStatus> {
    if (this.state === 'running') await this.verifyRunning();
    const live = await this.safeLive();
    const users = (live.users?.users ?? null) as LiveUser[] | null;
    const summary = summarizeTraffic(live.traffic, users);
    const version = await this.safeVersion();
    return {
      installed: this.installed(),
      runnable: this.runnable().ok,
      asset: sudokuAsset(),
      binaryPath: this.binaryPath,
      version,
      state: this.state,
      pid: this.pid,
      startedAt: this.startedAt,
      lastError: this.lastError,
      port: this.port(),
      controllerPort: this.controllerPort(),
      controllerUrl: `http://127.0.0.1:${this.controllerPort()}`,
      masterPublicKey: this.masterPublicKey(),
      users: this.readUsers(),
      live: live.users ? { count: live.users.count, active: live.users.active, up: live.users.up, down: live.users.down, users: live.users.users } : null,
      traffic: summary.traffic,
      trafficSource: summary.source,
      // A spawned child is not a working core: only an answer from the controller proves it.
      controllerOk: version !== null,
      controllerError: live.error,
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
  private async safeLive(): Promise<{ users: any; traffic: any; memory: any; error: string | null }> {
    const out: { users: any; traffic: any; memory: any; error: string | null } = { users: null, traffic: null, memory: null, error: null };
    const fail = (what: string, e: unknown) => { out.error ??= `${what}: ${(e as Error)?.message ?? String(e)}`; };
    try { out.users = await this.fetchUsers(); } catch (e) { fail('controller /users', e); }
    try { out.traffic = await this.fetchTraffic(); } catch (e) { fail('controller /traffic', e); }
    try { out.memory = await this.fetchMemory(); } catch (e) { fail('controller /memory', e); }
    return out;
  }

  async exportLink(publicHost: string): Promise<string> {
    // `-export-link` on a *server* config packs config.key — the master PUBLIC key — into the link.
    // A client built from it has no user identity, so the core rejects the handshake or falls back
    // (open TCP, no traffic, nothing attributed). Only a per-user link can authenticate.
    void publicHost;
    throw new Error('a server link carries the master public key and cannot authenticate any user — export the link of a specific user instead');
  }

  exportUserLink(userId: string, publicHost: string): string {
    const users = this.readUsers();
    const u = users.find((x) => x.id === userId);
    if (!u) throw new Error('user not found');
    // The core rejects a blocked or expired user after the handshake, which the client sees as a
    // connection that never carries traffic; do not hand out a link that cannot work.
    if (u.blocked) throw new Error('user is blocked: the core rejects this key, so the link would carry no traffic');
    if (u.expiresAt && u.expiresAt < Date.now()) throw new Error('user is expired: the core rejects this key, so the link would carry no traffic');
    // A user link must carry the user's private key. Handing out a link whose key is the master
    // public key (or any non-hex/odd length value) produces a client that can never authenticate:
    // the core sees an unknown handshake and either drops it or sends it to the fallback address.
    assertUserLinkKey(u.key, this.masterPublicKey());
    if (!this.installed()) throw new Error('not installed');
    // Everything that changes the minted link is in this key: user, their private key, the advertised
    // endpoint and the master key. A hit therefore cannot be a link for another user, host or key pair.
    const cacheKey = createHash('sha256')
      .update([u.id, u.key, publicHost, String(this.port()), this.masterPublicKey() ?? ''].join('\u0000'))
      .digest('hex');
    const cached = this.linkCache.get(cacheKey);
    if (cached && Date.now() - cached.at < LINK_TTL_MS) return cached.link;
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
      const link = m[1].trim();
      if (this.linkCache.size >= LINK_CACHE_MAX) {
        let oldestKey: string | null = null;
        let oldestAt = Infinity;
        for (const [k, v] of this.linkCache) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
        if (oldestKey) this.linkCache.delete(oldestKey);
      }
      this.linkCache.set(cacheKey, { at: Date.now(), link });
      return link;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * The core's config takes bandwidth as [server->client, client->server] in Mbps; the panel stores
 * the pair as [upload, download]. Translate on the way out, so stored users keep their meaning.
 */
export function coreBandwidth(bandwidth: [number, number]): [number, number] {
  // 0 means unlimited in the core; anything missing or negative becomes 0 rather than a cap.
  const clamp = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  return [clamp(bandwidth?.[1]), clamp(bandwidth?.[0])];
}

export interface TrafficSummary {
  traffic: { up: number; down: number; upTotal: number; downTotal: number } | null;
  source: 'controller' | 'users' | null;
}

/**
 * In server mode the core starts its controller without a Tracker (only client mode passes one),
 * so GET /traffic streams {up:0,down:0,upTotal:0,downTotal:0} for the life of the process while
 * GET /users still carries the real per-user counters. Showing that stream as "0 B/s" makes a busy
 * server look dead. Use the controller's stream only when it has numbers, otherwise sum the real
 * per-user counters and report where the figure came from. Nothing is estimated: every number here
 * is a counter the core itself reported.
 */
export function summarizeTraffic(traffic: any, users: LiveUser[] | null): TrafficSummary {
  const n = (v: any) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  if (traffic && (n(traffic.upTotal) > 0 || n(traffic.downTotal) > 0)) {
    return {
      traffic: { up: n(traffic.up), down: n(traffic.down), upTotal: n(traffic.upTotal), downTotal: n(traffic.downTotal) },
      source: 'controller'
    };
  }
  if (users && users.length) {
    const t = { up: 0, down: 0, upTotal: 0, downTotal: 0 };
    for (const u of users) {
      t.up += n(u.up);
      t.down += n(u.down);
      t.upTotal += n(u.upTotal);
      t.downTotal += n(u.downTotal);
    }
    return { traffic: t, source: 'users' };
  }
  return { traffic: null, source: null };
}

/**
 * A user link is built from a *client* config, so its key must be that user's private key
 * (32 or 64 bytes, 64/128 hex). The server config's key is the master public key: a link carrying
 * it has no user identity, and the core treats the connection as unknown — it drops it, or with
 * suspicious_action=fallback turns it into an open TCP connection with zero traffic and zero
 * attribution. That is exactly the "connected but nothing works" report, so refuse it here.
 */
export function assertUserLinkKey(key: string, masterPublicKey: string | null): void {
  const k = String(key || '').trim().toLowerCase();
  if (!/^([0-9a-f]{64}|[0-9a-f]{128})$/.test(k)) {
    throw new Error('user key is not a hex private key (32 or 64 bytes) — the exported link could not authenticate');
  }
  if (masterPublicKey && k === String(masterPublicKey).trim().toLowerCase()) {
    throw new Error('user key equals the master public key — the exported link could not authenticate any user');
  }
}

/** Ports the kernel reports as LISTEN, read from /proc — passive, no socket is opened. */
function listeningPorts(): Set<number> {
  const out = new Set<number>();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt = '';
    try {
      txt = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of txt.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue; // 0A = LISTEN
      const port = parseInt(cols[1].split(':').pop() || '', 16);
      if (Number.isFinite(port)) out.add(port);
    }
  }
  return out;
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
