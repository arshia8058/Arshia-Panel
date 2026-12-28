import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { DB } from '../db/database.js';
import type { SecretBox } from '../security/crypto.js';
import { randomToken } from '../security/crypto.js';
import type { SettingsService } from './settings.js';
import type { LogService } from './logging.js';
import type { ActivityService, NotificationService } from './activity.js';
import { linkEndpoint, isPublicIp, isReachableLinkHost, isUnspecifiedHost, parseHttpsNameValue, type PublicUrlService } from './publicurl.js';
import { UserService, type UserRow } from '../modules/users/service.js';
import { XrayAdapter, testResultFresh } from '../adapters/xray/service.js';
import { MtprotoAdapter } from '../adapters/mtproto/service.js';
import { SudokuService } from './sudoku.js';
import { mtprotoProbe } from '../adapters/mtproto/client.js';
import { newSecret } from '../adapters/mtproto/obfs.js';
import { STATUS_TEXT, type AdapterUser, type ConfigEntry, type Endpoint, type StatusLabel } from '../adapters/types.js';
import { SysResources } from './sysres.js';
import { GeoService, emojiFlag, type GeoCountry } from './geo.js';
import { IpInfoService } from './ipinfo.js';
import { ConnectionService } from './connections.js';
import { OperatorService } from './operators.js';
import { availability } from '../profiles/registry.js';
import { endpointCanServe, endpointCapability, profileFor } from '../adapters/xray/service.js';
import { DEFAULT_REALITY, DEFAULT_SS_METHOD, clientVariants, edgeCapable, newRealityKeys, parseEmail, type InboundSettings, type RealityKeys, type Variant, parseShareLink, paramsFor, entryFromParams, shareLink, xrayClientConfig, type InboundRow } from '../adapters/xray/config.js';
import { freePort, httpGet, rawHttpGet, socks5Connect, tcpProbe } from '../utils/net.js';
import { jsonArray, jsonObject, safeJson } from '../utils/json.js';
import { detectCapabilities, type HostCapabilities } from './capabilities.js';
import type { Gateway } from './gateway.js';
import { BENCH_LIMITS, DEFAULT_BENCH_TARGET, benchThroughSocks, qualityScore } from './benchmark.js';
import { ALL_SELECTION, CLEARTEXT_WARNING, SECURITY_VALUES, SCHEME_VALUES, SELECTABLE_PROTOCOLS, TRANSPORT_VALUES, entryProfile, incompatibilityReason, isCleartextPublicEntry, matchesSelection, selectionOf, type ConfigSelection, type Scheme, type Security, type Transport } from './catalog.js';

