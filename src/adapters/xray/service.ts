import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { AdapterUser, Capability, ConfigEntry, Endpoint, Health, ProtocolAdapter, StatusLabel } from '../types.js';
import { ensureXray, xrayAsset, type XrayBinary } from './binary.js';
import { availability, findProfile } from '../../profiles/registry.js';
import { buildServerConfig, clientVariants, edgeCapable, entryFromParams, outboundFromParams, paramsFor, parseShareLink, rawPiped, type InboundRow, type RealityKeys, type Variant, type XrayParams } from './config.js';
import { freePort, tcpProbe } from '../../utils/net.js';

export type XrayState = 'idle' | 'installing' | 'starting' | 'running' | 'crashed' | 'stopped' | 'error';

/**
 * A loopback connection test proves the panel→gateway→core path on this host only; it says nothing about
 * the public address, the edge, or a phone client. Results older than this are stale evidence and must not
 * keep a protocol labelled "fully operational" (tests re-run every 6 h, so 24 h = four missed cycles).
 */
export const TEST_RESULT_MAX_AGE_MS = 24 * 3600_000;
export function testResultFresh(r: { at: number } | null | undefined, now = Date.now()): boolean {
  return !!r && Number.isFinite(r.at) && now - r.at >= 0 && now - r.at <= TEST_RESULT_MAX_AGE_MS;
}

/**
 * Subscription issuance grace: while the core is restarting (starting/installing/crashed with a restart
 * already scheduled) configs keep being issued for this long after it last ran, because an empty
 * subscription makes several clients wipe the profile, and the configs become valid again seconds later.
 * The same bound covers first boot: while the binary is actively installing / the core is starting for
 * the first time, configs are issued (they become valid when the core comes up, seconds later) instead
 * of an empty subscription. A core that is stopped, in error, or has been down past the grace issues
 * nothing: handing out configs for a dead core is exactly the "everything is in the subscription,
 * nothing connects" failure.
 */
export const ISSUANCE_GRACE_MS = 5 * 60_000;

export interface XrayDeps {
  dataDir: string;
  listInbounds(): InboundRow[];
  probe(): { uuid: string; password: string };
  egressLink(): string;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  /** Called before Xray is restarted so traffic counters can be collected first (Xray stats reset on restart). */
  beforeRestart?(): Promise<void>;
  /** Last real connection test per inbound tag. */
  testResults(): Record<string, { ok: boolean; at: number; error?: string | null }>;
  remark(user: AdapterUser, ib: InboundRow, ep: Endpoint, variant: Variant): string;
  /** REALITY key pair (decrypted). */
  reality(): RealityKeys | null;
  basePath: string;
  /** Admin per-profile switch (profile_settings); absent = enabled. */
  profileEnabled?(id: string): boolean;
  /** Direct TLS: the panel holds a certificate for raw VLESS+TLS (Settings → Security). */
  directTls?(): boolean;
  /** Test seam: install/locate the core binary (default: ensureXray). */
  ensureBinary?(): Promise<XrayBinary>;
  /** Test seam: binary-install retry delays (default: 5 s → 5 min backoff, capped, retrying until success). */
  binaryRetryDelaysMs?: number[];
}

/** How the single-port gateway reaches one inbound. */
export interface GatewayRoute {
  port: number;
  tag: string;
  protocol: string;
  /** upgrade = WS/HTTPUpgrade (HTTP Upgrade handled by the panel); grpc = h2c streams by service name;
   *  pipe = whole TCP connection with a PROXY v1 header (XHTTP by path prefix, REALITY by TLS SNI). */
  kind: 'upgrade' | 'grpc' | 'pipe';
  sni?: string;
  /** REALITY route: an unmatched SNI may be handed to it (it borrows a real site's handshake). A raw-TLS route
   *  (the panel's own certificate) must never be a fallback — the client would fail certificate verification. */
  realityFallback?: boolean;
}

