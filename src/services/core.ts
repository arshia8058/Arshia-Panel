import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { DB } from '../db/database.js';
import type { SecretBox } from '../security/crypto.js';
import { randomToken } from '../security/crypto.js';
import type { SettingsService } from './settings.js';
import type { LogService } from './logging.js';
import type { ActivityService, NotificationService } from './activity.js';
import type { PublicUrlService } from './publicurl.js';
import { UserService, type UserRow } from '../modules/users/service.js';
import { XrayAdapter } from '../adapters/xray/service.js';
import { MtprotoAdapter } from '../adapters/mtproto/service.js';
import { mtprotoProbe } from '../adapters/mtproto/client.js';
import { newSecret } from '../adapters/mtproto/obfs.js';
import { STATUS_TEXT, type AdapterUser, type ConfigEntry, type Endpoint, type StatusLabel } from '../adapters/types.js';
import { DEFAULT_SS_METHOD, parseEmail, parseShareLink, paramsFor, entryFromParams, shareLink, xrayClientConfig, type InboundRow } from '../adapters/xray/config.js';
import { freePort, httpGet, rawHttpGet, socks5Connect, tcpProbe } from '../utils/net.js';
import { detectCapabilities, type HostCapabilities } from './capabilities.js';
import type { TunnelService } from './tunnel.js';
import type { Gateway } from './gateway.js';

export interface ServerRow {
  id: number;
  name: string;
  kind: 'auto' | 'tunnel' | 'custom';
  address: string;
  port: number;
  tls: boolean;
  sni: string;
  hostHeader: string;
  fingerprint: string;
  enabled: boolean;
  protocols: string[];
  status: string;
  lastCheckAt: number | null;
  lastError: string | null;
  latencyMs: number | null;
  note: string;
  createdAt: number;
}

export interface TestResult {
  ok: boolean;
  at: number;
  ms?: number;
  error?: string | null;
  detail?: string;
}

const DEFAULT_INBOUNDS: Array<{ protocol: InboundRow['protocol']; transport: InboundRow['transport'] }> = [
  { protocol: 'vless', transport: 'ws' },
  { protocol: 'vless', transport: 'httpupgrade' },
  { protocol: 'vmess', transport: 'ws' },
  { protocol: 'vmess', transport: 'httpupgrade' },
  { protocol: 'trojan', transport: 'ws' },
  { protocol: 'trojan', transport: 'httpupgrade' },
  { protocol: 'shadowsocks', transport: 'ws' }
];

export class PanelCore {
  readonly users: UserService;
  readonly xray: XrayAdapter;
  readonly mtproto: MtprotoAdapter;
  capabilities: HostCapabilities | null = null;
  gateway: Gateway | null = null;
  tunnel: TunnelService | null = null;
  /** Port the gateway listens on (set after listen). */
  publicPort = 0;
  /** Loopback port of the HTTP server (cloudflared origin). */
  internalPort = 0;
  online = new Set<number>();
  onlineAt = 0;
  private timers: NodeJS.Timeout[] = [];
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  readonly instanceId: string;
  private cpuPrev = { t: Date.now(), u: process.cpuUsage() };

  constructor(
    private readonly db: DB,
    private readonly box: SecretBox,
    private readonly settings: SettingsService,
    private readonly logs: LogService,
    private readonly activity: ActivityService,
    private readonly notes: NotificationService,
    private readonly publicUrl: PublicUrlService,
    private readonly o: { dataDir: string; basePath: string }
  ) {
    this.users = new UserService(db, box);
    this.instanceId = settings.getState('instanceId') || randomToken(12);
    settings.setState('instanceId', this.instanceId);
    this.seed();
    const log = (l: 'info' | 'warn' | 'error', m: string) => logs.event(l, 'protocol', m);
    this.xray = new XrayAdapter({
      dataDir: o.dataDir,
      listInbounds: () => this.listInbounds(),
      probe: () => this.probe(),
      egressLink: () => settings.network.egressLink,
      log,
      beforeRestart: () => this.collectTraffic(),
      testResults: () => this.testResults('xray'),
      remark: (u, ib, ep) => this.remark(u.username, ib.protocol, ib.transport, ep.name)
    });
    this.mtproto = new MtprotoAdapter({
      enabled: () => settings.mtproto.enabled && this.protocolEnabled('mtproto'),
      dcs: () => settings.mtproto.dcs,
      connectTimeoutMs: () => settings.mtproto.connectTimeoutMs,
      probeSecret: () => this.probe().mtSecret,
      deviceLimit: (id) => this.users.get(id)?.deviceLimit ?? 0,
      log,
      testResult: () => this.testResults('mtproto')['mtproto'] ?? null
    });
    this.users.onChange(() => void this.syncAdapters());
  }