/** Host name from a value that may carry a scheme, port or path ('https://a.b:443/x' → 'a.b'). */
export function hostOnly(v: string | undefined | null): string {
  const s = (v || '').trim().toLowerCase();
  if (!s) return '';
  try {
    return new URL(/^[a-z]+:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** node:sqlite throws ERR_INVALID_STATE ("database is not open") after close; sql.js has its own wording. */
export function isClosedDbError(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  return !!err && (err.code === 'ERR_INVALID_STATE' || /database is not open|database.*closed|closed database/i.test(err.message || ''));
}

/** One row of the per-config health table (PART 6). */
export interface ConfigHealthRow {
  tag: string; protocol: string; transport: string; variant: string; security: string; scheme: 'http' | 'https';
  remark: string; status: string; ok: boolean | null; error: string | null; ms: number | null; testedAt: number | null;
}

export interface ServerRow {
  id: number;
  name: string;
  /** auto = direct public IP:port (or DIRECT_DOMAIN); https = the HTTPS name (PUBLIC_DOMAIN) on :443; custom = admin-defined */
  kind: 'auto' | 'https' | 'custom';
  address: string;
  port: number;
  tls: boolean;
  sni: string;
  hostHeader: string;
  fingerprint: string;
  enabled: boolean;
  protocols: string[];
  /** Transports this server carries (empty = all). Set per server so the direct IP can take raw/gRPC/REALITY while
   *  the HTTPS name takes WS/HTTPUpgrade/XHTTP. */
  transports: string[];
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
  /**
   * What the test actually exercised. 'loopback' = panel → gateway → core on this host only; it does
   * NOT prove the public address, an HTTPS edge, or a phone client can connect. Never label it otherwise.
   */
  scope?: 'loopback' | 'external';
}

/** Arm Ltd. CPU part numbers (MIDR) → core name, for hosts whose /proc/cpuinfo has no model name (most ARM servers). */
const ARM_PARTS: Record<string, string> = {
  '0xd03': 'Cortex-A53', '0xd04': 'Cortex-A35', '0xd05': 'Cortex-A55', '0xd07': 'Cortex-A57', '0xd08': 'Cortex-A72', '0xd09': 'Cortex-A73', '0xd0a': 'Cortex-A75',
  '0xd0b': 'Cortex-A76', '0xd0c': 'Neoverse-N1', '0xd0d': 'Cortex-A77', '0xd40': 'Neoverse-V1', '0xd41': 'Cortex-A78', '0xd44': 'Cortex-X1', '0xd46': 'Cortex-A510',
  '0xd47': 'Cortex-A710', '0xd48': 'Cortex-X2', '0xd49': 'Neoverse-N2', '0xd4f': 'Neoverse-V2', '0xd80': 'Cortex-A520', '0xd81': 'Cortex-A720', '0xd84': 'Neoverse-V3', '0xd8e': 'Neoverse-N3'
};

interface DefaultInbound {
  tag: string;
  protocol: InboundRow['protocol'];
  transport: InboundRow['transport'];
  /** path suffix after the random prefix ('/x' style); gRPC service names are '<prefix>.<suffix>' */
  suffix: string;
  settings?: InboundSettings;
}
const DEFAULT_INBOUNDS: DefaultInbound[] = [
  { tag: 'vless-ws', protocol: 'vless', transport: 'ws', suffix: 'vless-ws' },
  { tag: 'vless-httpupgrade', protocol: 'vless', transport: 'httpupgrade', suffix: 'vless-hu' },
  { tag: 'vmess-ws', protocol: 'vmess', transport: 'ws', suffix: 'vmess-ws' },
  { tag: 'vmess-httpupgrade', protocol: 'vmess', transport: 'httpupgrade', suffix: 'vmess-hu' },
  { tag: 'trojan-ws', protocol: 'trojan', transport: 'ws', suffix: 'trojan-ws' },
  { tag: 'trojan-httpupgrade', protocol: 'trojan', transport: 'httpupgrade', suffix: 'trojan-hu' },
  { tag: 'shadowsocks-ws', protocol: 'shadowsocks', transport: 'ws', suffix: 'ss-ws', settings: { method: DEFAULT_SS_METHOD } },
  // v1.1.0
  { tag: 'vless-grpc', protocol: 'vless', transport: 'grpc', suffix: 'vless-grpc' },
  { tag: 'vmess-grpc', protocol: 'vmess', transport: 'grpc', suffix: 'vmess-grpc' },
  { tag: 'trojan-grpc', protocol: 'trojan', transport: 'grpc', suffix: 'trojan-grpc' },
  { tag: 'vless-xhttp', protocol: 'vless', transport: 'xhttp', suffix: 'vless-xh', settings: { modes: ['packet-up', 'stream-up'] } },
  { tag: 'vless-reality', protocol: 'vless', transport: 'raw', suffix: 'vless-reality', settings: { security: 'reality', sni: DEFAULT_REALITY.sni, target: DEFAULT_REALITY.target } },
  { tag: 'vless-xhttp-reality', protocol: 'vless', transport: 'xhttp', suffix: 'vless-xhr', settings: { security: 'reality', sni: DEFAULT_REALITY.xhttpSni, target: DEFAULT_REALITY.xhttpTarget, modes: ['stream-one', 'stream-up', 'packet-up'] } }
];
/** Bumped when DEFAULT_INBOUNDS gains entries; existing installs get the missing ones once (deleted ones are not re-added later). */
const INBOUND_SEED_VERSION = 2;

/**
 * Host for a Sudoku link: direct A record → public IP, and only when a remote user can really dial it.
 * Sudoku is a raw TCP listener on its own port, so the HTTPS edge name is NEVER a fallback (the edge only
 * speaks HTTP/TLS on its port and does not forward the Sudoku port), and loopback/private/reserved hosts
 * are rejected instead of being advertised. '' means: do not issue a link.
 */
export function sudokuAdvertisedHost(h: { directName?: string; publicHost?: string; httpsName?: string }): string {
  for (const cand of [h.directName, h.publicHost]) {
    const v = (cand || '').trim();
    if (v && isReachableLinkHost(v)) return v;
  }
  return '';
}

export class PanelCore {
  readonly users: UserService;
  readonly xray: XrayAdapter;
  readonly mtproto: MtprotoAdapter;
  readonly sudoku: SudokuService;
  /** Set by createContext once the node service exists (core is built before it). */
  private nodesSvc: { configEntriesFor(userId: number, opts?: { nodeId?: number }): Promise<ConfigEntry[]> } | null = null;
  attachNodes(svc: { configEntriesFor(userId: number, opts?: { nodeId?: number }): Promise<ConfigEntry[]> }): void {
    this.nodesSvc = svc;
  }
  capabilities: HostCapabilities | null = null;
  gateway: Gateway | null = null;
  /** Port the gateway listens on (set after listen). */
  publicPort = 0;
  online = new Set<number>();
  onlineAt = 0;
  private timers: NodeJS.Timeout[] = [];
  /** Set by stop(): background work that finishes after shutdown must not write to a closing/closed DB. */
  private stopped = false;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  readonly instanceId: string;
  private cpuPrev = { t: Date.now(), u: process.cpuUsage() };
  private eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
  readonly geo: GeoService;
  /** ISP / ASN / country of connection source IPs (cached, never blocking). */
  readonly ipInfo: IpInfoService;
  /** Live sessions and the simultaneous-connection limit. */
  readonly conns: ConnectionService;
  /** Container-aware CPU / memory / disk (cgroup limits, not the host's). ARSHIA_SYS_ROOT: test fixture root. */
  readonly sys = new SysResources(process.env.ARSHIA_SYS_ROOT || '/');

  readonly operators: OperatorService;

  constructor(
    private readonly db: DB,
    private readonly box: SecretBox,
    readonly settings: SettingsService,
    private readonly logs: LogService,
    private readonly activity: ActivityService,
    private readonly notes: NotificationService,
    private readonly publicUrl: PublicUrlService,
    private readonly o: { dataDir: string; basePath: string }
  ) {
    this.users = new UserService(db, box);
    this.operators = new OperatorService(db, { getState: (k) => settings.getState(k), setState: (k, v) => settings.setState(k, v) });
    this.instanceId = settings.getState('instanceId') || randomToken(12);
    settings.setState('instanceId', this.instanceId);
    this.seed();
    const log = (l: 'info' | 'warn' | 'error', m: string) => logs.event(l, 'protocol', m);
    this.geo = new GeoService(settings, undefined, (m) => logs.event('warn', 'system', m));
    this.ipInfo = new IpInfoService(settings, undefined, (m) => logs.event('warn', 'system', m));
    this.xray = new XrayAdapter({
      dataDir: o.dataDir,
      listInbounds: () => this.listInbounds(),
      profileEnabled: (id) => this.profileEnabled(id),
      probe: () => this.probe(),
      egressLink: () => settings.network.egressLink,
      log,
      beforeRestart: () => this.collectTraffic(),
      testResults: () => this.testResults('xray'),
      // cleartext VLESS/Trojan to a public address is labelled in the remark itself (newer Xray clients
      // reject it at load); it is still issued for older clients, sorted last — see catalog.ts
      remark: (u, ib, ep, v) =>
        this.remark(u.username, ib.protocol, v.label, this.serverLabel(ep)) +
        ((ib.protocol === 'vless' || ib.protocol === 'trojan') && ib.settings.security !== 'reality' && ib.settings.security !== 'tls' && !ep.tls && isReachableLinkHost(ep.address) ? ' · ⚠ no-TLS' : ''),
      reality: () => this.realityKeys(),
      directTls: () => this.directTlsEnabled(),
      basePath: o.basePath
    });
    this.mtproto = new MtprotoAdapter({
      enabled: () => settings.mtproto.enabled && this.protocolEnabled('mtproto'),
      dcs: () => settings.mtproto.dcs,
      connectTimeoutMs: () => settings.mtproto.connectTimeoutMs,
      probeSecret: () => this.probe().mtSecret,
      deviceLimit: (id) => {
        const u = this.users.get(id);
        return u && u.connLimitEnabled ? u.deviceLimit : 0;
      },
      // Telegram clients ping every 30–60 s; three silent minutes means the client is gone.
      idleTimeoutMs: () => this.settings.mtproto.idleTimeoutMs || 180_000,
      staleGraceMs: () => 45_000,
      log,
      gatewayPresent: () => !!this.gateway,
      testResult: () => this.testResults('mtproto')['mtproto'] ?? null,
      serverLabel: (ep) => this.serverLabel(ep),
      adTag: () => (settings.mtproto.adTagEnabled ? settings.mtproto.adTag ?? '' : ''),
      meDir: path.join(o.dataDir, 'mtproto'),
      publicIp: () => {
        try {
          const h = new URL(this.publicUrl.value?.origin ?? '').hostname;
          return isPublicIp(h) && net.isIPv4(h) ? h : null;
        } catch {
          return null;
        }
      }
    });
    this.sudoku = new SudokuService(o.dataDir, settings, box, logs);
    this.conns = new ConnectionService({
      db,
      gateway: () => this.gateway,
      xray: this.xray,
      mtproto: this.mtproto,
      users: () => this.users,
      inbounds: () => this.listInbounds().map((i) => ({ tag: i.tag, protocol: i.protocol })),
      geo: this.ipInfo,
      geoEnabled: () => settings.general.geoLookupEnabled,
      historyDays: () => settings.general.connectionHistoryDays,
      log: (l, m) => logs.event(l, 'session', m)
    });
    this.users.onChange(() => {
      this.invalidatePreview();
      void this.syncAdapters();
    });
  }

  // ---------------------------------------------------------------- seed / state

  private seed() {
    const now = Date.now();
    const seeded = Number(this.settings.getState('inboundSeed') || 0);
    if (seeded < INBOUND_SEED_VERSION) {
      const rows = this.db.prepare('SELECT tag, path FROM inbounds').all() as Array<{ tag: string; path: string }>;
      // reuse the install's random path prefix so new transports look like the existing ones
      const existing = rows.map((r) => /^(\/[A-Za-z0-9]+)\//.exec(r.path)?.[1]).find(Boolean);
      const prefix = existing || '/' + randomToken(9).replace(/[^A-Za-z0-9]/g, 'x');
      const have = new Set(rows.map((r) => r.tag));
      const paths = new Set(rows.map((r) => r.path));
      const ins = this.db.prepare('INSERT INTO inbounds(tag, protocol, transport, path, enabled, settings, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
      // first install: everything; upgrade from seed v1 (v1.0.x): only the v1.1.0 additions
      const list = rows.length === 0 ? DEFAULT_INBOUNDS : DEFAULT_INBOUNDS.slice(seeded >= 1 || rows.length ? 7 : 0);
      for (const d of list) {
        if (have.has(d.tag)) continue;
        const path = d.transport === 'grpc' ? `/${prefix.slice(1)}.${d.suffix}` : `${prefix}/${d.suffix}`;
        if (paths.has(path)) continue;
        ins.run(d.tag, d.protocol, d.transport, path, JSON.stringify(d.settings ?? {}), now);
      }
      this.settings.setState('inboundSeed', String(INBOUND_SEED_VERSION));
    }
    // inbounds parked by a rollback to a pre-1.1.0 version come back on
    const parked = this.settings.getState('parkedInbounds');
    if (parked) {
      for (const tag of jsonArray<string>(parked)) this.db.prepare('UPDATE inbounds SET enabled = 1 WHERE tag = ?').run(tag);
      this.settings.setState('parkedInbounds', '');
    }
    if (!this.settings.getState('reality')) this.settings.setState('reality', this.box.encrypt(JSON.stringify(newRealityKeys())));
    for (const p of ['xray', 'vless', 'vmess', 'trojan', 'shadowsocks', 'mtproto', 'sudoku']) this.db.prepare('INSERT OR IGNORE INTO protocols(name) VALUES (?)').run(p);
    const kinds = new Set((this.db.prepare('SELECT kind FROM servers').all() as Array<{ kind: string }>).map((r) => r.kind));
    if (!kinds.has('auto')) this.db.prepare("INSERT INTO servers(name, kind, address, port, tls, enabled, created_at, note) VALUES ('Direct', 'auto', '', 0, 0, 1, ?, 'Public address of this panel (IP:port or domain)')").run(now);
    if (!kinds.has('https')) this.db.prepare("INSERT INTO servers(name, kind, address, port, tls, enabled, created_at, note) VALUES ('HTTPS', 'https', '', 443, 1, 1, ?, 'HTTPS name in front of the panel port (PUBLIC_DOMAIN / Settings → Network); WS and HTTPUpgrade configs (XHTTP too when enabled)')").run(now);
    if (!this.settings.getState('probe')) this.settings.setState('probe', this.box.encrypt(JSON.stringify({ uuid: crypto.randomUUID(), password: randomToken(18), mtSecret: newSecret() })));
  }

  private realityCache: RealityKeys | null = null;
  realityKeys(): RealityKeys | null {
    if (this.realityCache) return this.realityCache;
    const enc = this.settings.getState('reality');
    if (!enc) return null;
    try {
      this.realityCache = JSON.parse(this.box.decrypt(enc));
    } catch {
      return null;
    }
    return this.realityCache;
  }

  // ---------------------------------------------------------------- direct TLS (raw VLESS + TLS, panel's own certificate)

  /** The certificate the panel terminates TLS with, decrypted from panel state; null when not configured. */
  directTlsKeys(): { certPem: string; keyPem: string; sni: string; createdAt: number } | null {
    const enc = this.settings.getState('directTls');
    if (!enc) return null;
    try {
      const v = JSON.parse(this.box.decrypt(enc));
      return v && typeof v.certPem === 'string' && typeof v.keyPem === 'string' && typeof v.sni === 'string' ? v : null;
    } catch {
      return null;
    }
  }

  directTlsEnabled(): boolean {
    return this.directTlsKeys() != null;
  }

  /** Public view of the direct-TLS certificate: never includes the private key. */
  directTlsInfo(): { enabled: boolean; sni?: string; createdAt?: number; notAfter?: string; certPath?: string } {
    const k = this.directTlsKeys();
    if (!k) return { enabled: false };
    let notAfter: string | undefined;
    try {
      notAfter = new crypto.X509Certificate(k.certPem).validTo;
    } catch {
      /* reported by the API when saving; a stored cert that no longer parses still shows as configured */
    }
    return { enabled: true, sni: k.sni, createdAt: k.createdAt, notAfter, certPath: path.join(this.o.dataDir, 'tls', 'cert.pem') };
  }

  /**
   * Stores a certificate + key and enables raw VLESS + TLS on the panel port.
   * Validation is real (not a regex on the text): the certificate must parse, its key must belong to it, and the
   * chosen SNI must be covered by the certificate — otherwise every client would fail the handshake.
   */
  saveDirectTls(input: { certPem: string; keyPem: string; sni: string }): { ok: true; info: ReturnType<PanelCore['directTlsInfo']> } {
    const certPem = input.certPem.trim();
    const keyPem = input.keyPem.trim();
    const sni = hostOnly(input.sni);
    if (!certPem.includes('BEGIN CERTIFICATE')) throw new Error('certificate must be PEM (BEGIN CERTIFICATE)');
    if (!keyPem.includes('PRIVATE KEY')) throw new Error('key must be PEM (PRIVATE KEY)');
    if (!sni || net.isIP(sni)) throw new Error('SNI must be a host name the certificate is issued for (not an IP)');
    let cert: crypto.X509Certificate;
    let key: crypto.KeyObject;
    try {
      cert = new crypto.X509Certificate(certPem);
    } catch {
      throw new Error('certificate does not parse as X.509');
    }
    try {
      key = crypto.createPrivateKey(keyPem);
    } catch {
      throw new Error('private key does not parse (encrypted keys are not supported; upload an unencrypted PEM)');
    }
    if (!cert.checkPrivateKey(key)) throw new Error('the private key does not match the certificate');
    if (!cert.checkHost(sni)) throw new Error(`the certificate is not valid for "${sni}" (check its CN/SAN)`);
    if (new Date(cert.validTo).getTime() < Date.now()) throw new Error(`the certificate expired on ${cert.validTo}`);
    const dir = path.join(this.o.dataDir, 'tls');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const certFile = path.join(dir, 'cert.pem');
    const keyFile = path.join(dir, 'key.pem');
    fs.writeFileSync(certFile, certPem, { mode: 0o600 });
    fs.writeFileSync(keyFile, keyPem, { mode: 0o600 });
    const state = { certPem, keyPem, sni, createdAt: Date.now() };
    this.settings.setState('directTls', this.box.encrypt(JSON.stringify(state)));
    // one inbound row, created on demand (never seeded): VLESS raw + TLS, served on the direct endpoint only
    const now = Date.now();
    const row = this.db.prepare('SELECT id FROM inbounds WHERE tag = ?').get('vless-tls-raw') as { id: number } | undefined;
    const settingsJson = JSON.stringify({ security: 'tls', tlsSni: sni, certFile, keyFile });
    if (row) this.db.prepare('UPDATE inbounds SET enabled = 1, settings = ?, path = ? WHERE id = ?').run(settingsJson, '', row.id);
    else this.db.prepare("INSERT INTO inbounds(tag, protocol, transport, path, enabled, settings, created_at) VALUES ('vless-tls-raw', 'vless', 'raw', '', 1, ?, ?)").run(settingsJson, now);
    void this.syncAdapters();
    return { ok: true, info: this.directTlsInfo() };
  }

  /** Turns the feature off and removes the certificate and its inbound row. */
  clearDirectTls(): void {
    this.settings.setState('directTls', '');
    this.db.prepare("DELETE FROM inbounds WHERE tag = 'vless-tls-raw'").run();
    for (const f of ['cert.pem', 'key.pem']) {
      try {
        fs.rmSync(path.join(this.o.dataDir, 'tls', f), { force: true });
      } catch {
        /* ignore */
      }
    }
    void this.syncAdapters();
  }

  probe(): { uuid: string; password: string; mtSecret: string } {
    try {
      const p = JSON.parse(this.box.decrypt(this.settings.getState('probe')!));
      if (p && typeof p.uuid === 'string' && typeof p.password === 'string' && typeof p.mtSecret === 'string') return p;
    } catch {
      /* corrupt probe state: fall through and regenerate it */
    }
    const fresh = { uuid: crypto.randomUUID(), password: randomToken(18), mtSecret: newSecret() };
    this.settings.setState('probe', this.box.encrypt(JSON.stringify(fresh)));
    return fresh;
  }

  /** Per-profile admin override (profile_settings table); a profile without a row is enabled. */
  profileEnabled(id: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM profile_settings WHERE profile_id = ?').get(id) as { enabled: number } | undefined;
    return r ? !!r.enabled : true;
  }
  setProfileEnabled(id: string, enabled: boolean): void {
    this.db.prepare('INSERT INTO profile_settings(profile_id, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at').run(id, enabled ? 1 : 0, Date.now());
    this.invalidatePreview();
  }

  listInbounds(): InboundRow[] {
    const keys = this.realityKeys();
    const enabled = new Map((this.db.prepare('SELECT name, enabled FROM protocols').all() as Array<{ name: string; enabled: number }>).map((r) => [r.name, !!r.enabled]));
    const out: InboundRow[] = [];
    for (const r of this.db.prepare('SELECT * FROM inbounds ORDER BY id').all() as any[]) {
      // a corrupt settings row is skipped (and remembered) instead of being served with guessed defaults:
      // a guessed transport/security would produce a link that cannot connect
      const raw = String(r.settings ?? '').trim();
      let settings: InboundSettings | null = {};
      if (raw) {
        try {
          const v = JSON.parse(raw);
          settings = v && typeof v === 'object' && !Array.isArray(v) ? (v as InboundSettings) : null;
        } catch {
          settings = null;
        }
      }
      if (!settings) {
        this.corruptInbounds.add(r.tag);
        continue;
      }
      this.corruptInbounds.delete(r.tag);
      if (settings.security === 'reality' && keys) Object.assign(settings, { realityPublicKey: keys.publicKey, realityShortId: keys.shortId });
      out.push({ id: r.id, tag: r.tag, protocol: r.protocol, transport: r.transport, path: r.path, enabled: !!r.enabled && (enabled.get(r.protocol) ?? true), settings });
    }
    return out;
  }

  /** Inbound tags whose stored settings JSON could not be parsed (excluded from config generation). */
  readonly corruptInbounds = new Set<string>();

  rawInbounds() {
    return (this.db.prepare('SELECT * FROM inbounds ORDER BY id').all() as any[]).map((r) => ({ ...r, enabled: !!r.enabled, settings: jsonObject<InboundSettings>(r.settings, {}) }));
  }

  protocolEnabled(name: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM protocols WHERE name = ?').get(name) as { enabled: number } | undefined;
    return r ? !!r.enabled : true;
  }

  testResults(name: string): Record<string, TestResult> {
    const r = this.db.prepare('SELECT settings FROM protocols WHERE name = ?').get(name) as { settings: string } | undefined;
    try {
      return jsonObject<any>(r?.settings, {}).tests || {};
    } catch {
      return {};
    }
  }

  private saveTest(name: string, key: string, res: TestResult) {
    const r = this.db.prepare('SELECT settings FROM protocols WHERE name = ?').get(name) as { settings: string } | undefined;
    const s = jsonObject<any>(r?.settings, {});
    s.tests = { ...(s.tests || {}), [key]: res };
    this.db.prepare('UPDATE protocols SET settings = ?, last_test_at = ?, last_test_ok = ? WHERE name = ?').run(JSON.stringify(s), res.at, res.ok ? 1 : 0, name);
  }

  /** Host whose public IP says where a server really is. The built-in Direct and HTTPS servers are this panel: the
   *  HTTPS name usually points at a CDN (Cloudflare) whose IP says nothing about the server, so both use the direct
   *  address (IP or A name). A custom server uses its own address. */
  geoHost(s: ServerRow): string | null {
    if (s.kind === 'custom') return s.address || null;
    const auto = this.listServers().find((x) => x.kind === 'auto');
    const ep = auto ? this.endpointFor(auto) : null;
    // the HTTPS (edge / CDN) name is never the server's location
    const edge = this.httpsName()?.name;
    return ep?.address && ep.address !== edge ? ep.address : null;
  }

  /** Real country of a server (GeoIP of its public IP at runtime, cached; state 'unknown' / 'pending' when not known). */
  serverCountry(s: ServerRow): GeoCountry {
    // ARSHIA_NO_GEOIP=1: never send the server address to a GeoIP provider (flags show "unknown")
    return this.geo.peek(process.env.ARSHIA_NO_GEOIP === '1' ? null : this.geoHost(s));
  }

  /** Country of this panel's own server (the built-in Direct server's public address). */
  panelCountry(): GeoCountry {
    const auto = this.listServers().find((x) => x.kind === 'auto');
    return auto ? this.serverCountry(auto) : this.geo.peek(null);
  }

  /** Server name in config remarks, with the country's emoji flag in front when known (Settings → Network). */
  serverLabel(ep: { serverId: number | null; name: string }): string {
    if (!this.settings.network.remarkFlag || ep.serverId == null) return ep.name;
    const s = this.getServer(ep.serverId);
    const f = s ? emojiFlag(this.serverCountry(s).code) : '';
    return f ? `${f} ${ep.name}` : ep.name;
  }

  /** `prefix · user · PROTO-variant · server` (variant labels: WS, HU, gRPC, XHTTP-packet, REALITY-Vision …). */
  remark(username: string, protocol: string, variant: string, server: string) {
    const pre = this.settings.network.remarkPrefix;
    const v = variant === 'httpupgrade' ? 'HU' : variant === 'ws' ? 'WS' : variant;
    return `${pre ? pre + ' · ' : ''}${username} · ${protocol === 'shadowsocks' ? 'SS' : protocol.toUpperCase()}-${v} · ${server}`;
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    this.stopped = false;
    this.users.statusTransitions();
    await this.mtproto.start();
    await this.mtproto.sync(this.users.adapterUsers());
    this.capabilities = await detectCapabilities(this.o.dataDir).catch(() => null);
    for (const sv of this.listServers()) this.serverCountry(sv); // warm the GeoIP cache (non-blocking)
    if (this.protocolEnabled('xray')) {
      this.xray.sync(this.users.adapterUsers()).catch(() => undefined);
      this.xray.start()
        .then(() => this.runAllTests('system').catch(() => undefined))
        .catch((e) => this.logs.event('error', 'protocol', `xray start failed: ${(e as Error).message}`));
    }
    if (this.protocolEnabled('sudoku')) {
      void this.sudoku.start().catch((e) => this.logs.event('error', 'protocol', `sudoku start failed: ${(e as Error).message}`));
    }
    try { this.eventLoopHistogram.enable(); } catch { /* already enabled */ }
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
    // connection tracking runs faster than traffic accounting: a connection over the limit must not wait 30 s
    every(Number(process.env.ARSHIA_CONN_INTERVAL_MS) || 8_000, () => this.conns.poll());
    every(6 * 3600_000, () => this.conns.prune());
    every(60_000, () => this.healthTick());
    void this.conns.poll().catch(() => undefined);
    every(300_000, () => this.checkServers());
    every(6 * 3600_000, () => this.runAllTests('system'));
    const startupCheck = setTimeout(() => void this.checkServers().catch(() => undefined), 5000);
    startupCheck.unref();
    this.timers.push(startupCheck);
  }

  async stop() {
    this.stopped = true;
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.timers = [];
    await this.collectTraffic().catch(() => undefined);
    await this.xray.stop();
    await this.mtproto.stop();
    await this.sudoku.stop();
  }

  async syncAdapters(): Promise<void> {
    this.invalidatePreview();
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
    })()
      .catch((e) => this.logs.event('warn', 'protocol', `adapter sync failed: ${(e as Error).message}`))
      .finally(() => {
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

  private lastSudokuReconcile = 0;

  private sudokuPendingDeletes(): string[] {
    try {
      const raw = this.settings.getState('sudoku.pendingDeletes');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private saveSudokuPendingDeletes(list: string[]): void {
    this.settings.setState('sudoku.pendingDeletes', JSON.stringify([...new Set(list)].slice(0, 500)));
  }

  /** Push one panel user into the Sudoku core; a failure is logged and the reconcile tick heals it. */
  async syncSudokuUser(u: UserRow): Promise<void> {
    if (!u.allowedProtocols.includes('sudoku')) return;
    try {
      await this.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold', bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps });
    } catch (e) {
      this.logs.event('error', 'sudoku', `sync failed: ${(e as Error).message}`);
    }
  }

  /**
   * Remove the Sudoku core account of a panel user. When the core is down the alias is queued in settings and
   * the reconcile tick retries the delete, so deleting a user in the panel always reaches the core even after
   * a transient failure (the alias is gone from `users` by then, so the user loop alone cannot heal it).
   */
  async removeSudokuUser(username: string): Promise<boolean> {
    let su: ReturnType<SudokuService['findUserByAlias']>;
    try {
      su = this.sudoku.findUserByAlias(username);
    } catch (e) {
      this.logs.event('error', 'sudoku', `delete lookup failed: ${(e as Error).message}`);
      const pending = this.sudokuPendingDeletes();
      pending.push(username);
      this.saveSudokuPendingDeletes(pending);
      return false;
    }
    if (!su) {
      const pending = this.sudokuPendingDeletes();
      if (pending.includes(username)) this.saveSudokuPendingDeletes(pending.filter((a) => a !== username));
      return true;
    }
    try {
      await this.sudoku.deleteUser(su.id);
      const pending = this.sudokuPendingDeletes();
      if (pending.includes(username)) this.saveSudokuPendingDeletes(pending.filter((a) => a !== username));
      return true;
    } catch (e) {
      const pending = this.sudokuPendingDeletes();
      pending.push(username);
      this.saveSudokuPendingDeletes(pending);
      this.logs.event('error', 'sudoku', `delete failed: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Pushes the panel's user state into the Sudoku core again. A failed sync on create/edit/suspend/delete is
   * only logged at the time, so this periodic pass makes the panel the source of truth: any divergence is
   * healed within a few minutes without the owner touching the user.
   */
  async reconcileSudoku(force = false): Promise<void> {
    if (this.sudoku.state !== 'running') return;
    if (!force && Date.now() - this.lastSudokuReconcile < 5 * 60_000) return;
    this.lastSudokuReconcile = Date.now();
    // deletes that failed when they were requested are retried first
    const pending = this.sudokuPendingDeletes();
    if (pending.length) {
      const left: string[] = [];
      for (const alias of pending) {
        try {
          const su = this.sudoku.findUserByAlias(alias);
          if (su) await this.sudoku.deleteUser(su.id);
        } catch (e) {
          left.push(alias);
          this.logs.event('error', 'sudoku', `delete retry failed for ${alias}: ${(e as Error).message}`);
        }
      }
      this.saveSudokuPendingDeletes(left);
    }
    for (const u of this.users.all()) {
      if (!u.allowedProtocols.includes('sudoku')) {
        // a core account left behind after sudoku was removed from the user must not keep connecting
        try {
          if (this.sudoku.findUserByAlias(u.username)) {
            await this.sudoku.syncUser({ username: u.username, quotaBytes: 0, expireAt: null, allowed: false, canConnect: false });
          }
        } catch (e) {
          this.logs.event('error', 'sudoku', `reconcile block failed for ${u.username}: ${(e as Error).message}`);
        }
        continue;
      }
      try {
        await this.sudoku.syncUser({ username: u.username, quotaBytes: u.quotaBytes, expireAt: u.expireAt, allowed: true, canConnect: u.effectiveStatus === 'active' || u.effectiveStatus === 'on_hold', bandwidthUp: u.uploadMbps, bandwidthDown: u.downloadMbps });
      } catch (e) {
        this.logs.event('error', 'sudoku', `reconcile failed for ${u.username}: ${(e as Error).message}`);
      }
    }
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
    // an expired user's reserved credit returns to its operator exactly once (idempotent: quota_released)
    if (this.operators.releaseExpired()) this.activity.log('system', 'scheduler', 'operators.quota_released', null);
    const tr = this.users.statusTransitions();
    if (tr.some((t) => t.from !== undefined)) void this.syncAdapters();
    // a failed Sudoku sync is retried here (no-op unless the core is running and 5 minutes have passed)
    void this.reconcileSudoku().catch((e) => this.logs.event('error', 'sudoku', `reconcile failed: ${(e as Error).message}`));
    for (const t of tr) {
      if (t.to === 'expired') this.notes.add('warn', 'user.expired', `User ${t.user.username} expired`, '', `expired:${t.user.id}:${t.user.expireAt}`);
      if (t.to === 'limited') this.notes.add('warn', 'user.limited', `User ${t.user.username} reached the traffic limit`, '', `limited:${t.user.id}:${t.user.lastResetAt}`);
    }
    const now = Date.now();
    // Only the candidate rows (active users near expiry or near 90% of their quota) leave the database.
    // This used to map every user row into an object on every 30-second tick for the whole table.
    const soon = this.db
      .prepare(
        `SELECT id, username, expire_at, quota_bytes, used_up + used_down AS used, last_reset_at
           FROM users
          WHERE status != 'suspended'
            AND NOT (expire_at IS NOT NULL AND expire_at > 0 AND expire_at <= ?)
            AND NOT (quota_bytes > 0 AND used_up + used_down >= quota_bytes)
            AND NOT (start_on_first_use = 1 AND activated_at IS NULL)
            AND ((expire_at IS NOT NULL AND expire_at > 0 AND expire_at - ? < 86400000)
                 OR (quota_bytes > 0 AND (used_up + used_down) * 10 >= quota_bytes * 9))`
      )
      .all(now, now) as Array<{ id: number; username: string; expire_at: number | null; quota_bytes: number; used: number; last_reset_at: number | null }>;
    for (const u of soon) {
      if (u.expire_at && u.expire_at - now < 86_400_000) this.notes.add('info', 'user.expiring', `User ${u.username} expires within 24 hours`, '', `expiring:${u.id}:${u.expire_at}`, 7 * 86_400_000);
      if (u.quota_bytes > 0 && u.used / u.quota_bytes >= 0.9) this.notes.add('info', 'user.quota90', `User ${u.username} used 90% of the traffic limit`, '', `q90:${u.id}:${u.last_reset_at}`, 30 * 86_400_000);
    }
  }

  private lastXrayState = '';
  public lastEventLoopLagMs = 0;
  private lastMtprotoState = '';
  lastCpuPct: number | null = null;
  async healthTick() {
    const now = Date.now();
    // CPU of the whole container (panel + Xray + children) relative to its quota; the panel process alone as a fallback
    const cu = process.cpuUsage();
    const dt = (now - this.cpuPrev.t) * 1000;
    const procPct = dt > 0 ? ((cu.user - this.cpuPrev.u.user + cu.system - this.cpuPrev.u.system) / dt / this.sys.cpu().effective) * 100 : 0;
    this.cpuPrev = { t: now, u: cu };
    const cpu = this.sys.sampleCpuPct(now) ?? Math.min(100, procPct);
    this.eventLoopHistogram.disable();
    this.lastEventLoopLagMs = Math.round((this.eventLoopHistogram.mean || 0) / 1e6);
    this.eventLoopHistogram.reset();
    this.eventLoopHistogram.enable();
    const mem = this.sys.memory();
    this.lastCpuPct = cpu;
    this.db
      .prepare('INSERT INTO system_health(ts, cpu_pct, rss_bytes, mem_total, mem_free, load1, xray_up, mtproto_up, conns) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(now, Math.round(cpu * 10) / 10, process.memoryUsage().rss, mem.total, mem.free, os.loadavg()[0], this.xray.state === 'running' ? 1 : 0, this.mtproto.health().running ? 1 : 0, (this.gateway?.activeTunnels() ?? 0) + this.mtproto.activeCount());
    this.db.prepare('DELETE FROM system_health WHERE ts < ?').run(now - 7 * 86_400_000);
    if (this.protocolEnabled('xray') && this.lastXrayState === 'running' && this.xray.state !== 'running') this.notes.add('error', 'service.down', 'Xray service is not running', this.xray.lastError || '', `xraydown:${Math.floor(now / 3600_000)}`);
    this.lastXrayState = this.xray.state;
    // MTProto down notification (owner-only, deduped per hour)
    const mtprotoRunning = this.mtproto.health().running;
    if (this.settings.mtproto.enabled && this.lastMtprotoState === 'running' && !mtprotoRunning) this.notes.add('error', 'service.down', 'Telegram proxy (MTProto) is not running', this.mtproto.lastError || '', `mtprotodown:${Math.floor(now / 3600_000)}`);
    this.lastMtprotoState = mtprotoRunning ? 'running' : 'stopped';
    // a Sudoku core whose controller/listener died must stop reporting "running" (and stop issuing links)
    if (this.sudoku.state === 'running') void this.sudoku.verifyRunning().catch(() => undefined);
    // resource alerts (owner-only, deduped per hour)
    const memPct = mem.total > 0 ? (mem.used / mem.total) * 100 : 0;
    if (memPct >= 90) this.notes.add('warn', 'resource.memory', `High memory usage: ${memPct.toFixed(1)}%`, '', `memhigh:${Math.floor(now / 3600_000)}`);
    if (cpu >= 90) this.notes.add('warn', 'resource.cpu', `High CPU usage: ${cpu.toFixed(1)}%`, '', `cpuhigh:${Math.floor(now / 3600_000)}`);
    const disk = this.sys.disk(this.o.dataDir);
    if (disk && disk.total > 0) {
      const diskPct = (disk.used / disk.total) * 100;
      if (diskPct >= 95) this.notes.add('error', 'resource.disk', `Low disk space: ${diskPct.toFixed(1)}% used`, '', `disklow:${Math.floor(now / 3600_000)}`);
    }
  }

  // ---------------------------------------------------------------- servers & endpoints

  private mapServer(r: any): ServerRow {
    return {
      id: r.id, name: r.name, kind: r.kind, address: r.address, port: r.port, tls: !!r.tls, sni: r.sni, hostHeader: r.host_header, fingerprint: r.fingerprint,
      enabled: !!r.enabled, protocols: jsonArray<string>(r.protocols), transports: jsonArray<string>(r.transports ?? '[]'), status: r.status, lastCheckAt: r.last_check_at, lastError: r.last_error, latencyMs: r.latency_ms, note: r.note, createdAt: r.created_at
    };
  }

  listServers(): ServerRow[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY id').all() as any[]).map((r) => this.mapServer(r));
  }

  getServer(id: number): ServerRow | null {
    return this.listServers().find((s) => s.id === id) ?? null;
  }

  /**
   * HTTPS name in front of the panel: PUBLIC_DOMAIN → Settings → learned from an https admin visit → ALTARE_URL.
   * The full value is kept (explicit port and path prefix included — see parseHttpsNameValue); a value that
   * cannot be an HTTPS edge is skipped and reported by httpsNameError() instead of being silently truncated
   * to a bare host on :443.
   */
  httpsName(): { name: string; source: string; port: number; pathPrefix: string } | null {
    const env = process.env;
    const pick: Array<[string, string | undefined]> = [
      ['PUBLIC_DOMAIN', env.PUBLIC_DOMAIN],
      ['settings', this.settings.network.publicDomain],
      ['learned', this.settings.getState('learnedHttpsName') || ''],
      ['ALTARE_URL', env.ALTARE_URL]
    ];
    for (const [source, raw] of pick) {
      const parsed = parseHttpsNameValue(raw);
      if (parsed && 'value' in parsed) return { ...parsed.value, source };
    }
    return null;
  }

  /** Why a configured HTTPS-name value was rejected (null when every set value parses, or none is set). */
  httpsNameError(): string | null {
    const env = process.env;
    const pick: Array<[string, string | undefined]> = [
      ['PUBLIC_DOMAIN', env.PUBLIC_DOMAIN],
      ['Settings → Network → HTTPS name', this.settings.network.publicDomain],
      ['learned HTTPS name', this.settings.getState('learnedHttpsName') || ''],
      ['ALTARE_URL', env.ALTARE_URL]
    ];
    for (const [source, raw] of pick) {
      const parsed = parseHttpsNameValue(raw);
      if (parsed && 'error' in parsed) return `${source}: ${parsed.error} — https configs are not issued from it`;
      if (parsed) return null; // the first usable value wins; later values are not consulted
    }
    return null;
  }

  /**
   * Host to advertise in a Sudoku link. Sudoku is a raw TCP listener on its own port, not a service
   * behind the HTTPS edge, so only a direct A record or the public IP counts (never the edge name,
   * never loopback/private): '' means no Sudoku link is issued.
   */
  sudokuLinkHost(): string {
    let publicHost = '';
    try { publicHost = new URL(this.publicUrl.value?.origin ?? '').hostname; } catch { /* none yet */ }
    return sudokuAdvertisedHost({ directName: this.directName(), publicHost });
  }

  /** Plain DNS name for direct IP:port links and MTProto: DIRECT_DOMAIN → Settings (else the detected host/IP). */
  directName(): string {
    const n = hostOnly(process.env.DIRECT_DOMAIN) || this.settings.network.directDomain;
    return n && !net.isIP(n) ? n : '';
  }

  /**
   * Remember the HTTPS name (and non-443 port) an admin opened the panel with; only used when none is
   * configured. Learning a name only ADDS https configs — the default transport route is 'both', so a
   * learned name can never remove the working direct configs.
   */
  learnHttpsName(host: string): boolean {
    const parsed = parseHttpsNameValue(host);
    if (!parsed || !('value' in parsed)) return false;
    const stored = parsed.value.port === 443 ? parsed.value.name : `${parsed.value.name}:${parsed.value.port}`;
    if (this.settings.getState('learnedHttpsName') === stored) return false;
    this.settings.setState('learnedHttpsName', stored);
    return true;
  }

  /** Panel URL shown everywhere (READY block, dashboard): the HTTPS name when there is one. */
  panelUrl(): string | null {
    const h = this.httpsName();
    if (h) return `https://${h.name}${h.port === 443 ? '' : `:${h.port}`}${h.pathPrefix}${this.o.basePath}/`;
    return this.publicUrl.value?.panelUrl ?? null;
  }

  endpointFor(s: ServerRow): Endpoint | null {
    const base = this.o.basePath;
    if (s.kind === 'https') {
      const h = this.httpsName();
      if (!h) return null;
      // Port/path come from the HTTPS-name value itself; SNI/Host/address overrides on the server row
      // (Servers page) win over the name. Nothing is silently dropped to :443 or the bare name.
      return {
        serverId: s.id, name: s.name,
        address: s.address || h.name,
        port: s.port && s.port !== 443 ? s.port : h.port,
        tls: true,
        sni: s.sni || h.name,
        hostHeader: s.hostHeader || h.name,
        fingerprint: s.fingerprint || 'chrome',
        pathPrefix: h.pathPrefix + base,
        httpOnly: true, edgeXhttp: this.settings.network.xhttpOnEdge
      };
    }
    if (s.kind === 'auto') {
      const n = this.settings.network;
      const direct = this.directName();
      const e = direct
        ? { host: direct, port: Number(process.env.LINK_PORT) || n.linkPort || this.publicPort, tls: false }
        : linkEndpoint({ linkHost: n.linkHost, linkPort: n.linkPort, linkTls: n.linkTls, publicUrl: this.publicUrl.value, listenPort: this.publicPort });
      if (!e || !e.port) return null;
      return { serverId: s.id, name: s.name, address: e.host, port: e.port, tls: e.tls, sni: e.tls ? e.host : '', hostHeader: e.tls ? e.host : '', fingerprint: s.fingerprint || 'chrome', pathPrefix: base };
    }
    if (!s.address || !s.port) return null;
    // A custom address may itself carry a scheme/port/path (cdn.example.com:8443/edge): keep those parts
    // instead of emitting them verbatim as a host name no client can dial.
    let address = s.address;
    let port = s.port;
    let pathPrefix = base;
    if (!net.isIPv6(address) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(address) || address.includes('/') || /^[^:]+:\d+$/.test(address))) {
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`);
        if (u.hostname) {
          address = u.hostname.replace(/^\[|\]$/g, '');
          if (u.port) port = Number(u.port);
          const pp = u.pathname.replace(/\/+$/, '');
          if (pp && pp !== '/') pathPrefix = pp + base;
        }
      } catch {
        return null; // an unparseable custom address issues nothing rather than a dead link
      }
    }
    return { serverId: s.id, name: s.name, address, port, tls: s.tls, sni: s.sni || (s.tls ? address : ''), hostHeader: s.hostHeader || (s.tls ? address : ''), fingerprint: s.fingerprint || 'chrome', pathPrefix };
  }

  /** A transport the HTTPS edge can actually carry (non-REALITY WS/HTTPUpgrade, and XHTTP when xhttpOnEdge). */
  isEdgeTransport(t: string): boolean {
    return t === 'ws' || t === 'httpupgrade' || (t === 'xhttp' && !!this.settings.network.xhttpOnEdge);
  }

  /**
   * Address policy for one transport: 'both' (the default — direct IP:port AND the HTTPS name), 'edge'
   * (only the HTTPS name) or 'direct' (only the direct server). Edge-only is used ONLY when the admin
   * explicitly chose it: merely having (or learning) an HTTPS name must never remove the direct configs,
   * because the edge may be filtered or dead from the user's network while the direct address works.
   * Invalid/unknown values read as 'both' so a corrupt settings cell never removes configs.
   */
  transportPolicy(t: string): 'both' | 'edge' | 'direct' {
    const raw = this.settings.network.transportRoutes?.[t];
    return raw === 'edge' || raw === 'direct' || raw === 'both' ? raw : 'both';
  }

  /** Can the built-in server of this kind actually serve transport t right now (enabled, addressed, in scope)? */
  private sideUsable(kind: 'auto' | 'https', t: string): boolean {
    return this.listServers().some((sv) => sv.kind === kind && sv.enabled && (!sv.transports.length || sv.transports.includes(t)) && this.endpointFor(sv) != null);
  }

  /**
   * The policy that really applies: an explicit 'edge' with no usable HTTPS side (HTTPS server disabled,
   * no/invalid HTTPS name, transport out of the HTTPS server's scope) falls back to 'both' instead of
   * producing zero ws/hu/xhttp configs; symmetrically for 'direct' with no usable direct side. The
   * fallback is reported as a warning in the catalog/addressing report, never silent.
   */
  effectiveTransportPolicy(t: string): 'both' | 'edge' | 'direct' {
    const p = this.transportPolicy(t);
    if (p === 'edge' && !this.sideUsable('https', t)) return 'both';
    if (p === 'direct' && !this.sideUsable('auto', t)) return 'both';
    return p;
  }

  /** Warning when the configured route cannot be honoured and issuance fell back (null when it can). */
  transportFallbackWarning(t: string): string | null {
    const p = this.transportPolicy(t);
    if (p === this.effectiveTransportPolicy(t)) return null;
    if (p === 'edge') {
      const https = this.listServers().find((sv) => sv.kind === 'https');
      const why = !this.httpsName()
        ? 'no usable HTTPS name is configured'
        : https && !https.enabled
          ? 'the HTTPS server is disabled (enable it on the Servers page)'
          : `the HTTPS server does not carry ${t} (its transport scope)`;
      return `Transport ${t} is routed to the HTTPS name but ${why} — falling back to the direct address so its configs are not lost.`;
    }
    const auto = this.listServers().find((sv) => sv.kind === 'auto');
    const why = auto && !auto.enabled ? 'the Direct server is disabled' : 'the Direct server has no usable address';
    return `Transport ${t} is routed to the direct address but ${why} — falling back to the HTTPS name so its configs are not lost.`;
  }

  /**
   * Can this server carry configs of this transport? (its own scope first, then the transport policy). A REALITY
   * inbound terminates TLS itself and the edge never carries it, so the transport policy is not applied to it —
   * a REALITY+XHTTP inbound must keep its direct address even when plain XHTTP is routed to the edge.
   * A per-user scheme selection of exactly one side ('http' only / 'https' only) is an explicit choice for
   * that user and wins over the global route: otherwise schemes=['http'] would silently lose every
   * ws/hu/xhttp config whenever the global route is 'edge' (and vice versa).
   */
  serverServesTransport(s: ServerRow, transport: string, security?: string, schemes?: Scheme[]): boolean {
    if (s.transports.length && !s.transports.includes(transport)) return false;
    if (s.kind === 'auto' || s.kind === 'https') {
      if (schemes?.length === 1 && ((schemes[0] === 'http' && s.kind === 'auto') || (schemes[0] === 'https' && s.kind === 'https'))) return true;
      const p = security === 'reality' ? 'both' : this.effectiveTransportPolicy(transport);
      if (p === 'edge' && s.kind !== 'https') return false;
      if (p === 'direct' && s.kind !== 'auto') return false;
    }
    return true;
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
  async configsFor(userId: number, opts: { protocol?: string; limit?: number; nodeId?: number; localOnly?: boolean } = {}): Promise<ConfigEntry[]> {
    const u = this.users.adapterUser(userId);
    if (!u) return [];
    const row = this.users.get(userId);
    // A node-only user must never be served by this panel, and a local-only user never by a node: the source is
    // stored on the user, not inferred from whether a node happens to answer.
    const source = row?.configSource ?? 'both';
    const localAllowed = source !== 'nodes';
    const nodesAllowed = source !== 'local';
    // A node-scoped request ("Netherlands only") must not fall back to the local panel: start empty.
    const sel = row ? selectionOf(row) : ALL_SELECTION;
    // the user's scheme selection is passed into generation: schemes=['http'] must still produce the
    // direct ws/hu/xhttp configs even when the global transport route is 'edge' (and vice versa)
    const built = opts.nodeId || !localAllowed ? [] : this.buildEntries(u, userId, { schemes: sel.schemes });
    // Issuance gate: Xray configs are handed out only while the core is actually running (or inside the
    // short restart grace — see XrayAdapter.issuable). A dead/uninstalled core contributes no Xray
    // entries instead of a full subscription of configs that can never connect; MTProto/Sudoku/node
    // entries are unaffected. Preview/catalog still show what *would* be issued, with a hard warning.
    const out = this.xray.issuable() ? built : built.filter((e) => !['vless', 'vmess', 'trojan', 'shadowsocks'].includes(e.protocol));
    let list = out.filter((e) => matchesSelection(e, sel));
    // Sudoku is an independent Go core: append a real per-user link when the user has it and can connect.
    if (!opts.nodeId && localAllowed && row?.allowedProtocols?.includes('sudoku') && u.allowedProtocols.includes('sudoku') && this.protocolEnabled('sudoku') && this.sudoku.state === 'running' && u.canConnect && (opts.protocol === undefined || opts.protocol === 'sudoku')) {
      try {
        const su = await this.sudoku.syncUser({ username: row.username, quotaBytes: row.quotaBytes, expireAt: row.expireAt, allowed: true, canConnect: u.canConnect });
        const host = this.sudokuLinkHost();
        const port = this.sudoku.port();
        // No reachable public host (or no port): issue NO Sudoku link instead of one pointing at
        // 127.0.0.1 / the HTTPS edge name, which no remote user can dial on the Sudoku port.
        if (su && host && port > 0 && !su.blocked && !(su.expiresAt && su.expiresAt < Date.now())) {
          const link = this.sudoku.exportUserLink(su.id, `${host}:${port}`);
          const ep: Endpoint = { serverId: null, name: 'sudoku', address: host, port, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: '' };
          const remainingBytes = row.quotaBytes > 0 ? Math.max(0, row.quotaBytes - row.used) : null;
          const remainingDays = row.expireAt ? Math.max(0, Math.ceil((row.expireAt - Date.now()) / 86_400_000)) : null;
          const parts: string[] = [];
          if (remainingBytes !== null) parts.push(`${(remainingBytes / 1e9).toFixed(2)} GB left`);
          if (remainingDays !== null) parts.push(`${remainingDays} d left`);
          const remark = `Sudoku · ${row.username}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
          list.push({ protocol: 'sudoku', transport: 'raw', variant: 'Sudoku', inboundTag: 'sudoku', remark, link, endpoint: ep, params: {} });
        }
      } catch (e) {
        this.logs?.event?.('error', 'sudoku', `subscription link failed: ${(e as Error).message}`);
      }
    }
    // Configs that live on an assigned node are appended here, fetched from that node's own API. The local
    // panel is never used as a substitute: a node-scoped request returns only that node's entries, and a dead
    // node simply contributes nothing while the rest of the list stays intact.
    if (this.nodesSvc && !opts.localOnly && nodesAllowed) {
      try {
        const remoteEntries = await this.nodesSvc.configEntriesFor(userId, { nodeId: opts.nodeId });
        if (remoteEntries.length) list = list.concat(remoteEntries);
      } catch (e) {
        this.logs?.event?.('warn', 'nodes', `configs for user ${userId} from nodes failed: ${(e as Error).message}`);
      }
    }
    if (opts.protocol) list = list.filter((e) => e.protocol === opts.protocol);
    // cleartext VLESS/Trojan (⚠ no-TLS) always last: newer clients reject it, so it must not be the
    // first config a client tries or auto-selects (smart order, when the admin enabled it, still wins)
    list = [...list.filter((e) => !isCleartextPublicEntry(e)), ...list.filter((e) => isCleartextPublicEntry(e))];
    if (this.settings.network.smartOrder) list = this.smartSort(list);
    if (opts.limit && opts.limit > 0) list = list.slice(0, opts.limit);
    return list;
  }

  /**
   * The unfiltered preview entry list (every server × inbound × client variant) is identical for the dashboard
   * count, the catalog and the Create-user preview. It is reused for a short time so polling dashboards do not
   * rebuild every share link on each request; any real change bumps the cache through `invalidatePreview()`.
   *
   * The key is the inputs themselves, not a counter: a row edited behind the panel's back (a corrupt settings cell,
   * a manual database fix) still produces a new key, so a corrupt inbound is never served from the cache.
   */
  private previewCache: { key: string; entries: ConfigEntry[] } | null = null;
  invalidatePreview(): void {
    this.previewCache = null;
  }
  private previewKey(): string {
    const n = this.settings.network;
    return JSON.stringify([
      this.listInbounds().map((i) => [i.id, i.tag, i.protocol, i.transport, i.path, i.enabled ? 1 : 0, i.settings]),
      this.listServers().map((s) => [s.id, s.name, s.kind, s.address, s.port, s.tls ? 1 : 0, s.sni, s.hostHeader, s.fingerprint, s.enabled ? 1 : 0, s.protocols, s.transports]),
      n.transportRoutes ?? {},
      this.httpsName() ? `${this.httpsName()!.name}:${this.httpsName()!.port}${this.httpsName()!.pathPrefix}` : '',
      this.directName(),
      this.publicUrl.value?.origin ?? '',
      process.env.LINK_PORT ?? '',
      n.linkHost,
      n.linkPort,
      n.linkTls,
      n.xhttpOnEdge,
      n.smartOrder,
      this.o.basePath,
      this.protocolEnabled('xray'),
      // core states are part of the key: a core stopping/starting (or a binary swap) must never be
      // served stale preview entries built under the previous state
      this.xray.state,
      this.xray.binary?.version ?? '',
      this.xray.issuable(),
      this.sudoku.state,
      this.sudoku.port(),
      !!this.gateway,
      this.mtproto.health().running,
      this.mtproto.dcReachable
    ]);
  }
  private previewEntries(): ConfigEntry[] {
    const key = this.previewKey();
    if (this.previewCache && this.previewCache.key === key) return this.previewCache.entries;
    const entries = this.buildEntries(this.previewUser('preview', [...SELECTABLE_PROTOCOLS]));
    this.previewCache = { key, entries };
    return entries;
  }

  /**
   * Unfiltered configs of an adapter user (servers × inbounds × client variants + custom configurations of
   * `userId`). `opts.schemes` is the user's scheme selection: a single-side selection overrides the global
   * transport route for that side (see serverServesTransport).
   */
  buildEntries(u: AdapterUser, userId?: number, opts: { schemes?: Scheme[] } = {}): ConfigEntry[] {
    const out: ConfigEntry[] = [];
    // hoist the two capability flags and the server list: they do not change within one build
    const xrayOn = this.protocolEnabled('xray');
    const mtprotoOn = this.mtproto.health().running;
    const servers = this.listServers().filter((s) => s.enabled).sort((a, b) => (a.kind === 'https' ? 0 : 1) - (b.kind === 'https' ? 0 : 1) || a.id - b.id);
    const autoServer = servers.find((s) => s.kind === 'auto') ?? null;
    for (const s of servers) {
      const ep = this.endpointFor(s);
      if (!ep) continue;
      const allowed = (p: string) => !s.protocols.length || s.protocols.includes(p);
      const scoped: AdapterUser = { ...u, allowedProtocols: u.allowedProtocols.filter(allowed) };
      const batch: ConfigEntry[] = [];
      if (xrayOn) {
        // one entry per inbound the server may carry: the server's transport scope and the per-transport address
        // policy are applied here, where the inbound (and so its transport) is known.
        const ibs = this.listInbounds();
        for (const ib of ibs) {
          if (!ib.enabled || !scoped.allowedProtocols.includes(ib.protocol)) continue;
          if (!this.serverServesTransport(s, ib.transport, ib.settings.security, opts.schemes)) continue;
          batch.push(...this.xray.buildConfigs(scoped, [ep], new Set([ib.id])));
        }
      }
      // MTProto is a raw-TCP proxy on the panel port: issue it only for a server that is in scope for it
      // (protocol + raw transport) — never for the HTTPS edge or a TLS front. The explicit Direct (auto)
      // endpoint carries it at whatever address the admin/host configured (FORCE_HOST / SERVER_IP /
      // linkHost / direct name), exactly like the Xray configs on that same endpoint: rejecting a
      // private/loopback direct address here silently removed the Telegram proxy from every
      // single-port host whose allocated address is private, while its Xray configs were issued.
      // A custom server row is different — nothing proves its address reaches this panel, so a
      // loopback/private/reserved custom address still issues no tg:// link.
      if (mtprotoOn && this.mtprotoServes(s, ep)) batch.push(...this.mtproto.buildConfigs(scoped, [ep]));
      for (const e of batch) e.serverKind = s.kind;
      out.push(...batch);
    }
    // custom configurations (Configurations page)
    const inbounds = new Map(this.listInbounds().map((i) => [i.id, i]));
    for (const c of (userId != null ? (this.db.prepare('SELECT * FROM configurations WHERE user_id = ? AND enabled = 1 ORDER BY id').all(userId) as any[]) : [])) {
      const ib = inbounds.get(c.inbound_id);
      if (!ib || !ib.enabled || !u.allowedProtocols.includes(ib.protocol)) continue;
      const srv = c.server_id ? this.getServer(c.server_id) : autoServer;
      const baseEp = srv ? this.endpointFor(srv) : null;
      const ov = jsonObject<Record<string, any>>(c.overrides, {});
      if (!baseEp && !ov.address) continue;
      // A pinned configuration must not smuggle a transport past the server it points at. When it carries its own
      // explicit address override it is a standalone endpoint (the admin pinned the address, not the server), so
      // the server's transport scope/policy does not apply — that keeps existing valid overrides working.
      if (srv && !ov.address && !this.serverServesTransport(srv, ib.transport, ib.settings.security, opts.schemes)) continue;
      const ep: Endpoint = {
        ...(baseEp ?? { serverId: null, name: 'custom', address: '', port: 0, tls: false, sni: '', hostHeader: '', fingerprint: 'chrome', pathPrefix: this.o.basePath }),
        ...(ov.address ? { address: ov.address } : {}),
        ...(ov.port ? { port: ov.port } : {}),
        ...(ov.tls !== undefined ? { tls: !!ov.tls } : {}),
        ...(ov.sni !== undefined ? { sni: ov.sni } : {}),
        ...(ov.host !== undefined ? { hostHeader: ov.host } : {}),
        ...(ov.fingerprint ? { fingerprint: ov.fingerprint } : {})
      };
      // a pinned endpoint is gated on capability too: gRPC/REALITY/raw-TLS through a TLS front is impossible
      if (!endpointCanServe(ep, ib)) continue;
      const cleartext = (ib.protocol === 'vless' || ib.protocol === 'trojan') && ib.settings.security !== 'reality' && ib.settings.security !== 'tls' && !ep.tls && isReachableLinkHost(ep.address);
      out.push(entryFromParams(paramsFor(u, ib, ep, `${c.name}${cleartext ? ' · ⚠ no-TLS' : ''}`), ib.tag, ep));
    }
    // one link per config: never hand a client the same config twice (duplicate inbounds / servers with one address)
    const seen = new Set<string>();
    const deduped = out.filter((e) => {
      const k = `${e.protocol}|${e.link}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // cleartext VLESS/Trojan last (labelled ⚠ no-TLS): deprioritised, not dropped — see catalog.ts
    return [...deduped.filter((e) => !isCleartextPublicEntry(e)), ...deduped.filter((e) => isCleartextPublicEntry(e))];
  }

  /**
   * May this server carry the MTProto (Telegram proxy) link? Scope + a raw-TCP address.
   * The Direct (auto) endpoint is the panel's own explicitly configured address, so it carries
   * MTProto even when that address is private/loopback (host-allocated single-port addresses
   * often are) — the same address its Xray configs already use. Custom rows must be publicly
   * reachable: an unproven private/loopback custom address is dead for remote users.
   * The HTTPS edge / any TLS front never carries raw MTProto.
   */
  mtprotoServes(s: ServerRow, ep: Endpoint): boolean {
    if (s.kind === 'https' || ep.tls || ep.httpOnly) return false;
    if (s.protocols.length && !s.protocols.includes('mtproto')) return false;
    if (s.transports.length && !s.transports.includes('raw')) return false;
    if (!ep.address || !(ep.port > 0) || isUnspecifiedHost(ep.address)) return false;
    return s.kind === 'auto' || isReachableLinkHost(ep.address);
  }

  /** A synthetic adapter user for previews (no database row, throwaway credentials). */
  private previewUser(username: string, protocols: string[]): AdapterUser {
    return {
      id: 0,
      username,
      creds: { uuid: '00000000-0000-4000-8000-000000000000', password: 'preview-password', mtSecret: '00'.repeat(16) },
      allowedProtocols: protocols,
      canConnect: true
    };
  }

  /**
   * Which address schemes really exist right now: `http` = the direct endpoint, `https` = the HTTPS name.
   * Derived from the entries the panel actually generates (not from a host name containing a dot), so it is
   * the same answer the subscription will give.
   */
  schemeAvailability(): { http: boolean; https: boolean; httpsName: string | null } {
    const entries = this.previewEntries();
    let http = false;
    let https = false;
    for (const e of entries) {
      if (e.endpoint.tls) https = true;
      else http = true;
      if (http && https) break;
    }
    return { http, https, httpsName: this.httpsName()?.name ?? null };
  }

  /**
   * Drops scheme values that produce no config at all (backend-side validation; the UI cannot be trusted for this).
   * Per entry, not per host: a custom configuration may legitimately be an https link even when the panel itself
   * has no HTTPS name, and it must keep working.
   */
  private narrowSchemes(sel: ConfigSelection, entries: ConfigEntry[]): { sel: ConfigSelection; dropped: Scheme[] } {
    const keep = sel.schemes.filter((s) => entries.some((e) => matchesSelection(e, { ...sel, schemes: [s] })));
    return { sel: { ...sel, schemes: keep }, dropped: sel.schemes.filter((s) => !keep.includes(s)) };
  }

  /**
   * Everything the four selection sections can offer right now, with the number of real configs behind each
   * value — measured from the running server's inbounds/servers, never from a fixed list.
   */
  catalogOptions(): {
    protocols: Array<{ value: string; label: string; configs: number; available: boolean }>;
    schemes: Array<{ value: Scheme; label: string; configs: number; available: boolean }>;
    securities: Array<{ value: Security; label: string; configs: number; available: boolean }>;
    transports: Array<{ value: Transport; label: string; configs: number; available: boolean }>;
    total: number;
    httpsName: string | null;
    transportRoutes: Record<string, 'both' | 'edge' | 'direct'>;
    /** 'direct-only' => hide the scheme picker entirely (no HTTPS name); 'both' => show it. */
    schemeMode: 'direct-only' | 'https-only' | 'both';
    combos: Array<{ protocol: string; scheme: Scheme; security: Security; transport: Transport; configs: number }>;
    warnings: string[];
  } {
    const entries = this.previewEntries();
    const by = <T extends string>(values: readonly T[], pick: (e: ConfigEntry) => string) => {
      const counts = new Map<string, number>();
      for (const e of entries) counts.set(pick(e), (counts.get(pick(e)) ?? 0) + 1);
      return values.map((value) => ({ value, label: value, configs: counts.get(value) ?? 0, available: (counts.get(value) ?? 0) > 0 }));
    };
    const combos = new Map<string, { protocol: string; scheme: Scheme; security: Security; transport: Transport; configs: number }>();
    for (const e of entries) {
      const pr = entryProfile(e);
      const k = `${pr.protocol}|${pr.scheme}|${pr.security}|${pr.transport}`;
      const c = combos.get(k) ?? { ...pr, configs: 0 };
      c.configs++;
      combos.set(k, c);
    }
    const warnings: string[] = [];
    const h = this.httpsName();
    const httpsErr = this.httpsNameError();
    if (httpsErr) warnings.push(httpsErr);
    else if (!h) warnings.push('No HTTPS name is configured (Settings → Network): https configs cannot be produced yet.');
    if (!this.protocolEnabled('xray')) warnings.push('Xray is disabled: no Xray config is issued.');
    else if (!this.xray.issuable()) warnings.push(`Xray core is ${this.xray.state}${this.xray.lastError ? ` (${this.xray.lastError})` : ''}: Xray configs below are NOT being issued to subscriptions right now.`);
    else if (this.xray.state !== 'running') warnings.push(`Xray core is ${this.xray.state} (starting/restarting): configs are issued only inside the short issuance grace and connect once the core is running.`);
    if (this.protocolEnabled('sudoku') && this.sudoku.state !== 'running') warnings.push(`Sudoku core is ${this.sudoku.state}: no Sudoku config is issued. Sudoku also needs its own reachable TCP port (${this.sudoku.port()}), separate from the panel port — on a single-port host it cannot work.`);
    else if (this.protocolEnabled('sudoku')) warnings.push(`Sudoku needs its own reachable TCP port (${this.sudoku.port()}), separate from the panel port; on a single-port host that port is unreachable from outside.`);
    if (!this.mtproto.health().running) warnings.push('MTProto is not running: no tg:// config can be produced right now.');
    if (entries.some((e) => isCleartextPublicEntry(e))) warnings.push(CLEARTEXT_WARNING);
    // a transport routed to an address that cannot carry it falls back instead of yielding nothing —
    // say so, and say when the edge cannot carry the transport at all
    for (const t of TRANSPORT_VALUES) {
      const pol = this.transportPolicy(t);
      const fb = this.transportFallbackWarning(t);
      if (fb) warnings.push(fb);
      if (pol === 'edge' && t !== 'ws' && t !== 'httpupgrade' && !(t === 'xhttp' && this.settings.network.xhttpOnEdge)) warnings.push(`Transport ${t} is routed to the HTTPS name, but the edge does not carry it (see the addressing report).`);
    }
    const schemes = by(SCHEME_VALUES, (e) => (e.endpoint.tls ? 'https' : 'http'));
    const httpOn = schemes.find((s) => s.value === 'http')!.available;
    const httpsOn = schemes.find((s) => s.value === 'https')!.available;
    return {
      protocols: [...by(SELECTABLE_PROTOCOLS, (e) => e.protocol), ...(this.protocolEnabled('sudoku') && this.sudoku.state === 'running' ? [{ value: 'sudoku', label: 'sudoku', configs: this.sudoku.userCount(), available: true }] : [])],
      schemes: schemes as any,
      schemeMode: (httpOn && httpsOn ? 'both' : httpsOn ? 'https-only' : 'direct-only') as 'direct-only' | 'https-only' | 'both',
      securities: by(SECURITY_VALUES, (e) => entryProfile(e).security) as any,
      transports: by(TRANSPORT_VALUES, (e) => entryProfile(e).transport) as any,
      total: entries.length,
      httpsName: h?.name ?? null,
      transportRoutes: { ...(this.settings.network.transportRoutes ?? {}) },
      combos: [...combos.values()].sort((a, b) => b.configs - a.configs || a.protocol.localeCompare(b.protocol)),
      warnings
    };
  }

  /**
   * Address report: for each transport, which address actually carries it right now and what an admin can expect
   * from routing it. Everything is measured from the entries the panel really generates (not from assumptions):
   * `https`/`direct` counts come from the generated configs, `edgeCapable` from the same edge rule the gateway uses.
   */
  addressingReport(): {
    httpsName: string | null;
    directAddress: string | null;
    xhttpOnEdge: boolean;
    routes: Record<string, 'both' | 'edge' | 'direct'>;
    /** Only what the admin explicitly saved (Settings saves against this, so untouched transports stay untouched). */
    explicitRoutes: Record<string, 'both' | 'edge' | 'direct'>;
    transports: Array<{
      transport: string;
      policy: 'both' | 'edge' | 'direct';
      /** What issuance really does after the no-zero-configs fallback (differs from policy only on fallback). */
      effectivePolicy: 'both' | 'edge' | 'direct';
      fallback: boolean;
      inbounds: number;
      edgeCapable: boolean;
      httpsConfigs: number;
      directConfigs: number;
      servers: Array<{ id: number; name: string; kind: string; address: string | null; port: number | null; tls: boolean }>;
    }>;
    warnings: string[];
  } {
    const entries = this.previewEntries();
    const h = this.httpsName();
    const auto = this.listServers().find((s) => s.kind === 'auto');
    const autoEp = auto ? this.endpointFor(auto) : null;
    const enabled = this.listServers().filter((s) => s.enabled);
    const inbounds = this.listInbounds().filter((i) => i.enabled);
    const routes: Record<string, 'both' | 'edge' | 'direct'> = {};
    const warnings: string[] = [];
    const transports = TRANSPORT_VALUES.map((t) => {
      const pol = this.transportPolicy(t);
      routes[t] = pol;
      const ibs = inbounds.filter((i) => i.transport === t);
      const canEdge = ibs.some((ib) => edgeCapable(ib, this.settings.network.xhttpOnEdge));
      const mine = entries.filter((e) => e.transport === t);
      const servers = enabled
        .filter((sv) => ibs.some((ib) => this.serverServesTransport(sv, t, ib.settings.security)) && (!sv.protocols.length || ibs.some((ib) => sv.protocols.includes(ib.protocol))))
        .map((sv) => {
          const ep = this.endpointFor(sv);
          return { id: sv.id, name: sv.name, kind: sv.kind, address: ep?.address ?? null, port: ep?.port ?? null, tls: !!ep?.tls };
        });
      const row = {
        transport: t,
        policy: pol,
        effectivePolicy: this.effectiveTransportPolicy(t),
        fallback: this.effectiveTransportPolicy(t) !== pol,
        inbounds: ibs.length,
        edgeCapable: canEdge,
        // counted by the side of the routing that produced them (HTTPS server vs direct/custom), not by the
        // endpoint's TLS flag: a direct server with linkTls answers on TLS but is still the direct side
        httpsConfigs: mine.filter((e) => e.serverKind === 'https').length,
        directConfigs: mine.filter((e) => e.serverKind !== 'https').length,
        servers
      };
      if (ibs.length && row.httpsConfigs + row.directConfigs === 0) warnings.push(`Transport ${t} has inbounds but produces no config right now (check the server scope / address policy).`);
      if (pol === 'edge' && ibs.length && !canEdge) warnings.push(`Transport ${t} is routed to the HTTPS name but the edge does not carry it.`);
      const fb = ibs.length ? this.transportFallbackWarning(t) : null;
      if (fb) warnings.push(fb);
      return row;
    });
    const httpsErr = this.httpsNameError();
    if (httpsErr) warnings.unshift(httpsErr);
    if (entries.some((e) => isCleartextPublicEntry(e))) warnings.push(CLEARTEXT_WARNING);
    return {
      httpsName: h?.name ?? null,
      directAddress: autoEp ? `${autoEp.address}:${autoEp.port}` : null,
      xhttpOnEdge: this.settings.network.xhttpOnEdge,
      routes,
      explicitRoutes: { ...(this.settings.network.transportRoutes ?? {}) },
      transports,
      warnings
    };
  }

  /**
   * Preview for the Create-user form: exactly the configs the selection would generate, the count, the
   * incompatible combinations (with a reason) and duplicate links (must stay empty).
   */
  previewSelection(sel: ConfigSelection, opts: { username?: string; userId?: number } = {}): {
    count: number;
    items: Array<{ protocol: string; variant: string | null; scheme: Scheme; security: Security; transport: Transport; remark: string; endpoint: string; link: string }>;
    byProtocol: Record<string, number>;
    byScheme: Record<string, number>;
    bySecurity: Record<string, number>;
    byTransport: Record<string, number>;
    combos: Array<{ protocol: string; scheme: Scheme; security: Security; transport: Transport; configs: number }>;
    incompatible: Array<{ protocol: string; scheme: Scheme; security: Security; transport: Transport; reason: string }>;
    duplicates: number;
    warnings: string[];
    /** What the backend actually produced after dropping schemes this host cannot serve. */
    effectiveSchemes: Scheme[];
    droppedSchemes: Scheme[];
  } {
    const username = opts.username?.trim() || 'preview';
    const u = this.previewUser(username, sel.protocols.length ? sel.protocols : [...SELECTABLE_PROTOCOLS]);
    const all = this.buildEntries(u, opts.userId, { schemes: sel.schemes });
    const narrow = this.narrowSchemes(sel, all);
    const eff = narrow.sel;
    const entries = all.filter((e) => matchesSelection(e, eff));
    const count = (arr: ConfigEntry[], f: (e: ConfigEntry) => string) => {
      const m: Record<string, number> = {};
      for (const e of arr) m[f(e)] = (m[f(e)] ?? 0) + 1;
      return m;
    };
    const combos = new Map<string, { protocol: string; scheme: Scheme; security: Security; transport: Transport; configs: number }>();
    for (const e of entries) {
      const pr = entryProfile(e);
      const k = `${pr.protocol}|${pr.scheme}|${pr.security}|${pr.transport}`;
      const c = combos.get(k) ?? { ...pr, configs: 0 };
      c.configs++;
      combos.set(k, c);
    }
    // request every selected combination that produced nothing — it is a real incompatibility, not an empty selection
    const incompatible: Array<{ protocol: string; scheme: Scheme; security: Security; transport: Transport; reason: string }> = [];
    if (sel.protocols.length && sel.schemes.length && sel.securities.length && sel.transports.length) {
      for (const protocol of sel.protocols)
        for (const scheme of sel.schemes)
          for (const security of sel.securities)
            for (const transport of sel.transports) {
              if (combos.has(`${protocol}|${scheme}|${security}|${transport}`)) continue;
              const reason = incompatibilityReason(protocol, scheme, security, transport);
              if (reason) incompatible.push({ protocol, scheme, security, transport, reason });
            }
    }
    const links = new Set<string>();
    let duplicates = 0;
    for (const e of entries) {
      if (links.has(e.link)) duplicates++;
      links.add(e.link);
    }
    const warnings: string[] = [];
    const httpsErr = this.httpsNameError();
    if (httpsErr && sel.schemes.includes('https')) warnings.push(httpsErr);
    else if (!this.httpsName() && sel.schemes.includes('https')) warnings.push('HTTPS was selected but no HTTPS name is configured (Settings → Network); those combinations are skipped.');
    if (!this.protocolEnabled('xray') && sel.protocols.some((p) => p !== 'mtproto')) warnings.push('Xray is disabled; Xray configs are not issued.');
    else if (!this.xray.issuable() && sel.protocols.some((p) => p !== 'mtproto')) warnings.push(`Xray core is ${this.xray.state}: this preview shows what would be generated, but Xray configs are NOT being issued to subscriptions right now.`);
    if (entries.some((e) => isCleartextPublicEntry(e))) warnings.push(CLEARTEXT_WARNING);
    // a single-side scheme selection wins over the global transport route for this user — say so when it
    // actually changed what was generated, instead of the selection silently losing ws/hu/xhttp
    if (sel.schemes.length === 1) {
      const side = sel.schemes[0];
      const overridden = sel.transports.filter((t) => (side === 'http' && this.transportPolicy(t) === 'edge') || (side === 'https' && this.transportPolicy(t) === 'direct'));
      if (overridden.length) warnings.push(`Scheme selection (${side} only) overrides the global transport route for ${overridden.join(', ')} for this user, so those configs are generated on the ${side === 'http' ? 'direct' : 'HTTPS'} address.`);
    }
    for (const t of sel.transports) {
      if (all.some((e) => entryProfile(e).transport === t) && !entries.some((e) => entryProfile(e).transport === t))
        warnings.push(`Transport ${t} was selected but produces no config for this selection (check scheme/security and the addressing report).`);
    }
    return {
      count: entries.length,
      items: entries.slice(0, 200).map((e) => {
        const pr = entryProfile(e);
        return { protocol: e.protocol, variant: e.variant ?? null, scheme: pr.scheme, security: pr.security, transport: pr.transport, remark: e.remark, endpoint: `${e.endpoint.tls ? 'https' : 'http'}://${e.endpoint.address}:${e.endpoint.port}`, link: e.link };
      }),
      byProtocol: count(entries, (e) => e.protocol),
      byScheme: count(entries, (e) => entryProfile(e).scheme),
      bySecurity: count(entries, (e) => entryProfile(e).security),
      byTransport: count(entries, (e) => entryProfile(e).transport),
      combos: [...combos.values()].sort((a, b) => a.protocol.localeCompare(b.protocol) || a.transport.localeCompare(b.transport)),
      incompatible,
      duplicates,
      warnings,
      effectiveSchemes: eff.schemes,
      droppedSchemes: narrow.dropped
    };
  }

  /** Number of configs these selections would generate for a new user (quota check without building links twice). */
  selectionCount(sel: ConfigSelection, opts: { username?: string; userId?: number } = {}): number {
    return this.previewSelection(sel, opts).count;
  }

  async checkServer(s: ServerRow): Promise<{ status: string; error: string | null; ms: number | null }> {
    let ep: Endpoint | null;
    try {
      ep = this.endpointFor(s);
    } catch (e) {
      // called (or still queued) after shutdown closed the DB: report, never throw
      if (isClosedDbError(e)) return { status: 'unknown', error: 'panel is shutting down', ms: null };
      throw e;
    }
    let status = 'unknown';
    let error: string | null = null;
    let ms: number | null = null;
    if (!ep) {
      status = 'no_address';
      error = 'no public address configured or detected (set FORCE_HOST or Settings → Network → link host)';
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
    // The probe above can take seconds (8 s timeout); if the panel shut down meanwhile, the DB may already
    // be closed. A background health check must never crash the process (or fail CI) over that race — the
    // result is simply not persisted. Other DB errors still surface to the caller.
    if (!this.stopped) {
      try {
        this.db.prepare('UPDATE servers SET status = ?, last_error = ?, latency_ms = ?, last_check_at = ? WHERE id = ?').run(status, error, ms, Date.now(), s.id);
      } catch (e) {
        if (!isClosedDbError(e)) throw e;
      }
    }
    return { status, error, ms };
  }

  async checkServers() {
    let servers: ServerRow[];
    try {
      servers = this.listServers();
    } catch (e) {
      if (isClosedDbError(e)) return; // shutting down: nothing left to check or persist
      throw e;
    }
    for (const s of servers) {
      if (!s.enabled || this.stopped) continue;
      // one server's failed check must not stop the rest (or reject the background tick)
      await this.checkServer(s).catch((e) => this.logs.event('warn', 'core', `server check failed for ${s.name}: ${(e as Error).message}`));
    }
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
    const scope = ep.address === '127.0.0.1' || ep.address === '::1' || ep.address === 'localhost' ? 'loopback' as const : 'external' as const;
    if (!ib) return { ok: false, at, error: 'inbound not found', scope };
    if (!ib.enabled) return { ok: false, at, error: 'inbound disabled', scope };
    if (this.xray.state !== 'running' || !this.xray.binary) return { ok: false, at, error: `xray is ${this.xray.state}`, scope };
    // every client variant (gRPC gun/multi, each XHTTP mode) is tested; the inbound passes only if all pass
    const variants = clientVariants(ib, endpointCapability(ep) === 'edge');
    const rs = await Promise.all(variants.map((v) => this.testVariant(ib, v, ep)));
    variants.forEach((v, i) => this.variantResults.set(`${tag}|${v.mode || v.label}`, rs[i]));
    const bad = rs.find((r) => !r.ok);
    return { ok: !bad, at, ms: Math.max(...rs.map((r) => r.ms ?? 0)), error: bad ? bad.error : null, scope, detail: `${scope === 'loopback' ? 'loopback-only test (panel → gateway → core on this host; does not prove the public address or a phone client): ' : ''}${rs.map((r) => r.detail || r.error).join(' · ')}` };
  }

  /** Per-client-variant results of the last real test (key `${inboundTag}|${variant}`). */
  private variantResults = new Map<string, TestResult & { detail?: string }>();

  /** One real test, retried once: the first test right after a restart can race the freshly spawned clients. */
  private async testVariant(ib: InboundRow, v: Variant, ep: Endpoint): Promise<TestResult & { detail?: string }> {
    const first = await this.testVariantOnce(ib, v, ep);
    if (first.ok) return first;
    await new Promise((r) => setTimeout(r, 750));
    const second = await this.testVariantOnce(ib, v, ep);
    return second.ok ? second : { ...second, error: `${second.error} (after 2 attempts)` };
  }

  private async testVariantOnce(ib: InboundRow, v: Variant, ep: Endpoint): Promise<TestResult & { detail?: string }> {
    const at = Date.now();
    const tag = ib.tag;
    const target = new URL(process.env.CONNTEST_URL || 'http://www.gstatic.com/generate_204');
    const link = shareLink(this.xray.paramsForProbe(ib, ep, v));
    const params = parseShareLink(link);
    const socksPort = await freePort();
    const httpPort = await freePort();
    const dir = path.join(this.o.dataDir, 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `client-${tag}-${v.mode || 'd'}-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(xrayClientConfig([params], { socksPort, httpPort })), { mode: 0o600 });
    const proc = spawn(this.xray.binary!.path, ['run', '-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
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
      return { ok, at, ms, error: ok ? null : `${v.label}: HTTP ${r.status}`, detail: `${ib.protocol}/${v.label} → HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, at, error: `${v.label}: ${(e as Error).message}` };
    } finally {
      proc.kill('SIGKILL');
      fs.rmSync(file, { force: true });
    }
  }

  /**
   * PART 6 — per-config health: every config a client would receive (inbound × client variant on the direct
   * address), its link validated by parsing it back, and the result of the last REAL connection test.
   * Statuses: working · timeout · unavailable · invalid_configuration · authentication_failed · server_error · not_tested.
   */
  configHealth(): ConfigHealthRow[] {
    const ep = this.loopbackEndpoint();
    const out: ConfigHealthRow[] = [];
    const classify = (r: TestResult | undefined): { status: string; ok: boolean | null } => {
      if (!r) return { status: 'not_tested', ok: null };
      if (r.ok) return { status: 'working', ok: true };
      const e = (r.error || '').toLowerCase();
      if (/timeout|timed out|did not start/.test(e)) return { status: 'timeout', ok: false };
      if (/auth|rejected|invalid user|not found/.test(e)) return { status: 'authentication_failed', ok: false };
      if (/invalid|parse|unsupported/.test(e)) return { status: 'invalid_configuration', ok: false };
      if (/closed|refused|unreachable|unavailable|econn/.test(e)) return { status: 'unavailable', ok: false };
      return { status: 'server_error', ok: false };
    };
    for (const ib of this.listInbounds()) {
      for (const v of clientVariants(ib)) {
        const p = this.xray.paramsForProbe(ib, ep, v);
        const link = shareLink(p);
        const remark = this.remark('probe', ib.protocol, v.label, ep.name);
        const r = this.variantResults.get(`${ib.tag}|${v.mode || v.label}`);
        let status: string;
        let ok: boolean | null;
        let error: string | null = r?.error ?? null;
        if (!this.protocolEnabled('xray') || this.xray.state !== 'running') {
          status = 'unavailable';
          ok = false;
          error = `xray is ${this.xray.state}`;
        } else if (!ib.enabled) {
          status = 'unavailable';
          ok = false;
          error = 'inbound disabled';
        } else if (r && !testResultFresh(r)) {
          status = 'not_tested';
          ok = null;
          error = `last loopback test result expired (${new Date(r.at).toISOString()}); run the test again`;
        } else {
          // the generated link must describe exactly this inbound (catches a serializer/inbound drift)
          try {
            const back = parseShareLink(link);
            const bad = back.protocol !== ib.protocol || back.transport !== ib.transport || (ib.transport === 'grpc' ? back.mode !== (v.mode || 'gun') : false) || (back.security === 'reality') !== (ib.settings.security === 'reality');
            if (bad) {
              status = 'invalid_configuration';
              ok = false;
              error = `link/inbound mismatch: ${back.protocol}/${back.transport}/${back.mode ?? ''} vs ${ib.protocol}/${ib.transport}/${v.mode ?? ''}`;
            } else {
              ({ status, ok } = classify(r));
            }
          } catch (e) {
            status = 'invalid_configuration';
            ok = false;
            error = (e as Error).message;
          }
        }
        out.push({ tag: ib.tag, protocol: ib.protocol, transport: ib.transport, variant: v.label, security: ib.settings.security === 'reality' ? 'reality' : 'none', scheme: 'http', remark, status, ok, error, ms: r?.ms ?? null, testedAt: r?.at ?? null });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- benchmark + Smart Connection

  bench: { running: boolean; startedAt: number | null; done: number; total: number; current: string | null; lastRunAt: number | null; error: string | null } = {
    running: false, startedAt: null, done: 0, total: 0, current: null, lastRunAt: null, error: null
  };

  /** Starts a real benchmark of every enabled Xray config (each client variant) through one endpoint: a local Xray client
   *  with the probe account dials the endpoint as a client app would and sends real traffic to the test target.
   *  serverId 0 = loopback (the gateway port on this host: measures panel + Xray + the host's route to the target, no
   *  network path to the server). One run at a time, at most one start per 20 s, bytes bounded per config. */
  startBenchmark(o: { serverId: number; samples?: number; downMB?: number; upMB?: number; tags?: string[] }, actor: string): { started: boolean; error?: string } {
    if (this.bench.running) return { started: false, error: 'a benchmark is already running' };
    if (this.bench.lastRunAt && Date.now() - this.bench.lastRunAt < 20_000 && process.env.NODE_ENV !== 'test') return { started: false, error: 'wait 20 s between benchmark runs' };
    if (this.xray.state !== 'running' || !this.xray.binary) return { started: false, error: `xray is ${this.xray.state}` };
    let ep: Endpoint | null;
    let serverName = 'loopback';
    let allowed: (p: string) => boolean = () => true;
    if (!o.serverId) ep = this.loopbackEndpoint();
    else {
      const sv = this.getServer(o.serverId);
      if (!sv || !sv.enabled) return { started: false, error: 'server not found or disabled' };
      ep = this.endpointFor(sv);
      serverName = sv.name;
      allowed = (p) => !sv.protocols.length || sv.protocols.includes(p);
    }
    if (!ep) return { started: false, error: 'server has no address' };
    const edge = endpointCapability(ep) === 'edge';
    const jobs: Array<{ ib: InboundRow; v: Variant }> = [];
    for (const ib of this.listInbounds()) {
      if (!ib.enabled || !allowed(ib.protocol) || (o.tags?.length && !o.tags.includes(ib.tag))) continue;
      if (edge && !edgeCapable(ib, this.settings.network.xhttpOnEdge)) continue;
      for (const v of clientVariants(ib, edge)) jobs.push({ ib, v });
    }
    if (!jobs.length) return { started: false, error: 'no enabled configs for this server' };
    const target = (this.settings.network.benchTarget || process.env.ARSHIA_BENCH_TARGET || DEFAULT_BENCH_TARGET).replace(/\/+$/, '');
    const opts = {
      target,
      samples: Math.min(o.samples ?? 10, BENCH_LIMITS.samples),
      cold: 3,
      downBytes: Math.min((o.downMB ?? 10) << 20, BENCH_LIMITS.downBytes),
      upBytes: Math.min((o.upMB ?? 5) << 20, BENCH_LIMITS.upBytes)
    };
    Object.assign(this.bench, { running: true, startedAt: Date.now(), done: 0, total: jobs.length, current: null, error: null });
    this.activity.log('admin', actor, 'benchmark.run', serverName, `${jobs.length} configs → ${target}`, null);
    void (async () => {
      try {
        for (const { ib, v } of jobs) {
          this.bench.current = `${ib.protocol}/${v.label}`;
          const r = await this.benchVariant(ib, v, ep!, opts);
          const score = qualityScore(r);
          this.db
            .prepare('INSERT INTO benchmarks(ts, server_id, server_name, inbound_tag, protocol, variant, target, ok, ping_ms, jitter_ms, ttfb_ms, handshake_ms, down_mbps, up_mbps, loss_pct, probes, bytes, score, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(Date.now(), o.serverId || 0, serverName, ib.tag, ib.protocol, v.label, target, r.ok ? 1 : 0, r.pingMs, r.jitterMs, r.ttfbMs, r.handshakeMs, r.downMbps, r.upMbps, r.lossPct, r.probes, r.bytes, score, r.error);
          this.bench.done++;
        }
        this.db.prepare('DELETE FROM benchmarks WHERE ts < ?').run(Date.now() - 30 * 86_400_000);
      } catch (e) {
        this.bench.error = (e as Error).message;
      } finally {
        Object.assign(this.bench, { running: false, current: null, lastRunAt: Date.now() });
        this.smartCache = null;
      }
    })();
    return { started: true };
  }

  private async benchVariant(ib: InboundRow, v: Variant, ep: Endpoint, opts: Parameters<typeof benchThroughSocks>[1]) {
    const params = parseShareLink(shareLink(this.xray.paramsForProbe(ib, ep, v)));
    const socksPort = await freePort();
    const httpPort = await freePort();
    const dir = path.join(this.o.dataDir, 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `bench-${ib.tag}-${v.mode || 'd'}-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(xrayClientConfig([params], { socksPort, httpPort })), { mode: 0o600 });
    const proc = spawn(this.xray.binary!.path, ['run', '-c', file], { stdio: ['ignore', 'ignore', 'ignore'] });
    const fail = (error: string) => ({ ok: false, pingMs: null, jitterMs: null, ttfbMs: null, handshakeMs: null, downMbps: null, upMbps: null, lossPct: 100, probes: 0, bytes: 0, error });
    try {
      const t0 = Date.now();
      while (!(await tcpProbe('127.0.0.1', socksPort, 300)).ok) {
        if (Date.now() - t0 > 8000 || proc.exitCode !== null) return fail('client did not start');
        await new Promise((r) => setTimeout(r, 150));
      }
      return await benchThroughSocks(socksPort, opts);
    } catch (e) {
      return fail((e as Error).message);
    } finally {
      proc.kill('SIGKILL');
      fs.rmSync(file, { force: true });
    }
  }

  /** Latest result per (server, inbound, variant) within maxAgeMs, best score first. */
  benchmarkLatest(maxAgeMs = 7 * 86_400_000): any[] {
    return (this.db
      .prepare('SELECT b.* FROM benchmarks b JOIN (SELECT server_id, inbound_tag, variant, MAX(ts) AS ts FROM benchmarks WHERE ts > ? GROUP BY server_id, inbound_tag, variant) l ON b.server_id = l.server_id AND b.inbound_tag = l.inbound_tag AND b.variant = l.variant AND b.ts = l.ts')
      .all(Date.now() - maxAgeMs) as any[]).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }

  private smartCache: { at: number; map: Map<string, number> } | null = null;
  /** Scores (last 24 h) keyed "serverId:tag:variant"; loopback results stand in for a server without its own. */
  private smartScores(): Map<string, number> {
    if (this.smartCache && Date.now() - this.smartCache.at < 60_000) return this.smartCache.map;
    const map = new Map<string, number>();
    for (const r of this.benchmarkLatest(86_400_000)) if (r.score !== null) map.set(`${r.server_id}:${r.inbound_tag}:${r.variant}`, r.score);
    this.smartCache = { at: Date.now(), map };
    return map;
  }

  /** Smart Connection recommendation: best measured config and a fallback on a different transport family. */
  smartRecommendation() {
    const ranked = this.benchmarkLatest(86_400_000).filter((r) => r.ok && r.score !== null);
    const best = ranked[0] ?? null;
    const fam = (r: any) => String(r.variant).replace(/-0RTT|-multi|-(packet|stream|one)$/, '');
    const fallback = best ? ranked.find((r) => fam(r) !== fam(best)) ?? ranked[1] ?? null : null;
    return { best, fallback, ranked };
  }

  /** Stable re-order by measured score (configs without a score keep their order after the measured ones). */
  private smartSort(list: ConfigEntry[]): ConfigEntry[] {
    const sc = this.smartScores();
    if (!sc.size) return list;
    const score = (e: ConfigEntry) => sc.get(`${e.endpoint.serverId ?? 0}:${e.inboundTag}:${e.variant}`) ?? sc.get(`0:${e.inboundTag}:${e.variant}`);
    return list
      .map((e, i) => ({ e, i, s: score(e) }))
      .sort((a, b) => (a.s === undefined ? (b.s === undefined ? a.i - b.i : 1) : b.s === undefined ? -1 : b.s - a.s || a.i - b.i))
      .map((x) => x.e);
  }

  async testMtproto(ep: { address: string; port: number } = { address: '127.0.0.1', port: this.publicPort }): Promise<TestResult> {
    const at = Date.now();
    const scope = ep.address === '127.0.0.1' || ep.address === '::1' || ep.address === 'localhost' ? 'loopback' as const : 'external' as const;
    const h = this.mtproto.health();
    if (!h.running) return { ok: false, at, error: `MTProto proxy is not running: ${h.detail}`, scope };
    const r = await mtprotoProbe(ep.address, ep.port, this.probe().mtSecret);
    return { ok: r.ok, at, ms: r.ms, error: r.error ?? null, scope, detail: r.ok ? `${scope === 'loopback' ? 'loopback-only test (does not prove a phone can reach the public address): ' : ''}Telegram DC answered req_pq_multi with resPQ through the proxy` : undefined };
  }

  async runAllTests(actor: string) {
    const results: Record<string, TestResult> = {};
    // Failures are stored too: with the core down, every enabled inbound records a fresh failure instead
    // of leaving an old "ok" in place to be read as current health. Disabled protocols are not tested.
    if (this.protocolEnabled('xray')) {
      for (const ib of this.listInbounds().filter((i) => i.enabled)) {
        const r = await this.testXrayInbound(ib.tag);
        this.saveTest('xray', ib.tag, r);
        results[ib.tag] = r;
      }
    }
    if (this.protocolEnabled('mtproto') && this.settings.mtproto.enabled) {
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

  /** One honest line per core for the startup READY block / diagnostics: panel-ready ≠ protocols-ready. */
  coreStateLines(): string[] {
    const x = this.protocolEnabled('xray')
      ? `Xray: ${this.xray.state}${this.xray.binary ? ` (v${this.xray.binary.version}, ${this.xray.binary.source})` : ' (binary not installed yet)'}${this.xray.lastError ? ` — ${this.xray.lastError}` : ''}${this.xray.issuable() ? '' : ' — Xray configs are NOT being issued'}`
      : 'Xray: disabled';
    const m = this.mtproto.health();
    const mt = this.protocolEnabled('mtproto') && this.settings.mtproto.enabled ? `MTProto: ${m.running ? 'running' : 'not running'} — ${m.detail}` : 'MTProto: disabled';
    const su = this.protocolEnabled('sudoku')
      ? `Sudoku: ${this.sudoku.state} (own port ${this.sudoku.port()} must be reachable from outside; single-port hosts cannot serve it)${this.sudoku.lastError ? ` — ${this.sudoku.lastError}` : ''}`
      : 'Sudoku: disabled';
    return [x, mt, su];
  }

  // ---------------------------------------------------------------- status summary

  protocolStatus(): Array<{ name: string; label: StatusLabel; text: { en: string; fa: string }; enabled: boolean; detail: string }> {
    const rows: Array<{ name: string; label: StatusLabel; text: { en: string; fa: string }; enabled: boolean; detail: string }> = [];
    for (const p of ['vless', 'vmess', 'trojan', 'shadowsocks']) {
      const label = this.protocolEnabled('xray') && this.protocolEnabled(p) ? this.xray.status(p) : 'service_offline';
      rows.push({ name: p, label, text: STATUS_TEXT[label], enabled: this.protocolEnabled(p), detail: `${p === 'shadowsocks' ? 'WebSocket (v2ray-plugin framing), verified with an Xray client.' : p === 'vless' ? 'WS · HU · gRPC · XHTTP · REALITY (Vision, XHTTP)' : 'WS · HU · gRPC'} Status is from loopback-only tests (panel → gateway → core); it does not prove the public address or a phone client.` });
    }
    const ml = this.mtproto.status();
    rows.push({ name: 'mtproto', label: ml, text: STATUS_TEXT[ml], enabled: this.protocolEnabled('mtproto'), detail: `obfuscated2 "dd" secrets on the panel port (no Fake-TLS / ad tag). ${this.mtproto.health().detail}. Status is from a loopback-only test plus periodic DC probes.` });
    // Sudoku has no panel-side real-client test, so a verified-running core is "not tested" (client
    // unproven), never "fully operational" from the spawn/controller alone.
    const sl: StatusLabel = !this.protocolEnabled('sudoku') || this.sudoku.state !== 'running' ? 'service_offline' : 'not_tested';
    rows.push({ name: 'sudoku', label: sl, text: STATUS_TEXT[sl], enabled: this.protocolEnabled('sudoku'), detail: `independent Go core on its own port ${this.sudoku.port()} (controller ${this.sudoku.controllerPort()}), state ${this.sudoku.state}${this.sudoku.lastError ? `: ${this.sudoku.lastError}` : ''}. Needs that port reachable from outside — on a single-port host it is not. No real client connection has been proven by the panel.` });
    return rows;
  }

  private specsStatic: { os: string; kernel: string; arch: string; cpuModel: string; cores: number; cpuMHz: number | null; virt: string | null } | null = null;
  /** Real host specifications (static parts read once, counters read on every call). */
  serverSpecs() {
    if (!this.specsStatic) {
      const cpus = os.cpus();
      let osName = `${os.type()} ${os.release()}`;
      try {
        const rel = fs.readFileSync('/etc/os-release', 'utf8');
        osName = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(rel)?.[1] ?? osName;
      } catch {
        /* not linux */
      }
      let model = cpus[0]?.model?.trim() || '';
      if (!model || model === 'unknown' || /^0x[0-9a-f]+$/i.test(model)) {
        try {
          const ci = fs.readFileSync('/proc/cpuinfo', 'utf8');
          model = /^(?:model name|Hardware)\s*:\s*(.+)$/m.exec(ci)?.[1]?.trim() || '';
          const part = /^CPU part\s*:\s*(0x[0-9a-f]+)/im.exec(ci)?.[1]?.toLowerCase();
          if (!model && part) model = ARM_PARTS[part] ? `ARM ${ARM_PARTS[part]}` : `ARM (part ${part})`;
        } catch {
          /* ignore */
        }
      }
      let virt: string | null = null;
      try {
        if (fs.existsSync('/.dockerenv')) virt = 'docker';
        else if (/docker|containerd|kubepods|lxc/.test(fs.readFileSync('/proc/1/cgroup', 'utf8'))) virt = 'container';
      } catch {
        /* ignore */
      }
      this.specsStatic = { os: osName, kernel: os.release(), arch: process.arch, cpuModel: model || 'unknown', cores: cpus.length || os.availableParallelism?.() || 0, cpuMHz: cpus[0]?.speed || null, virt };
    }
    const disk = this.sys.disk(this.o.dataDir);
    let net: { rx: number; tx: number; ifaces: string[] } | null = null;
    try {
      let rx = 0;
      let tx = 0;
      const ifaces: string[] = [];
      for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
        const m = /^\s*([^:]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(line);
        if (!m || m[1] === 'lo') continue;
        ifaces.push(m[1]);
        rx += Number(m[2]);
        tx += Number(m[3]);
      }
      net = { rx, tx, ifaces };
    } catch {
      /* not linux */
    }
    const mem = this.sys.memory();
    const cpu = this.sys.cpu();
    return {
      ...this.specsStatic,
      // effective cores (cgroup quota / cpuset), host count beside it
      cores: cpu.effective,
      hostCores: cpu.hostCores,
      cpuScope: cpu.scope,
      cpuQuota: cpu.quota,
      memTotal: mem.total,
      memUsed: mem.used,
      memFree: mem.free,
      memScope: mem.scope,
      memLimit: mem.limit,
      hostMemTotal: mem.hostTotal,
      disk,
      net,
      hostUptimeSec: Math.round(os.uptime()),
      panelUptimeSec: Math.round(process.uptime()),
      load: os.loadavg(),
      node: process.version,
      xray: this.xray.binary?.version ?? null
    };
  }

  /** Number of generated configs for these users, computed without building links (was N × configsFor). */
  configCount(users: Array<{ id: number; effectiveStatus: string; allowedProtocols: string[]; allowedSchemes: string[]; allowedSecurities: string[]; allowedTransports: string[] }>): number {
    if (!users.length) return 0;
    // count the real entries once (buildConfigs already applies the profile/version/enable gates),
    // keyed by the four selection dimensions, then sum per user selection
    const perCombo = new Map<string, number>();
    for (const e of this.previewEntries()) {
      const pr = entryProfile(e);
      const k = `${pr.protocol}|${pr.scheme}|${pr.security}|${pr.transport}`;
      perCombo.set(k, (perCombo.get(k) ?? 0) + 1);
    }
    // custom configs count only when their inbound's protocol is allowed for that user (same rule as buildEntries)
    const custom = new Map<number, Array<{ p: string; n: number }>>();
    for (const r of this.db.prepare('SELECT c.user_id u, i.protocol p, COUNT(*) n FROM configurations c JOIN inbounds i ON i.id = c.inbound_id WHERE c.enabled = 1 AND i.enabled = 1 GROUP BY c.user_id, i.protocol').all() as Array<{ u: number; p: string; n: number }>) {
      const arr = custom.get(r.u) ?? [];
      arr.push({ p: r.p, n: r.n });
      custom.set(r.u, arr);
    }
    let n = 0;
    for (const u of users) {
      if (u.effectiveStatus !== 'active' && u.effectiveStatus !== 'on_hold') continue;
      const sel = selectionOf(u as any);
      const allow = (k: string) => {
        const [p, s, sec, tr] = k.split('|');
        return sel.protocols.includes(p) && sel.schemes.includes(s as Scheme) && sel.securities.includes(sec as Security) && sel.transports.includes(tr as Transport);
      };
      for (const [k, c] of perCombo) if (allow(k)) n += c;
      for (const c of custom.get(u.id) ?? []) if (u.allowedProtocols.includes(c.p)) n += c.n;
    }
    return n;
  }

  dashboard() {
    // no secrets in this query: the dashboard only needs status and the four selection columns
    const all = this.users.statRows();
    const counts = { total: 0, active: 0, on_hold: 0, suspended: 0, expired: 0, limited: 0 };
    for (const u of all) {
      counts.total++;
      counts[u.effectiveStatus]++;
    }
    const since = Date.now() - 30 * 86_400_000;
    const traffic = this.db.prepare('SELECT COALESCE(SUM(up),0) up, COALESCE(SUM(down),0) down FROM traffic_logs WHERE bucket >= ?').get(since) as { up: number; down: number };
    // deleted users keep their lifetime traffic in the immutable archive, so the total never drops on delete
    const total = this.db.prepare('SELECT (SELECT COALESCE(SUM(lifetime_used),0) FROM users) + (SELECT COALESCE(SUM(lifetime_used),0) FROM usage_archive) t').get() as { t: number };
    const byProto = this.db.prepare('SELECT protocol, SUM(up+down) bytes FROM traffic_logs WHERE bucket >= ? GROUP BY protocol ORDER BY bytes DESC').all(since);
    const dist = new Map<string, number>();
    for (const u of all) for (const p of u.allowedProtocols) dist.set(p, (dist.get(p) ?? 0) + 1);
    const configs = this.configCount(all);
    return {
      users: counts,
      online: { count: this.online.size, measuredAt: this.onlineAt || null },
      configs,
      traffic30d: traffic,
      lifetimeTraffic: total.t,
      protocolDistribution: [...dist].map(([protocol, users]) => ({ protocol, users })),
      trafficByProtocol30d: byProto,
      liveRate: this.gateway?.rate() ?? { up: 0, down: 0 },
      activeTunnels: (this.gateway?.activeTunnels() ?? 0) + this.mtproto.activeCount(),
      connections: this.conns.stats()
    };
  }
}

export type { UserRow };