export class XrayAdapter implements ProtocolAdapter {
  readonly id = 'xray';
  readonly label = 'Xray-core';
  readonly protocols = ['vless', 'vmess', 'trojan', 'shadowsocks'];
  state: XrayState = 'idle';
  binary: XrayBinary | null = null;
  lastError: string | null = null;
  startedAt: number | null = null;
  /** Last moment the core was verified running (API port answering); drives the issuance grace. */
  lastRunningAt: number | null = null;
  /** First start attempt of this process; drives the bounded first-boot issuance grace. */
  firstStartAt: number | null = null;
  restarts = 0;
  apiPort = 0;
  private ports = new Map<string, number>();
  private proc: ChildProcess | null = null;
  private stopping = false;
  private users: AdapterUser[] = [];
  private lastConfigHash = '';
  private applyTimer: NodeJS.Timeout | null = null;
  private syncPromise: Promise<void> | null = null;
  private syncFinish: (() => void) | null = null;
  private syncQueued = false;
  private applying: Promise<void> | null = null;
  private backoff = 1000;
  private binaryRetryTimer: NodeJS.Timeout | null = null;
  private binaryRetryAttempt = 0;
  private startPromise: Promise<void> | null = null;
  private output: string[] = [];
  readonly configFile: string;

  constructor(private readonly d: XrayDeps) {
    this.configFile = path.join(d.dataDir, 'xray', 'config.json');
  }

  async detectCapability(): Promise<Capability> {
    const reasons: string[] = [];
    if (!xrayAsset() && !process.env.XRAY_BIN) reasons.push(`No official Xray-core build for ${process.platform}/${process.arch}`);
    if (this.state === 'error' && this.lastError) reasons.push(this.lastError);
    return { supported: reasons.length === 0, reasons: reasons.length ? reasons : ['Userland binary on loopback; reached through the panel port (WebSocket / HTTPUpgrade).'] };
  }

  health(): Health {
    return { running: this.state === 'running', detail: this.state === 'running' ? `Xray ${this.binary?.version} pid ${this.proc?.pid}` : this.lastError || this.state, checkedAt: Date.now() };
  }

  /** Status label for one protocol (or the adapter overall when omitted). */
  status(protocol?: string): StatusLabel {
    if (this.state !== 'running') return 'service_offline';
    const tests = this.d.testResults();
    const inbounds = this.d.listInbounds().filter((i) => i.enabled && (!protocol || i.protocol === protocol));
    if (!inbounds.length) return 'configuration_only';
    const results = inbounds.map((i) => tests[i.tag]).filter(Boolean);
    const fresh = results.filter((r) => testResultFresh(r));
    if (!fresh.length) return 'not_tested'; // no test, or only stale ones: never "fully operational" on old evidence
    if (fresh.some((r) => !r.ok)) return fresh.some((r) => r.ok) ? 'partially_supported' : 'service_offline';
    if (fresh.length < inbounds.length) return 'partially_supported';
    // Shadowsocks is verified with an Xray client only (v2ray-plugin based apps not verified)
    if (protocol === 'shadowsocks') return 'partially_supported';
    return 'fully_operational';
  }

  /** Map of transport path → loopback port, used by the panel gateway. */
  /** Routing table for the gateway. Keys: transport path (WS/HU/XHTTP), `/<service>` (gRPC) or `sni:<name>` (REALITY). */
  routes(): Map<string, GatewayRoute> {
    if (this.state !== 'running') return new Map();
    if (this.routeCache && this.routeCache.at > Date.now() - 1000) return this.routeCache.map;
    const m = new Map<string, GatewayRoute>();
    // A key claimed by two different inbounds (duplicate REALITY/TLS SNI or duplicate path) is
    // ambiguous: poison it (no route at all) instead of silently letting the last inbound win.
    const poisoned = new Set<string>();
    const setRoute = (key: string, route: GatewayRoute) => {
      const prev = m.get(key);
      if (poisoned.has(key)) return;
      if (prev && prev.tag !== route.tag) { m.delete(key); poisoned.add(key); return; }
      m.set(key, route);
    };
    for (const ib of this.d.listInbounds()) {
      const port = this.ports.get(ib.tag);
      if (!ib.enabled || !port) continue;
      if (ib.settings.security === 'reality') {
        if (!this.d.reality()) continue;
        const sni = ib.settings.sni || (ib.settings.target || '').split(':')[0];
        // realityFallback: an unknown SNI is handed to REALITY (which borrows the real site's handshake)
        setRoute(`sni:${sni.toLowerCase()}`, { port, tag: ib.tag, protocol: ib.protocol, kind: 'pipe', sni, realityFallback: true });
      } else if (ib.settings.security === 'tls' && ib.transport === 'raw') {
        // the panel's own certificate, terminated by Xray: routed by the exact SNI only (never a fallback: a wrong
        // certificate would fail the handshake in the client's face)
        const sni = (ib.settings.tlsSni || '').toLowerCase();
        if (!sni) continue;
        setRoute(`sni:${sni}`, { port, tag: ib.tag, protocol: ib.protocol, kind: 'pipe', sni });
      } else if (ib.transport === 'grpc') setRoute(ib.path, { port, tag: ib.tag, protocol: ib.protocol, kind: 'grpc' });
      else setRoute(ib.path, { port, tag: ib.tag, protocol: ib.protocol, kind: rawPiped(ib) ? 'pipe' : 'upgrade' });
    }
    this.routeCache = { at: Date.now(), map: m };
    return m;
  }
  private routeCache: { at: number; map: Map<string, GatewayRoute> } | null = null;