  // ---------------------------------------------------------------- seed / state

  private seed() {
    const now = Date.now();
    const n = (this.db.prepare('SELECT COUNT(*) c FROM inbounds').get() as { c: number }).c;
    if (n === 0) {
      const prefix = '/' + randomToken(9).replace(/[^A-Za-z0-9]/g, 'x');
      const ins = this.db.prepare('INSERT INTO inbounds(tag, protocol, transport, path, enabled, settings, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
      for (const d of DEFAULT_INBOUNDS) {
        const tag = `${d.protocol}-${d.transport}`;
        ins.run(tag, d.protocol, d.transport, `${prefix}/${d.protocol}-${d.transport === 'ws' ? 'ws' : 'hu'}`, JSON.stringify(d.protocol === 'shadowsocks' ? { method: DEFAULT_SS_METHOD } : {}), now);
      }
    }
    for (const p of ['xray', 'vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto']) this.db.prepare('INSERT OR IGNORE INTO protocols(name) VALUES (?)').run(p);
    const kinds = new Set((this.db.prepare('SELECT kind FROM servers').all() as Array<{ kind: string }>).map((r) => r.kind));
    if (!kinds.has('auto')) this.db.prepare("INSERT INTO servers(name, kind, address, port, tls, enabled, created_at, note) VALUES ('Direct', 'auto', '', 0, 0, 1, ?, 'Public address of this panel (IP:port or domain)')").run(now);
    if (!kinds.has('tunnel')) this.db.prepare("INSERT INTO servers(name, kind, address, port, tls, enabled, created_at, note) VALUES ('Cloudflare Tunnel', 'tunnel', '', 443, 1, 1, ?, 'Active only while the quick tunnel is online')").run(now);
    if (!this.settings.getState('probe')) this.settings.setState('probe', this.box.encrypt(JSON.stringify({ uuid: crypto.randomUUID(), password: randomToken(18), mtSecret: newSecret() })));
  }

  probe(): { uuid: string; password: string; mtSecret: string } {
    return JSON.parse(this.box.decrypt(this.settings.getState('probe')!));
  }

  listInbounds(): InboundRow[] {
    return (this.db.prepare('SELECT * FROM inbounds ORDER BY id').all() as any[]).map((r) => ({
      id: r.id, tag: r.tag, protocol: r.protocol, transport: r.transport, path: r.path, enabled: !!r.enabled && this.protocolEnabled(r.protocol), settings: JSON.parse(r.settings || '{}')
    }));
  }

  rawInbounds() {
    return (this.db.prepare('SELECT * FROM inbounds ORDER BY id').all() as any[]).map((r) => ({ ...r, enabled: !!r.enabled, settings: JSON.parse(r.settings || '{}') }));
  }

  protocolEnabled(name: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM protocols WHERE name = ?').get(name) as { enabled: number } | undefined;
    return r ? !!r.enabled : true;
  }

  testResults(name: string): Record<string, TestResult> {
    const r = this.db.prepare('SELECT settings FROM protocols WHERE name = ?').get(name) as { settings: string } | undefined;
    try {
      return JSON.parse(r?.settings || '{}').tests || {};
    } catch {
      return {};
    }
  }

  private saveTest(name: string, key: string, res: TestResult) {
    const r = this.db.prepare('SELECT settings FROM protocols WHERE name = ?').get(name) as { settings: string } | undefined;
    const s = JSON.parse(r?.settings || '{}');
    s.tests = { ...(s.tests || {}), [key]: res };
    this.db.prepare('UPDATE protocols SET settings = ?, last_test_at = ?, last_test_ok = ? WHERE name = ?').run(JSON.stringify(s), res.at, res.ok ? 1 : 0, name);
  }

  remark(username: string, protocol: string, transport: string, server: string) {
    const pre = this.settings.network.remarkPrefix;
    return `${pre ? pre + ' · ' : ''}${username} · ${protocol.toUpperCase()}-${transport === 'httpupgrade' ? 'HU' : transport.toUpperCase()} · ${server}`;
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    this.users.statusTransitions();
    await this.mtproto.start();
    await this.mtproto.sync(this.users.adapterUsers());
    this.capabilities = await detectCapabilities(this.o.dataDir).catch(() => null);
    if (this.protocolEnabled('xray')) {
      this.xray.sync(this.users.adapterUsers()).catch(() => undefined);
      this.xray.start().then(() => this.runAllTests('system').catch(() => undefined));
    }
    const every = (ms: number, fn: () => Promise<unknown> | unknown) => {
      const t = setInterval(() => {
        Promise.resolve()
          .then(fn)
          .catch((e) => this.logs.event('warn', 'core', `${(e as Error).message}`));
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    every(Number(process.env.ARSHIA_TRAFFIC_INTERVAL_MS) || 30_000, () => this.trafficTick());
    every(60_000, () => this.healthTick());
    every(300_000, () => this.checkServers());
    every(6 * 3600_000, () => this.runAllTests('system'));
    setTimeout(() => void this.checkServers().catch(() => undefined), 5000).unref();
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    await this.collectTraffic().catch(() => undefined);
    await this.xray.stop();
    await this.mtproto.stop();
  }

  async syncAdapters(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      do {
        this.syncAgain = false;
        const list = this.users.adapterUsers();
        await this.mtproto.sync(list);
        await this.xray.sync(list);
      } while (this.syncAgain);
    })().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  // ---------------------------------------------------------------- traffic & enforcement

  async collectTraffic(): Promise<void> {
    const tagProto = new Map(this.listInbounds().map((i) => [i.tag, i.protocol]));
    const entries: Array<{ userId: number; protocol: string; up: number; down: number }> = [];
    if (this.xray.state === 'running') {
      try {
        for (const t of await this.xray.collectTraffic()) {
          const e = parseEmail(t.email);
          if (!e || e.probe || !e.userId) continue;
          entries.push({ userId: e.userId, protocol: tagProto.get(e.tag) || e.tag, up: t.up, down: t.down });
        }
      } catch (e) {
        this.logs.event('debug', 'traffic', `xray stats: ${(e as Error).message}`);
      }
    }
    for (const t of this.mtproto.collectTraffic()) entries.push({ userId: t.userId, protocol: 'mtproto', up: t.up, down: t.down });
    if (this.users.addTraffic(entries)) void this.syncAdapters();
  }

  async trafficTick() {
    await this.collectTraffic();
    const resets = this.users.applyPeriodicResets();
    if (resets.length) this.activity.log('system', 'scheduler', 'users.periodic_reset', resets.join(', ').slice(0, 200));
    // online users: Xray live sessions + MTProto connections (both measured)
    const online = new Set<number>();
    if (this.xray.state === 'running') {
      try {
        for (const em of await this.xray.onlineEmails()) {
          const e = parseEmail(em);
          if (e?.userId) online.add(e.userId);
        }
      } catch {
        /* keep previous */
      }
    }
    for (const id of this.mtproto.activeByUser().keys()) online.add(id);
    this.online = online;
    this.onlineAt = Date.now();
    // time-based transitions (expiry) + alerts
    const tr = this.users.statusTransitions();
    if (tr.some((t) => t.from !== undefined)) void this.syncAdapters();
    for (const t of tr) {
      if (t.to === 'expired') this.notes.add('warn', 'user.expired', `User ${t.user.username} expired`, '', `expired:${t.user.id}:${t.user.expireAt}`);
      if (t.to === 'limited') this.notes.add('warn', 'user.limited', `User ${t.user.username} reached the traffic limit`, '', `limited:${t.user.id}:${t.user.lastResetAt}`);
    }
    const now = Date.now();
    for (const u of this.users.all()) {
      if (u.effectiveStatus !== 'active') continue;
      if (u.expireAt && u.expireAt - now < 86_400_000) this.notes.add('info', 'user.expiring', `User ${u.username} expires within 24 hours`, '', `expiring:${u.id}:${u.expireAt}`, 7 * 86_400_000);
      if (u.quotaBytes > 0 && u.used / u.quotaBytes >= 0.9) this.notes.add('info', 'user.quota90', `User ${u.username} used 90% of the traffic limit`, '', `q90:${u.id}:${u.lastResetAt}`, 30 * 86_400_000);
    }
  }

  private lastXrayState = '';
  async healthTick() {
    const now = Date.now();
    const cu = process.cpuUsage();
    const dt = (now - this.cpuPrev.t) * 1000;
    const cpu = dt > 0 ? ((cu.user - this.cpuPrev.u.user + cu.system - this.cpuPrev.u.system) / dt) * 100 : 0;
    this.cpuPrev = { t: now, u: cu };
    this.db
      .prepare('INSERT INTO system_health(ts, cpu_pct, rss_bytes, mem_total, mem_free, load1, xray_up, mtproto_up, conns) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(now, Math.round(cpu * 10) / 10, process.memoryUsage().rss, os.totalmem(), os.freemem(), os.loadavg()[0], this.xray.state === 'running' ? 1 : 0, this.mtproto.health().running ? 1 : 0, (this.gateway?.activeTunnels() ?? 0) + this.mtproto.activeCount());
    this.db.prepare('DELETE FROM system_health WHERE ts < ?').run(now - 7 * 86_400_000);
    if (this.protocolEnabled('xray') && this.lastXrayState === 'running' && this.xray.state !== 'running') this.notes.add('error', 'service.down', 'Xray service is not running', this.xray.lastError || '', `xraydown:${Math.floor(now / 3600_000)}`);
    this.lastXrayState = this.xray.state;
  }

  // ---------------------------------------------------------------- servers & endpoints

  private mapServer(r: any): ServerRow {
    return {
      id: r.id, name: r.name, kind: r.kind, address: r.address, port: r.port, tls: !!r.tls, sni: r.sni, hostHeader: r.host_header, fingerprint: r.fingerprint,
      enabled: !!r.enabled, protocols: JSON.parse(r.protocols || '[]'), status: r.status, lastCheckAt: r.last_check_at, lastError: r.last_error, latencyMs: r.latency_ms, note: r.note, createdAt: r.created_at
    };
  }

  listServers(): ServerRow[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY id').all() as any[]).map((r) => this.mapServer(r));
  }

  getServer(id: number): ServerRow | null {
    const r = this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
    return r ? this.mapServer(r) : null;
  }

  /** Resolves a server row to the concrete endpoint clients use right now (null when it has no address). */
  endpointFor(s: ServerRow): Endpoint | null {
    const base = this.o.basePath;
    if (s.kind === 'tunnel') {
      const url = this.tunnel?.state === 'online' ? this.tunnel.url : null;
      if (!url) return null;
      const host = new URL(url).hostname;
      return { serverId: s.id, name: s.name, address: host, port: 443, tls: true, sni: host, hostHeader: host, fingerprint: s.fingerprint || 'chrome', pathPrefix: base };
    }
    if (s.kind === 'auto') {
      const net = this.settings.network;
      const pub = this.publicUrl.value;
      let host = net.linkHost;
      let port = net.linkPort;
      let tls = net.linkTls;
      if (!host && pub) {
        const u = new URL(pub.origin);
        host = u.hostname.replace(/^\[|\]$/g, '');
        if (!port) port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
        if (!net.linkHost) tls = tls || u.protocol === 'https:';
      }
      if (!host) return null;
      if (!port) port = this.publicPort || 80;
      return { serverId: s.id, name: s.name, address: host, port, tls, sni: tls ? host : '', hostHeader: tls ? host : '', fingerprint: s.fingerprint || 'chrome', pathPrefix: base };
    }
    if (!s.address || !s.port) return null;
    return { serverId: s.id, name: s.name, address: s.address, port: s.port, tls: s.tls, sni: s.sni, hostHeader: s.hostHeader, fingerprint: s.fingerprint || 'chrome', pathPrefix: base };
  }

  endpoints(protocol?: string): Array<{ server: ServerRow; endpoint: Endpoint }> {
    const out: Array<{ server: ServerRow; endpoint: Endpoint }> = [];
    for (const s of this.listServers()) {
      if (!s.enabled) continue;
      if (protocol && s.protocols.length && !s.protocols.includes(protocol)) continue;
      const ep = this.endpointFor(s);
      if (ep) out.push({ server: s, endpoint: ep });
    }
    return out;
  }

  /** Every config of a user across adapters, servers and custom configurations. */
  configsFor(userId: number, opts: { protocol?: string; limit?: number } = {}): ConfigEntry[] {
    const u = this.users.adapterUser(userId);
    if (!u) return [];
    const out: ConfigEntry[] = [];
    const servers = this.listServers().filter((s) => s.enabled);
    for (const s of servers) {
      const ep = this.endpointFor(s);
      if (!ep) continue;
      const allowed = (p: string) => !s.protocols.length || s.protocols.includes(p);
      const scoped: AdapterUser = { ...u, allowedProtocols: u.allowedProtocols.filter(allowed) };
      if (this.protocolEnabled('xray')) out.push(...this.xray.buildConfigs(scoped, [ep]));
      if (this.mtproto.health().running && s.kind !== 'tunnel') out.push(...this.mtproto.buildConfigs(scoped, [ep]));
    }
    // custom configurations (Configurations page)
    const inbounds = new Map(this.listInbounds().map((i) => [i.id, i]));
    for (const c of this.db.prepare('SELECT * FROM configurations WHERE user_id = ? AND enabled = 1 ORDER BY id').all(userId) as any[]) {
      const ib = inbounds.get(c.inbound_id);
      if (!ib || !ib.enabled || !u.allowedProtocols.includes(ib.protocol)) continue;
      const srv = c.server_id ? this.getServer(c.server_id) : servers.find((s) => s.kind === 'auto') ?? null;
      const baseEp = srv ? this.endpointFor(srv) : null;
      const ov = JSON.parse(c.overrides || '{}');
      if (!baseEp && !ov.address) continue;
      const ep: Endpoint = {
        ...(baseEp ?? { serverId: null, name: 'custom', address: '', port: 0, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: this.o.basePath }),
        ...(ov.address ? { address: ov.address } : {}),
        ...(ov.port ? { port: ov.port } : {}),
        ...(ov.tls !== undefined ? { tls: !!ov.tls } : {}),
        ...(ov.sni !== undefined ? { sni: ov.sni } : {}),
        ...(ov.host !== undefined ? { hostHeader: ov.host } : {}),
        ...(ov.fingerprint ? { fingerprint: ov.fingerprint } : {})
      };
      out.push(entryFromParams(paramsFor(u, ib, ep, `${c.name}`), ib.tag, ep));
    }
    let list = opts.protocol ? out.filter((e) => e.protocol === opts.protocol) : out;
    if (opts.limit && opts.limit > 0) list = list.slice(0, opts.limit);
    return list;
  }

  async checkServer(s: ServerRow): Promise<{ status: string; error: string | null; ms: number | null }> {
    const ep = this.endpointFor(s);
    let status = 'unknown';
    let error: string | null = null;
    let ms: number | null = null;
    if (!ep) {
      status = 'no_address';
      error = s.kind === 'tunnel' ? 'tunnel is not online' : 'no public address configured or detected';
    } else {
      const url = `${ep.tls ? 'https' : 'http'}://${ep.address.includes(':') ? `[${ep.address}]` : ep.address}:${ep.port}${this.o.basePath}/healthz?probe=1`;
      const t0 = Date.now();
      try {
        const r = await httpGet(url, { timeout: 8000, maxBytes: 64 * 1024, headers: ep.hostHeader ? { host: ep.hostHeader } : {} });
        ms = Date.now() - t0;
        let inst = '';
        try {
          inst = JSON.parse(r.body.toString('utf8')).instance;
        } catch {
          /* not ours */
        }
        if (inst === this.instanceId) status = 'online';
        else {
          status = 'mismatch';
          error = `address answered HTTP ${r.status} but it is not this panel`;
        }
      } catch (e) {
        status = 'offline';
        error = (e as Error).message;
      }
    }
    this.db.prepare('UPDATE servers SET status = ?, last_error = ?, latency_ms = ?, last_check_at = ? WHERE id = ?').run(status, error, ms, Date.now(), s.id);
    return { status, error, ms };
  }

  async checkServers() {
    for (const s of this.listServers()) if (s.enabled) await this.checkServer(s);
  }

  // ---------------------------------------------------------------- real connection tests

  loopbackEndpoint(): Endpoint {
    return { serverId: null, name: 'loopback', address: '127.0.0.1', port: this.publicPort, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
  }

  /**
   * Real Xray test: generates the probe client's share link, parses it back, starts a real Xray client with it
   * and fetches a URL through the client's SOCKS port. Exercises gateway → Xray inbound → freedom outbound.
   */
  async testXrayInbound(tag: string, ep: Endpoint = this.loopbackEndpoint()): Promise<TestResult> {
    const at = Date.now();
    const ib = this.listInbounds().find((i) => i.tag === tag);
    if (!ib) return { ok: false, at, error: 'inbound not found' };
    if (!ib.enabled) return { ok: false, at, error: 'inbound disabled' };
    if (this.xray.state !== 'running' || !this.xray.binary) return { ok: false, at, error: `xray is ${this.xray.state}` };
    const target = new URL(process.env.CONNTEST_URL || 'http://www.gstatic.com/generate_204');
    const link = shareLink(this.xray.paramsForProbe(ib, ep));
    const params = parseShareLink(link);
    const socksPort = await freePort();
    const httpPort = await freePort();
    const dir = path.join(this.o.dataDir, 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `client-${tag}-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(xrayClientConfig([params], { socksPort, httpPort })), { mode: 0o600 });
    const proc = spawn(this.xray.binary.path, ['run', '-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout?.on('data', (d) => (out += d));
    proc.stderr?.on('data', (d) => (out += d));
    try {
      const t0 = Date.now();
      while (!(await tcpProbe('127.0.0.1', socksPort, 300)).ok) {
        if (Date.now() - t0 > 8000 || proc.exitCode !== null) throw new Error(`client did not start: ${out.trim().split('\n').slice(-2).join(' ')}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      const t1 = Date.now();
      const sock = await socks5Connect(socksPort, target.hostname, Number(target.port || 80));
      const r = await rawHttpGet(sock, target.hostname, target.pathname + target.search);
      const ms = Date.now() - t1;
      const ok = r.status >= 200 && r.status < 400;
      return { ok, at, ms, error: ok ? null : `HTTP ${r.status}`, detail: `GET ${target} via ${ib.protocol}/${ib.transport} → HTTP ${r.status}, ${r.bytes} bytes` };
    } catch (e) {
      return { ok: false, at, error: (e as Error).message };
    } finally {
      proc.kill('SIGKILL');
      fs.rmSync(file, { force: true });
    }
  }

  async testMtproto(ep: { address: string; port: number } = { address: '127.0.0.1', port: this.publicPort }): Promise<TestResult> {
    const at = Date.now();
    if (!this.mtproto.health().running) return { ok: false, at, error: 'MTProto proxy is disabled' };
    const r = await mtprotoProbe(ep.address, ep.port, this.probe().mtSecret);
    return { ok: r.ok, at, ms: r.ms, error: r.error ?? null, detail: r.ok ? 'Telegram DC answered req_pq_multi with resPQ through the proxy' : undefined };
  }

  async runAllTests(actor: string) {
    const results: Record<string, TestResult> = {};
    if (this.xray.state === 'running') {
      for (const ib of this.listInbounds().filter((i) => i.enabled)) {
        const r = await this.testXrayInbound(ib.tag);
        this.saveTest('xray', ib.tag, r);
        results[ib.tag] = r;
      }
    }
    if (this.mtproto.health().running) {
      const r = await this.testMtproto();
      this.saveTest('mtproto', 'mtproto', r);
      results.mtproto = r;
    }
    this.activity.log(actor === 'system' ? 'system' : 'admin', actor, 'protocols.test_all', null, Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.ok])));
    return results;
  }

  async runTest(key: string, actor: string): Promise<TestResult> {
    const r = key === 'mtproto' ? await this.testMtproto() : await this.testXrayInbound(key);
    this.saveTest(key === 'mtproto' ? 'mtproto' : 'xray', key, r);
    this.activity.log('admin', actor, 'protocols.test', key, { ok: r.ok, error: r.error });
    return r;
  }

  // ---------------------------------------------------------------- status summary

  protocolStatus(): Array<{ name: string; label: StatusLabel; text: { en: string; fa: string }; enabled: boolean; detail: string }> {
    const rows: Array<{ name: string; label: StatusLabel; text: { en: string; fa: string }; enabled: boolean; detail: string }> = [];
    for (const p of ['vless', 'vmess', 'trojan', 'shadowsocks']) {
      const label = this.protocolEnabled('xray') && this.protocolEnabled(p) ? this.xray.status(p) : 'service_offline';
      rows.push({ name: p, label, text: STATUS_TEXT[label], enabled: this.protocolEnabled(p), detail: p === 'shadowsocks' ? 'Shadowsocks over WebSocket (v2ray-plugin compatible framing); verified with an Xray client.' : 'WebSocket and HTTPUpgrade transports through the panel port.' });
    }
    const ml = this.mtproto.status();
    rows.push({ name: 'mtproto', label: ml, text: STATUS_TEXT[ml], enabled: this.protocolEnabled('mtproto'), detail: 'Userland obfuscated2 proxy with "dd" secrets on the panel TCP port. Fake-TLS ("ee") secrets and ad tags are not implemented.' });
    return rows;
  }

  dashboard() {
    const counts = this.users.counts();
    const since = Date.now() - 30 * 86_400_000;
    const traffic = this.db.prepare('SELECT COALESCE(SUM(up),0) up, COALESCE(SUM(down),0) down FROM traffic_logs WHERE bucket >= ?').get(since) as { up: number; down: number };
    const total = this.db.prepare('SELECT COALESCE(SUM(lifetime_used),0) t FROM users').get() as { t: number };
    const byProto = this.db.prepare('SELECT protocol, SUM(up+down) bytes FROM traffic_logs WHERE bucket >= ? GROUP BY protocol ORDER BY bytes DESC').all(since);
    const dist = new Map<string, number>();
    for (const u of this.users.all()) for (const p of u.allowedProtocols) dist.set(p, (dist.get(p) ?? 0) + 1);
    const configs = this.users.all().reduce((n, u) => n + (u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold' ? this.configsFor(u.id).length : 0), 0);
    return {
      users: counts,
      online: { count: this.online.size, measuredAt: this.onlineAt || null },
      configs,
      traffic30d: traffic,
      lifetimeTraffic: total.t,
      protocolDistribution: [...dist].map(([protocol, users]) => ({ protocol, users })),
      trafficByProtocol30d: byProto,
      liveRate: this.gateway?.rate() ?? { up: 0, down: 0 },
      activeTunnels: (this.gateway?.activeTunnels() ?? 0) + this.mtproto.activeCount()
    };
  }
}

export type { UserRow };