  buildConfigs(user: AdapterUser, endpoints: Endpoint[], onlyInbounds?: Set<number>): ConfigEntry[] {
    const out: ConfigEntry[] = [];
    const inbounds = this.d.listInbounds();
    for (const ep of endpoints) {
      const cap = endpointCapability(ep);
      for (const ib of inbounds) {
        if (onlyInbounds && !onlyInbounds.has(ib.id)) continue;
        if (!ib.enabled || !user.allowedProtocols.includes(ib.protocol)) continue;
        if (ib.settings.security === 'reality' && !ib.settings.realityPublicKey) continue;
        // Gate on what the endpoint can really carry, not only on the httpOnly flag: a TLS endpoint that is
        // not the panel itself (custom CDN server, linkTls) terminates TLS in front of the gateway, so
        // gRPC+TLS, REALITY and raw TLS can never reach their inbounds through it and XHTTP is packet-up only.
        if (!endpointCanServe(ep, ib)) continue;
        for (const rawVariant of clientVariants(ib, cap === 'edge')) {
          // raw VLESS+TLS (the panel's own certificate) is labelled by its real security, not as plain TCP
          const v = ib.settings.security === 'tls' && ib.transport === 'raw' ? { ...rawVariant, label: 'TCP-TLS' } : rawVariant;
          const profile = profileFor(ib, v, ep);
          // version gate: a profile the installed core cannot serve is not offered (reason via /api/admin/profiles)
          if (profile && this.binary && !availability(profile, this.binary.version, { directTls: this.d.directTls?.() ?? false }).active) continue;
          if (profile && this.d.profileEnabled && !this.d.profileEnabled(profile.id)) continue;
          const e = entryFromParams(paramsFor(user, ib, ep, this.d.remark(user, ib, ep, v), v), ib.tag, ep);
          if (profile) e.profileId = profile.id;
          out.push(e);
        }
      }
    }
    return out;
  }

  /**
   * Whether Xray configs may be issued right now: the core is running, it is mid-restart inside the
   * issuance grace, or it is in its first install/start inside the same bound (see ISSUANCE_GRACE_MS).
   * Everything else — install failed (error), stopped, down past the grace — issues nothing rather
   * than dead configs. First boot must not issue an empty subscription: a fresh install downloads the
   * binary after the panel port opens, and a client importing then would wipe its profile.
   */
  issuable(now = Date.now()): boolean {
    if (this.state === 'running') return true;
    if (this.state !== 'starting' && this.state !== 'installing' && this.state !== 'crashed') return false;
    if (this.lastRunningAt) return now - this.lastRunningAt <= ISSUANCE_GRACE_MS;
    // never ran yet: only while actively installing/starting, bounded from the first start attempt
    if (this.state === 'crashed' || !this.firstStartAt) return false;
    return now - this.firstStartAt <= ISSUANCE_GRACE_MS;
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.stopping = false;
    if (!this.firstStartAt) this.firstStartAt = Date.now();
    if (this.binaryRetryTimer) {
      clearTimeout(this.binaryRetryTimer);
      this.binaryRetryTimer = null;
    }
    if (!this.binary) {
      this.state = 'installing';
      try {
        this.binary = this.d.ensureBinary ? await this.d.ensureBinary() : await ensureXray(this.d.dataDir, { log: (m) => this.d.log('info', `[xray] ${m}`) });
        this.binaryRetryAttempt = 0;
      } catch (e) {
        this.state = 'error';
        this.lastError = `Xray binary unavailable: ${(e as Error).message}`;
        this.d.log('error', this.lastError);
        // A first-boot download failure (network not up yet, GitHub unreachable from the host) must not be
        // permanent: retry the install with backoff until it succeeds or the panel stops the service.
        this.scheduleBinaryRetry();
        return;
      }
    }
    await this.apply(true);
  }

  private scheduleBinaryRetry(): void {
    if (this.stopping || this.binary || this.binaryRetryTimer) return;
    const delays = this.d.binaryRetryDelaysMs?.length ? this.d.binaryRetryDelaysMs : [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
    const delay = delays[Math.min(this.binaryRetryAttempt, delays.length - 1)];
    this.binaryRetryAttempt++;
    this.d.log('warn', `[xray] retrying the binary install in ${Math.round(delay / 1000)}s (attempt ${this.binaryRetryAttempt})`);
    this.binaryRetryTimer = setTimeout(() => {
      this.binaryRetryTimer = null;
      if (!this.stopping && !this.binary) void this.start().catch((e) => this.d.log('error', `[xray] start failed: ${(e as Error).message}`));
    }, delay);
    this.binaryRetryTimer.unref();
  }

  /** Called at the very start of a shutdown so an Xray exit is not treated as a crash. */
  markStopping() {
    this.stopping = true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.binaryRetryTimer) {
      clearTimeout(this.binaryRetryTimer);
      this.binaryRetryTimer = null;
    }
    if (this.applyTimer) {
      clearTimeout(this.applyTimer);
      this.applyTimer = null;
    }
    // a caller waiting on a debounced sync must not wait forever because the timer was cancelled
    this.syncQueued = false;
    this.syncFinish?.();
    await this.kill();
    this.state = 'stopped';
  }

  /**
   * Debounced user sync. Every caller shares one promise: clearing a timer (a second sync arriving inside the
   * 300 ms window, or stop()) used to leave the previous caller's promise unresolved forever, which in turn froze
   * `PanelCore.syncAdapters` and stopped every later user change from reaching Xray.
   */
  async sync(users: AdapterUser[]): Promise<void> {
    this.users = users;
    if (!this.binary) return;
    if (this.syncPromise) {
      this.syncQueued = true;
      return this.syncPromise;
    }
    this.syncPromise = new Promise<void>((resolve) => {
      this.syncFinish = () => {
        if (!this.syncPromise) return;
        this.syncPromise = null;
        this.syncFinish = null;
        resolve();
        if (this.syncQueued) {
          this.syncQueued = false;
          void this.sync(this.users).catch((e) => this.d.log('warn', `[xray] sync failed: ${(e as Error).message}`));
        }
      };
      this.applyTimer = setTimeout(() => {
        this.applyTimer = null;
        this.apply(false)
          .catch((e) => this.d.log('warn', `[xray] sync failed: ${(e as Error).message}`))
          .finally(() => this.syncFinish?.());
      }, 300);
    });
    return this.syncPromise;
  }

  /** Validates a configuration with `xray run -test`. */
  testConfig(file: string): Promise<{ ok: boolean; output: string }> {
    return new Promise((resolve) => {
      execFile(this.binary!.path, ['run', '-test', '-c', file], { timeout: 30000 }, (err, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim().split('\n').slice(-8).join('\n');
        resolve({ ok: !err, output });
      });
    });
  }

  private egressOutbound(): Record<string, unknown> | null {
    const link = this.d.egressLink();
    if (!link) return null;
    try {
      if (link.startsWith('{')) {
        const o = JSON.parse(link);
        if (!o || typeof o !== 'object' || !o.protocol) throw new Error('JSON outbound needs a "protocol"');
        delete o.tag;
        if (o.proxySettings || o.streamSettings?.sockopt?.dialerProxy) throw new Error('chained outbounds are not allowed');
        return o;
      }
      return outboundFromParams(parseShareLink(link), 'egress');
    } catch (e) {
      this.d.log('warn', `[xray] egress ignored: ${(e as Error).message}`);
      return null;
    }
  }

  async apply(force: boolean): Promise<void> {
    if (this.applying) await this.applying.catch(() => undefined);
    this.applying = this.doApply(force);
    try {
      await this.applying;
    } finally {
      this.applying = null;
    }
  }

  private async doApply(force: boolean) {
    if (this.stopping || !this.binary) return;
    const inbounds = this.d.listInbounds();
    // keep ports stable across restarts when possible
    if (!this.apiPort) this.apiPort = await freePort();
    for (const ib of inbounds) if (!this.ports.has(ib.tag)) this.ports.set(ib.tag, await freePort());
    const cfg = buildServerConfig({
      inbounds: inbounds.map((i) => ({ ...i, internalPort: this.ports.get(i.tag)! })),
      users: this.users,
      apiPort: this.apiPort,
      probe: this.d.probe(),
      egress: this.egressOutbound(),
      reality: this.d.reality(),
      basePath: this.d.basePath
    });
    this.routeCache = null;
    const text = JSON.stringify(cfg, null, 2);
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    if (!force && hash === this.lastConfigHash && this.state === 'running') return;
    const { structure, clients } = splitClients(cfg);
    // Hot path: only users changed → add/remove them through the Xray API, no restart (no dropped connections)
    if (!force && this.state === 'running' && this.proc && structure === this.lastStructureHash) {
      try {
        await this.hotSync(cfg, clients);
        fs.writeFileSync(this.configFile, text, { mode: 0o600 });
        this.lastConfigHash = hash;
        this.appliedClients = clients;
        return;
      } catch (e) {
        this.d.log('warn', `[xray] live user update failed (${(e as Error).message}); restarting Xray instead`);
      }
    }
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true, mode: 0o700 });
    const candidate = this.configFile.replace(/\.json$/, '.candidate.json');
    fs.writeFileSync(candidate, text, { mode: 0o600 });
    const t = await this.testConfig(candidate);
    if (!t.ok) {
      fs.rmSync(candidate, { force: true });
      this.lastError = `Generated Xray config rejected by xray -test: ${t.output}`;
      this.d.log('error', `[xray] ${this.lastError}`);
      if (this.state !== 'running') this.state = 'error';
      return;
    }
    fs.renameSync(candidate, this.configFile);
    this.lastConfigHash = hash;
    this.lastStructureHash = structure;
    this.appliedClients = clients;
    if (this.proc && this.d.beforeRestart) await this.d.beforeRestart().catch(() => undefined);
    await this.kill();
    await this.spawnProc();
  }

  private lastStructureHash = '';
  private appliedClients = new Map<string, Map<string, string>>();

  private async hotSync(cfg: any, next: Map<string, Map<string, string>>) {
    const dir = path.join(this.d.dataDir, 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const ib of cfg.inbounds as any[]) {
      if (ib.tag === 'api') continue;
      const cur = this.appliedClients.get(ib.tag) ?? new Map<string, string>();
      const want = next.get(ib.tag) ?? new Map<string, string>();
      const remove = [...cur].filter(([email, c]) => want.get(email) !== c).map(([email]) => email);
      const add = [...want].filter(([email, c]) => cur.get(email) !== c).map(([, c]) => JSON.parse(c));
      if (remove.length) await this.apiRaw(['rmu', `-tag=${ib.tag}`, ...remove]);
      if (add.length) {
        const f = path.join(dir, `adu-${ib.tag}-${Date.now()}.json`);
        fs.writeFileSync(f, JSON.stringify({ inbounds: [{ ...ib, settings: { ...ib.settings, clients: add } }] }), { mode: 0o600 });
        try {
          await this.apiRaw(['adu', f]);
        } finally {
          fs.rmSync(f, { force: true });
        }
      }
    }
  }

  private apiRaw(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.binary!.path, ['api', args[0], `--server=127.0.0.1:${this.apiPort}`, ...args.slice(1)], { timeout: 15000 }, (err, stdout, stderr) => {
        if (err || /error|failed/i.test(stderr)) return reject(new Error((stderr || err?.message || '').trim().slice(0, 300)));
        resolve(stdout);
      });
    });
  }

  private async spawnProc() {
    // leaving 'running' for a restart: the issuance grace runs from now, not from when this core
    // originally started (a core up for hours would otherwise empty subscriptions during its restart)
    if (this.state === 'running') this.lastRunningAt = Date.now();
    this.state = 'starting';
    this.output = [];
    const p = spawn(this.binary!.path, ['run', '-c', this.configFile], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XRAY_LOCATION_ASSET: path.join(this.d.dataDir, 'bin') } });
    this.proc = p;
    const onLine = (b: Buffer) => {
      for (const line of b.toString('utf8').split('\n')) if (line.trim()) this.output.push(line.slice(0, 400));
      if (this.output.length > 60) this.output.splice(0, this.output.length - 60);
    };
    p.stdout?.on('data', onLine);
    p.stderr?.on('data', onLine);
    p.on('exit', (code, sig) => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.stopping || (p as any).__intended) return;
      this.state = 'crashed';
      if (this.startedAt) this.lastRunningAt = Date.now();
      this.lastError = `Xray exited (code ${code ?? sig}): ${this.output.slice(-3).join(' | ')}`;
      this.d.log('error', `[xray] ${this.lastError}`);
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 60000);
      setTimeout(() => {
        if (!this.stopping && !this.proc) {
          this.restarts++;
          this.spawnProc().catch(() => undefined);
        }
      }, wait).unref();
    });
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      if (!this.proc) break;
      if ((await tcpProbe('127.0.0.1', this.apiPort, 500)).ok) {
        this.state = 'running';
        this.startedAt = Date.now();
        this.lastRunningAt = this.startedAt;
        this.lastError = null;
        this.backoff = 1000;
        this.d.log('info', `[xray] running (v${this.binary!.version}, pid ${p.pid}, ${this.ports.size} inbounds)`);
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (this.proc === p && (this.state as XrayState) !== "running") {
      this.lastError = `Xray did not become ready: ${this.output.slice(-3).join(' | ')}`;
      this.state = 'error';
    }
  }

  private kill(): Promise<void> {
    const p = this.proc;
    if (!p) return Promise.resolve();
    (p as any).__intended = true;
    this.proc = null;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          p.kill('SIGKILL');
        } catch {
          /* gone */
        }
        resolve();
      }, 3000);
      p.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        p.kill('SIGTERM');
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }

  recentOutput(): string[] {
    return this.output.slice(-20);
  }

  private api(args: string[]): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.binary || this.state !== 'running') return reject(new Error('xray not running'));
      execFile(this.binary.path, ['api', ...args, `--server=127.0.0.1:${this.apiPort}`], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim().slice(0, 300)));
        try {
          resolve(stdout.trim() ? JSON.parse(stdout) : {});
        } catch {
          reject(new Error(`unexpected xray api output: ${stdout.slice(0, 200)}`));
        }
      });
    });
  }

  /** Per-client traffic since the previous call (Xray counters are reset by the query). */
  async collectTraffic(): Promise<Array<{ email: string; up: number; down: number }>> {
    const r = await this.api(['statsquery', '-pattern', 'user>>>', '-reset']);
    const map = new Map<string, { up: number; down: number }>();
    for (const s of r.stat || []) {
      const m = /^user>>>(.+)>>>traffic>>>(uplink|downlink)$/.exec(s.name || '');
      if (!m) continue;
      const e = map.get(m[1]) ?? { up: 0, down: 0 };
      if (m[2] === 'uplink') e.up += Number(s.value || 0);
      else e.down += Number(s.value || 0);
      map.set(m[1], e);
    }
    return [...map].map(([email, v]) => ({ email, ...v })).filter((x) => x.up || x.down);
  }

  /** Emails with at least one live session (Xray statsUserOnline). */
  async onlineEmails(): Promise<string[]> {
    const r = await this.api(['statsgetallonlineusers']);
    const list: string[] = r.users || r.Users || [];
    return list.map((x) => String(x).replace(/^user>>>/, '').replace(/>>>online$/, ''));
  }

  async onlineIps(email: string): Promise<Record<string, number>> {
    const r = await this.api(['statsonlineiplist', '-email', email]);
    return r.ips || {};
  }

  /**
   * Live emails with the source IPs the core has seen for each. Xray reports the set of online IPs per user (with
   * the last-seen time), not a per-connection handle; the gateway owns the per-connection count.
   * Calls are bounded: a few in parallel, never one big N+1 burst on a large online list.
   */
  async onlineDetails(): Promise<Array<{ email: string; ips: Array<{ ip: string; lastSeen: number }> }>> {
    const emails = (await this.onlineEmails()).filter((e) => e && !e.startsWith('probe'));
    const out: Array<{ email: string; ips: Array<{ ip: string; lastSeen: number }> }> = [];
    let next = 0;
    const worker = async () => {
      while (next < emails.length) {
        const email = emails[next++];
        try {
          const ips = await this.onlineIps(email);
          out.push({ email, ips: Object.entries(ips).map(([ip, lastSeen]) => ({ ip, lastSeen: Number(lastSeen) || 0 })) });
        } catch {
          /* one failing email must not hide the others */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, emails.length) }, () => worker()));
    return out;
  }

  paramsForProbe(ib: InboundRow, ep: Endpoint, variant?: Variant): XrayParams {
    const probe = this.d.probe();
    return paramsFor({ id: 0, username: 'probe', creds: { uuid: probe.uuid, password: probe.password, mtSecret: '' }, allowedProtocols: this.protocols, canConnect: true }, ib, ep, `probe-${ib.tag}`, variant ?? clientVariants(ib)[0]);
  }
}

/** Splits a server config into its structure (everything except users) and the per-inbound client lists. */
function splitClients(cfg: any): { structure: string; clients: Map<string, Map<string, string>> } {
  const clients = new Map<string, Map<string, string>>();
  const copy = JSON.parse(JSON.stringify(cfg));
  for (const ib of copy.inbounds) {
    if (!ib.settings?.clients) continue;
    const m = new Map<string, string>();
    for (const c of ib.settings.clients) m.set(c.email, JSON.stringify(c));
    clients.set(ib.tag, m);
    ib.settings.clients = [];
  }
  return { structure: crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex'), clients };
}

/**
 * What an endpoint can really carry:
 *  - internal: loopback (the panel's own test/benchmark endpoint) — raw TCP reaches the gateway as-is.
 *  - edge: TLS terminates in front of the panel (the HTTPS name, a custom TLS/CDN server, linkTls). Only
 *    plain-HTTP transports pass (WS/HTTPUpgrade, XHTTP packet-up); gRPC, REALITY and raw TLS need the raw
 *    ClientHello / HTTP/2 stream to reach the gateway and are impossible through such a front.
 *  - direct: plain TCP to the gateway (direct IP:port / A name, custom non-TLS server) — everything,
 *    including REALITY and the panel-certificate raw TLS inbound.
 */
export type EndpointCapability = 'internal' | 'edge' | 'direct';

export function endpointCapability(ep: Pick<Endpoint, 'address' | 'tls' | 'httpOnly'>): EndpointCapability {
  const a = (ep.address || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (a === 'localhost' || a === '::1' || a.startsWith('127.')) return 'internal';
  return ep.httpOnly || ep.tls ? 'edge' : 'direct';
}

/** Can this endpoint carry this inbound at all? (issuance gate; see endpointCapability) */
export function endpointCanServe(ep: Endpoint, ib: Pick<InboundRow, 'transport' | 'settings'>): boolean {
  if (endpointCapability(ep) !== 'edge') return true;
  // a TLS-terminating front never passes REALITY or the panel-certificate raw-TLS inbound (edgeCapable
  // already excludes REALITY and raw; the security check also covers a hypothetical TLS WS inbound)
  if (ib.settings.security === 'tls') return false;
  return edgeCapable(ib, ep.edgeXhttp ?? true);
}

export function profileFor(ib: Pick<InboundRow, 'protocol' | 'transport' | 'settings'>, v: Variant, ep: Pick<Endpoint, 'httpOnly' | 'tls'>) {
  // The inbound's own security wins: raw VLESS+TLS on the direct endpoint is the vless-raw-tls profile
  // (gated on the panel holding a certificate), not vless-raw-none — mapping it to 'none' made the
  // availability gate silently drop the config whenever a core binary was present.
  const sec = ib.settings.security === 'reality' ? 'reality' : ib.settings.security === 'tls' ? 'tls' : ep.httpOnly || ep.tls ? 'tls' : 'none';
  return findProfile(ib.protocol, ib.transport, sec, v.mode);
}
