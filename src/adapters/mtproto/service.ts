import net from 'node:net';
import crypto from 'node:crypto';
import type { AdapterUser, Capability, ConfigEntry, Endpoint, Health, ProtocolAdapter, StatusLabel } from '../types.js';
import { openClientHandshake, makeClientHandshake, TAG_ABRIDGED, TAG_INTERMEDIATE, type Ctr, type ParsedHandshake } from './obfs.js';
import { MiddleProxyConfig, meConnect, proxyReq, ClientFramer, AD_TAG_RE, RPC_PROXY_ANS, RPC_SIMPLE_ACK, RPC_CLOSE_EXT, RPC_CLOSE_CONN, RPC_PING, RPC_PONG, isPrivate4, type MeSession } from './middle.js';
import { tcpProbe } from '../../utils/net.js';

interface Conn {
  id: string;
  startedAt: number;
  /** Last time bytes moved in either direction; the idle reaper and the stale-slot eviction read this. */
  lastActivity: number;
  userId: number;
  ip: string;
  client: net.Socket;
  upstream: net.Socket | null;
  route: 'direct' | 'middle' | 'pending';
  closed: boolean;
  closeReason?: string;
}

const KEEPALIVE_IDLE_MS = 60_000;

/** A stored connection-test result older than this is stale evidence (tests re-run every 6 h). */
export const MTPROTO_TEST_MAX_AGE_MS = 24 * 3600_000;
/** How often the Telegram DC reachability probe re-runs while the proxy is up. */
export const DC_PROBE_INTERVAL_MS = 5 * 60_000;
/** A DC probe older than this no longer proves anything (two missed probe cycles). */
export const DC_PROBE_MAX_AGE_MS = 2 * DC_PROBE_INTERVAL_MS + 60_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const KEEPALIVE_COUNT = 3;

function applyTcpKeepAlive(sock: net.Socket | null | undefined) {
  if (!sock) return;
  try {
    (sock as any).setKeepAlive(true, KEEPALIVE_IDLE_MS, KEEPALIVE_INTERVAL_MS, KEEPALIVE_COUNT);
  } catch {
    try { (sock as any).setKeepAlive(true, KEEPALIVE_IDLE_MS); } catch { /* best-effort */ }
  }
}

export interface MtprotoDeps {
  enabled(): boolean;
  dcs(): Record<string, string>;
  connectTimeoutMs(): number;
  probeSecret(): string;
  /** Maximum simultaneous connections for this user (0 = unlimited). Counted per live session, never per IP. */
  deviceLimit(userId: number): number;
  /**
   * Close a session after this long with no bytes in either direction. MTProto clients ping every
   * 30–60 s, so a silent session is a dead phone, not an idle one; leaving it open burns a device
   * slot and a socket until TCP keepalive gives up (minutes).
   */
  idleTimeoutMs?(): number;
  /** A session silent for this long may be evicted to make room for a live reconnect of the same user. */
  staleGraceMs?(): number;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  testResult(): { ok: boolean; at: number; error?: string | null } | null;
  /** Opens the TCP leg to a Telegram DC (test seam: the sandbox may block real DCs). */
  connectDc?(host: string, port: number, timeoutMs: number): net.Socket;
  /** Server name shown in the remark (with its country flag when known). */
  serverLabel?(ep: { serverId: number | null; name: string }): string;
  /** Ad tag from @MTProxybot (32 hex). Empty = off: direct-to-DC, no middle proxy. */
  adTag?(): string;
  /** Directory for the cached proxy secret / proxy-multi.conf. */
  meDir?: string;
  /** Override Telegram's getProxySecret / getProxyConfig URLs (tests). */
  meUrls?: { secret: string; config: string };
  /** Public IPv4 Telegram sees for our egress traffic (used in the ME key derivation and RPC_PROXY_REQ). */
  publicIp?(): string | null;
  /** Telegram DC port (default 443; tests only). */
  dcPort?(): number;
  /**
   * Is the single-port gateway actually listening and handing raw TCP to this adapter? Without it no
   * client can ever reach the proxy, whatever the enabled flag says (socket-mode panels have no gateway).
   * Absent = assume present (direct adapter use in tests).
   */
  gatewayPresent?(): boolean;
  /** Test seam: one DC reachability probe (default: TCP connect to a configured DC). */
  probeDc?(): Promise<{ ok: boolean; ms?: number; error?: string }>;
  /** Test seam: DC probe interval (default DC_PROBE_INTERVAL_MS). */
  dcProbeIntervalMs?: number;
}

/**
 * Userland Telegram MTProto proxy (obfuscated2 transport, "dd" secure secrets), written in Node.
 * It shares the panel's TCP port: the gateway hands every non-HTTP connection to `handle()`.
 * Without an ad tag, connections go straight to Telegram's DCs. With an ad tag (sponsored channel) they go through
 * Telegram's middle proxies (see middle.ts) and fall back to the direct DC when the middle proxy is unreachable.
 */
export class MtprotoAdapter implements ProtocolAdapter {
  readonly id = 'mtproto';
  readonly label = 'Telegram MTProto';
  readonly protocols = ['mtproto'];
  private secrets: Array<{ userId: number; key: Buffer }> = [];
  private conns = new Set<Conn>();
  private counters = new Map<number, { up: number; down: number }>();
  private seen = new Map<string, number>();
  dcReachable: boolean | null = null;
  dcCheckedAt = 0;
  lastError: string | null = null;
  totalConnections = 0;
  rejected = 0;
  /** New connections refused because the user's simultaneous-connection limit was full. */
  rejectedByLimit = 0;
  /** Sessions closed because nothing moved on them for the idle window (a vanished client). */
  idleClosed = 0;
  /** Dead sessions evicted so a live reconnect could take the slot back. */
  staleEvicted = 0;
  /** Highest number of simultaneous sessions seen; the panel shows it as the load ceiling. */
  peakConns = 0;
  /** When the adapter last started (uptime in the panel). */
  startedAt = 0;
  readonly me: MiddleProxyConfig | null;
  meActive = 0;
  meTotal = 0;
  meFallbacks = 0;
  meLastOkAt: number | null = null;
  meLastError: string | null = null;
  private meLogAt = 0;
  private dcProbeTimer: NodeJS.Timeout | null = null;
  private dcProbeInFlight = false;

  constructor(private readonly d: MtprotoDeps) {
    this.me = d.meDir ? new MiddleProxyConfig(d.meDir, d.meUrls) : null;
  }

  /** Valid configured ad tag, or null (off). */
  adTag(): Buffer | null {
    const t = (this.d.adTag?.() ?? '').trim();
    return AD_TAG_RE.test(t) ? Buffer.from(t, 'hex') : null;
  }

  middleProxyStatus() {
    const on = !!this.adTag();
    return {
      enabled: on,
      configReady: !!this.me?.ready,
      configFetchedAt: this.me?.fetchedAt ?? null,
      configError: this.me?.lastError ?? null,
      proxies: this.me ? [...this.me.proxies.values()].reduce((a, l) => a + l.length, 0) : 0,
      active: this.meActive,
      total: this.meTotal,
      fallbacks: this.meFallbacks,
      lastOkAt: this.meLastOkAt,
      lastError: this.meLastError,
      state: !on ? 'off' : !this.me?.ready ? 'no_config' : this.meLastOkAt && (!this.meLastError || this.meLastOkAt >= this.meErrAt) ? 'connected' : this.meLastError ? 'fallback_direct' : 'idle'
    };
  }
  private meErrAt = 0;

  /**
   * Real diagnostic of the sponsored-channel path, run from the panel (no client app needed): tag format → cached
   * config → fetch → middle-proxy pick → full nonce + handshake to Telegram's ME. Each stage reports what it saw,
   * so "the channel does not appear" stops being a guess. It performs a handshake only and closes the socket.
   */
  async sponsoredDiagnose(): Promise<{ ok: boolean; stages: Array<{ name: string; ok: boolean; detail: string }>; egressIp: string | null }> {
    const stages: Array<{ name: string; ok: boolean; detail: string }> = [];
    const tag = this.adTag();
    stages.push({ name: 'tag', ok: !!tag, detail: tag ? `${tag.length} bytes (${tag.length * 2} hex)` : 'no valid ad tag: needs exactly 32 hex characters' });
    const egressIp = this.d.publicIp?.() ?? null;
    if (!tag) return { ok: false, stages, egressIp };
    const me = this.me;
    if (!me) {
      stages.push({ name: 'config', ok: false, detail: 'middle-proxy support is disabled in this build' });
      return { ok: false, stages, egressIp };
    }
    stages.push({ name: 'cache', ok: !!me.ready, detail: me.ready ? `secret ${me.secret!.length} bytes, ${[...me.proxies.values()].reduce((a, l) => a + l.length, 0)} middle proxies` : me.lastError ?? 'no cached proxy-secret / proxy-multi.conf yet' });
    if (!me.ready) {
      // first run (or a broken cache): fetch now, so the result reflects the network, not a cold start
      await me.refresh();
      stages.push({ name: 'fetch', ok: !!me.ready, detail: me.ready ? `secret ${me.secret!.length} bytes, ${[...me.proxies.values()].reduce((a, l) => a + l.length, 0)} middle proxies` : me.lastError ?? 'fetch failed' });
    }
    if (!me.ready) return { ok: false, stages, egressIp };
    const addr = me.pick(2);
    stages.push({ name: 'pick', ok: !!addr, detail: addr ? `${addr.host}:${addr.port} (DC 2)` : 'no middle proxy for DC 2 (and no default in proxy-multi.conf)' });
    if (!addr) return { ok: false, stages, egressIp };
    const t0 = Date.now();
    try {
      const s = await meConnect(addr, me.secret!, Math.max(5000, this.d.connectTimeoutMs()), egressIp);
      const ms = Date.now() - t0;
      s.sock.destroy();
      stages.push({ name: 'handshake', ok: true, detail: `${ms} ms — the middle proxy accepted the secret and the egress address` });
      this.meLastOkAt = Date.now();
      this.meLastError = null;
      return { ok: true, stages, egressIp };
    } catch (e) {
      const msg = (e as Error).message;
      this.meFail(msg);
      stages.push({ name: 'handshake', ok: false, detail: msg });
      return { ok: false, stages, egressIp };
    }
  }

  private meFail(msg: string) {
    this.meLastError = msg;
    this.meErrAt = Date.now();
    this.meFallbacks++;
    if (Date.now() - this.meLogAt > 60_000) {
      this.meLogAt = Date.now();
      this.d.log('warn', `[mtproto] middle proxy unavailable, falling back to direct DC: ${msg}`);
    }
  }

  async detectCapability(): Promise<Capability> {
    const dc = this.d.dcs()['2'] || Object.values(this.d.dcs())[0];
    const port = this.d.dcPort?.() ?? 443;
    const r = await this.probeDcOnce();
    return r.ok
      ? { supported: true, reasons: [`Telegram DC ${dc}:${port} reachable from this host (${r.ms ?? '?'} ms). Raw TCP on the panel's public IP:port is required.`] }
      : { supported: false, reasons: [`Telegram DC ${dc}:${port} is not reachable from this host (${r.error}).`] };
  }

  /** One DC reachability probe; records the result + time so health never rests on a boot-time check. */
  async probeDcOnce(): Promise<{ ok: boolean; ms?: number; error?: string }> {
    if (this.dcProbeInFlight) return { ok: this.dcReachable === true, error: this.dcReachable === false ? this.lastError ?? 'unreachable' : undefined };
    this.dcProbeInFlight = true;
    try {
      const dc = this.d.dcs()['2'] || Object.values(this.d.dcs())[0];
      const r = this.d.probeDc ? await this.d.probeDc() : dc ? await tcpProbe(dc, this.d.dcPort?.() ?? 443, 6000) : { ok: false, error: 'no Telegram DC configured' };
      const was = this.dcReachable;
      this.dcReachable = r.ok;
      this.dcCheckedAt = Date.now();
      if (!r.ok) this.lastError = `Telegram DC unreachable: ${r.error || 'probe failed'}`;
      else if (was === false) this.lastError = null;
      return r;
    } finally {
      this.dcProbeInFlight = false;
    }
  }

  gatewayPresent(): boolean {
    return this.d.gatewayPresent ? this.d.gatewayPresent() : true;
  }

  /** DC evidence is fresh enough to judge by (a probe ran recently). */
  dcProbeFresh(now = Date.now()): boolean {
    return this.dcCheckedAt > 0 && now - this.dcCheckedAt <= DC_PROBE_MAX_AGE_MS;
  }

  health(): Health {
    const now = Date.now();
    if (!this.d.enabled()) return { running: false, detail: 'disabled in settings', checkedAt: now };
    if (!this.startedAt) return { running: false, detail: 'not started yet', checkedAt: now };
    if (!this.gatewayPresent()) return { running: false, detail: 'no gateway listening: raw TCP cannot reach the proxy (socket-mode panel?)', checkedAt: now };
    // With an ad tag the middle-proxy path can carry traffic even when a direct DC connect fails, so a
    // failed DC probe only takes the proxy offline on the direct path.
    if (this.dcReachable === false && this.dcProbeFresh(now) && !this.adTag()) {
      return { running: false, detail: this.lastError || 'Telegram DC unreachable from this host', checkedAt: now };
    }
    const up = this.startedAt ? Math.max(0, now - this.startedAt) : 0;
    const mins = Math.floor(up / 60_000);
    const dc = this.dcReachable === null ? 'DC not probed yet' : this.dcProbeFresh(now) ? (this.dcReachable ? 'DC reachable' : 'direct DC unreachable (middle proxy path)') : 'DC probe stale';
    return {
      running: true,
      detail: `${this.conns.size} active · peak ${this.peakConns} · up ${mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`} · ${dc}`,
      checkedAt: now
    };
  }

  /** Everything the dashboard needs about this proxy, all of it measured rather than inferred. */
  stats() {
    const now = Date.now();
    return {
      enabled: this.d.enabled(),
      running: this.health().running,
      gatewayPresent: this.gatewayPresent(),
      uptimeMs: this.startedAt ? now - this.startedAt : 0,
      active: this.conns.size,
      peak: this.peakConns,
      total: this.totalConnections,
      ordinaryCloses: this.ordinaryCloses,
      idleClosed: this.idleClosed,
      staleEvicted: this.staleEvicted,
      rejected: this.rejected,
      rejectedByLimit: this.rejectedByLimit,
      idleTimeoutMs: Math.max(500, this.d.idleTimeoutMs?.() ?? 180_000),
      staleGraceMs: this.d.staleGraceMs?.() ?? 45_000,
      dcReachable: this.dcReachable,
      dcCheckedAt: this.dcCheckedAt,
      lastError: this.lastError,
      middle: this.middleProxyStatus(),
      activeUsers: this.activeByUser().size
    };
  }

  status(): StatusLabel {
    if (!this.health().running) return 'service_offline';
    const t = this.d.testResult();
    // No test, a stale test, or stale DC evidence: the honest label is "not tested", never a
    // "fully operational" carried forever by one old success.
    if (!t || Date.now() - t.at > MTPROTO_TEST_MAX_AGE_MS || !this.dcProbeFresh()) return 'not_tested';
    return t.ok ? 'fully_operational' : 'service_offline';
  }

  async start() {
    this.startedAt = Date.now();
    void this.probeDcOnce().catch(() => undefined);
    // DC reachability is re-probed for the life of the process: a route that dies after boot (or comes
    // back) must show up in health/status, not stay frozen at the first check.
    if (this.dcProbeTimer) clearInterval(this.dcProbeTimer);
    this.dcProbeTimer = setInterval(() => {
      if (this.d.enabled()) void this.probeDcOnce().catch(() => undefined);
    }, Math.max(10, this.d.dcProbeIntervalMs ?? DC_PROBE_INTERVAL_MS));
    this.dcProbeTimer.unref();
    if (this.adTag()) this.me?.ensure();
  }

  async stop() {
    if (this.dcProbeTimer) {
      clearInterval(this.dcProbeTimer);
      this.dcProbeTimer = null;
    }
    this.me?.stop();
    for (const c of this.conns) this.close(c);
  }

  async sync(users: AdapterUser[]) {
    const list: Array<{ userId: number; key: Buffer }> = [{ userId: 0, key: Buffer.from(this.d.probeSecret(), 'hex') }];
    const allowed = new Set<number>([0]);
    for (const u of users) {
      if (!u.canConnect || !u.allowedProtocols.includes('mtproto')) continue;
      list.push({ userId: u.id, key: Buffer.from(u.creds.mtSecret, 'hex') });
      allowed.add(u.id);
    }
    this.secrets = list;
    if (this.adTag()) this.me?.ensure();
    for (const c of this.conns) if (!allowed.has(c.userId)) this.close(c);
  }

  buildConfigs(user: AdapterUser, endpoints: Endpoint[]): ConfigEntry[] {
    if (!user.allowedProtocols.includes('mtproto')) return [];
    return endpoints
      .filter((ep) => !ep.tls)
      .map((ep) => {
        const secret = `dd${user.creds.mtSecret}`;
        const q = `server=${encodeURIComponent(ep.address)}&port=${ep.port}&secret=${secret}`;
        return {
          protocol: 'mtproto', transport: 'tcp', inboundTag: 'mtproto', remark: `${user.username} · Telegram · ${this.d.serverLabel ? this.d.serverLabel(ep) : ep.name}`,
          link: `tg://proxy?${q}`, endpoint: ep, params: { address: ep.address, port: ep.port, secret, tme: `https://t.me/proxy?${q}` }
        };
      });
  }

  /** Real MTProto sessions (one per handshake); the identity comes from the proxy secret, not from the IP. */
  activeSessions(): Array<{ id: string; userId: number; ip: string; startedAt: number; close: () => void }> {
    return [...this.conns]
      .filter((c) => c.userId > 0)
      .map((c) => ({ id: c.id, userId: c.userId, ip: c.ip, startedAt: c.startedAt, close: () => this.close(c) }));
  }

  private countByUser(userId: number): number {
    let n = 0;
    for (const c of this.conns) if (c.userId === userId) n++;
    return n;
  }

  /**
   * The stalest session of a user that has been silent for at least `graceMs`, if any.
   * Only a silent session is a candidate: one that is still moving bytes is never evicted.
   */
  private stalest(userId: number, graceMs: number): Conn | null {
    const now = Date.now();
    let best: Conn | null = null;
    for (const c of this.conns) {
      if (c.userId !== userId || c.closed) continue;
      if (now - c.lastActivity < graceMs) continue;
      if (!best || c.lastActivity < best.lastActivity) best = c;
    }
    return best;
  }

  activeByUser(): Map<number, { conns: number; ips: Set<string> }> {
    const m = new Map<number, { conns: number; ips: Set<string> }>();
    for (const c of this.conns) {
      if (!c.userId) continue;
      const e = m.get(c.userId) ?? { conns: 0, ips: new Set<string>() };
      e.conns++;
      e.ips.add(c.ip);
      m.set(c.userId, e);
    }
    return m;
  }

  activeCount() {
    return this.conns.size;
  }

  /** Traffic since the last call, per user id (probe traffic excluded). */
  collectTraffic(): Array<{ userId: number; up: number; down: number }> {
    const out = [...this.counters].filter(([id]) => id !== 0).map(([userId, v]) => ({ userId, ...v }));
    this.counters.clear();
    return out.filter((x) => x.up || x.down);
  }

  private count(userId: number, up: number, down: number) {
    const e = this.counters.get(userId) ?? { up: 0, down: 0 };
    e.up += up;
    e.down += down;
    this.counters.set(userId, e);
  }

  private close(c: Conn, reason?: string) {
    if (c.closed) return;
    c.closed = true;
    if (reason) c.closeReason = reason;
    this.conns.delete(c);
    try { c.client.destroy(); } catch { /* ignore */ }
    try { c.upstream?.destroy(); } catch { /* ignore */ }
    const dur = Date.now() - c.startedAt;
    // An ordinary close is the common case (a client that finished); logging every one of them at info
    // level wrote tens of thousands of rows a day and cost the event loop exactly when the panel was busiest.
    const ordinary = !reason || reason === 'client closed' || reason === 'upstream closed';
    if (ordinary) {
      this.ordinaryCloses++;
      return;
    }
    this.d.log('info', `[mtproto] ${c.route} connection closed: user=${c.userId} duration=${dur}ms reason=${reason}`);
  }

  /** Closes that were just a client or DC hanging up normally; kept as a number, not as log rows. */
  ordinaryCloses = 0;

  /** Opens are summarised once a minute instead of one row per accept (same write amplification, half the volume). */
  private openLogAt = 0;
  private openSince = { direct: 0, middle: 0 };

  private reportOpen(route: 'direct' | 'middle') {
    this.openSince[route]++;
    const now = Date.now();
    if (now - this.openLogAt < 60_000) return;
    this.openLogAt = now;
    const { direct, middle } = this.openSince;
    this.openSince = { direct: 0, middle: 0 };
    this.d.log('info', `[mtproto] ${direct + middle} connection(s) opened (direct ${direct}, middle ${middle}) · ${this.conns.size} active · peak ${this.peakConns}`);
  }

  /** Handle a raw TCP connection whose first bytes (`head`, ≥ 64 bytes) are not HTTP. */
  handle(sock: net.Socket, head: Buffer) {
    sock.setNoDelay(true);
    applyTcpKeepAlive(sock);
    if (!this.d.enabled()) return sock.destroy();
    const ip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    // replay protection against active probing
    const digest = crypto.createHash('sha256').update(head.subarray(0, 64)).digest('base64');
    const now = Date.now();
    if (this.seen.has(digest)) {
      this.rejected++;
      return void setTimeout(() => sock.destroy(), 2000);
    }
    this.seen.set(digest, now);
    if (this.seen.size > 50000) for (const [k, t] of this.seen) if (now - t > 3600_000 || this.seen.size > 40000) this.seen.delete(k);
    let hs: ReturnType<typeof openClientHandshake> = null;
    let userId = -1;
    for (const s of this.secrets) {
      hs = openClientHandshake(head, s.key);
      if (hs) {
        userId = s.userId;
        break;
      }
    }
    if (!hs) {
      this.rejected++;
      return void setTimeout(() => sock.destroy(), 1500 + Math.random() * 1500);
    }
    if (userId > 0) {
      const limit = this.d.deviceLimit(userId);
      // count live sessions, not distinct IPs: a mobile user whose public IP changed is the same device,
      // and two devices behind one NAT still count as two connections
      if (limit > 0 && (this.countByUser(userId) >= limit)) {
        // A phone that changed network leaves a session that will never speak again. Holding its slot
        // makes the user's reconnect fail — which looks exactly like "it connects but nothing works".
        // Evict the stalest dead session instead of refusing the live one; a session that is still
        // moving bytes is never touched and the limit still holds.
        const victim = this.stalest(userId, this.d.staleGraceMs?.() ?? 45_000);
        if (victim) {
          this.staleEvicted++;
          this.close(victim, 'stale session evicted for a reconnect');
        } else {
          this.rejected++;
          this.rejectedByLimit++;
          this.d.log('warn', `[mtproto] user #${userId} rejected: connection limit ${limit} reached (${this.countByUser(userId)} live)`);
          return sock.destroy();
        }
      }
    }
    const dcId = Math.abs(hs.dc) || 2;
    const dcAddr = this.d.dcs()[String(dcId)];
    if (!dcAddr) return sock.destroy();
    this.totalConnections++;
    const tag = this.adTag();
    const route: 'direct' | 'middle' = (tag && this.me?.ready) ? 'middle' : 'direct';
    const conn: Conn = { id: crypto.randomUUID(), startedAt: Date.now(), lastActivity: Date.now(), userId, ip, client: sock, upstream: null, route, closed: false };
    this.conns.add(conn);
    if (this.conns.size > this.peakConns) this.peakConns = this.conns.size;
    this.reportOpen(route);
    if (route === 'middle') return this.viaMiddle(conn, hs, head, dcId, dcAddr, tag as Buffer);
    this.direct(conn, hs, head, dcId, dcAddr, []);
  }

  /** Direct-to-DC relay (the only path when no ad tag is set). `prePlain`: client bytes already decrypted (fallback). */
  private direct(conn: Conn, hs: ParsedHandshake, head: Buffer, dcId: number, dcAddr: string, prePlain: Buffer[]) {
    const sock = conn.client;
    const userId = conn.userId;
    const port = this.d.dcPort?.() ?? 443;
    const idle = Math.max(500, this.d.idleTimeoutMs?.() ?? 180_000);
    const up = this.d.connectDc ? this.d.connectDc(dcAddr, port, this.d.connectTimeoutMs()) : net.connect({ host: dcAddr, port, timeout: this.d.connectTimeoutMs() });
    conn.upstream = up;
    applyTcpKeepAlive(up);
    const dcHs = makeClientHandshake(hs.tag, hs.dc, null);
    const cDec: Ctr = hs.dec;
    const cEnc: Ctr = hs.enc;
    const pending: Buffer[] = [];
    if (head.length > 64) pending.push(head.subarray(64));
    let connected = false;
    let clientBlocked = false;
    let upstreamBlocked = false;
    if (prePlain.length) {
      pending.splice(0);
      for (const p of prePlain) pending.push(dcHs.enc.update(p));
    }
    const touch = () => {
      conn.lastActivity = Date.now();
    };
    const fromClient = (d: Buffer) => {
      const plain = cDec.update(d);
      touch();
      this.count(userId, d.length, 0);
      const out = dcHs.enc.update(plain);
      if (!connected) return void pending.push(out);
      // Backpressure: if the DC's side is full, stop reading the client instead of buffering the stream in
      // the panel's heap. Without this a fast sender against a slow DC grew memory (and GC pauses) until
      // the connection was dropped — the "gets slower the longer it runs" symptom.
      if (!up.write(out) && !clientBlocked) {
        clientBlocked = true;
        sock.pause();
        up.once('drain', () => {
          clientBlocked = false;
          if (!conn.closed) sock.resume();
        });
      }
    };
    // bytes already received after the header were decrypted lazily
    if (!prePlain.length && pending.length) {
      const extra = pending.splice(0);
      for (const b of extra) fromClient(b);
    }
    sock.on('data', fromClient);
    up.on('connect', () => {
      up.setTimeout(idle);
      up.setNoDelay(true);
      applyTcpKeepAlive(up);
      connected = true;
      up.write(dcHs.packet);
      for (const b of pending.splice(0)) up.write(b);
    });
    up.on('data', (d: Buffer) => {
      touch();
      const out = cEnc.update(dcHs.dec.update(d));
      this.count(userId, 0, out.length);
      if (!sock.write(out) && !upstreamBlocked) {
        upstreamBlocked = true;
        up.pause();
        sock.once('drain', () => {
          upstreamBlocked = false;
          if (!conn.closed) up.resume();
        });
      }
    });
    const end = (reason?: string) => this.close(conn, reason);
    // A session with no bytes in either direction is a client that vanished (phone lost signal, NAT
    // rebind). Closing it frees the device slot immediately instead of waiting for TCP keepalive.
    sock.setTimeout(idle);
    sock.on('timeout', () => {
      this.idleClosed++;
      end('client idle timeout');
    });
    up.on('timeout', () => {
      if (connected) {
        this.idleClosed++;
        end('upstream idle timeout');
        return;
      }
      this.lastError = `timeout connecting to DC ${dcId} (${dcAddr})`;
      end('upstream connect timeout');
    });
    up.on('error', (e) => {
      this.lastError = `DC ${dcId}: ${e.message}`;
      end(`upstream error: ${e.message}`);
    });
    up.on('close', () => end('upstream closed'));
    sock.on('error', (e) => end(`client error: ${e.message}`));
    sock.on('close', () => end('client closed'));
    sock.resume();
  }

  /** Relay through a Telegram middle proxy with the ad tag; falls back to direct DC if the ME cannot be reached. */
  private viaMiddle(conn: Conn, hs: ParsedHandshake, head: Buffer, dcId: number, dcAddr: string, tag: Buffer) {
    const sock = conn.client;
    const userId = conn.userId;
    const transport = hs.tag === TAG_ABRIDGED ? 'abridged' : hs.tag === TAG_INTERMEDIATE ? 'intermediate' : 'padded';
    const framer = new ClientFramer(transport);
    const plainBuf: Buffer[] = [];
    let session: MeSession | null = null;
    let done = false;
    const connId = crypto.randomBytes(8);
    const clientAddr = { ip: conn.ip, port: sock.remotePort || 0 };
    const ourIp = this.d.publicIp?.() ?? null;
    const localIp = (sock.localAddress || '').replace(/^::ffff:/, '');
    const ours = { ip: ourIp && (isPrivate4(localIp) || localIp.startsWith('127.')) ? ourIp : localIp, port: sock.localPort || 0 };
    // Backpressure flags, one per direction: a burst of writes must not stack drain listeners.
    let clientPaused = false;
    let middlePaused = false;
    let plainBuffered = 0;
    const send = (p: Buffer) => {
      const s = session;
      if (!s) return;
      for (const m of framer.push(p)) {
        const ok = s.sock.write(s.writer.frame(proxyReq({ transport, quickAck: m.quickAck, connId, client: clientAddr, ours, adTag: tag, msg: m.msg })));
        // Same rule as the direct path: when the middle proxy stops reading, stop pulling from the client
        // instead of buffering the stream in the panel's heap.
        if (!ok && !clientPaused) {
          clientPaused = true;
          sock.pause();
          s.sock.once('drain', () => {
            clientPaused = false;
            if (!conn.closed) sock.resume();
          });
        }
      }
    };
    const onClient = (d: Buffer) => {
      const plain = hs.dec.update(d);
      this.count(userId, d.length, 0);
      if (!session) {
        plainBuf.push(plain);
        plainBuffered += plain.length;
        // Nothing is accepted before connect succeeds; a client that floods during that window must not
        // turn into unbounded memory. Two megabytes is far above any legitimate early burst.
        if (plainBuffered > 2 * 1024 * 1024) this.close(conn, 'client sent too much before the middle proxy answered');
        return;
      }
      try {
        send(plain);
      } catch {
        this.close(conn);
      }
    };
    if (head.length > 64) onClient(head.subarray(64));
    sock.on('data', onClient);
    const end = (reason?: string) => {
      if (done) return;
      done = true;
      if (reason) conn.closeReason = reason;
      this.close(conn, reason);
    };
    const onClientError = (e: Error) => end(`client error: ${e.message}`);
    const onClientClose = () => end('client closed');
    const onClientTimeout = () => {
      this.idleClosed++;
      end('client idle timeout');
    };
    sock.on('error', onClientError);
    sock.on('close', onClientClose);
    // Same idle rule as the direct path: a client that stops speaking is gone, not resting.
    const midIdle = Math.max(500, this.d.idleTimeoutMs?.() ?? 180_000);
    sock.setTimeout(midIdle);
    sock.on('timeout', onClientTimeout);
    sock.resume();
    const addr = this.me!.pick(hs.dc);
    if (!addr) {
      // Hand the socket over to the direct relay clean: its own handlers must be the only ones left, or a
      // later client error/timeout closes the relay twice (and reports the wrong reason).
      sock.removeListener('data', onClient);
      sock.removeListener('error', onClientError);
      sock.removeListener('close', onClientClose);
      sock.removeListener('timeout', onClientTimeout);
      sock.setTimeout(0);
      this.meFail(`no middle proxy for DC ${hs.dc}`);
      conn.route = 'direct';
      return this.direct(conn, hs, Buffer.alloc(0), dcId, dcAddr, plainBuf.splice(0));
    }
    meConnect(addr, this.me!.secret!, this.d.connectTimeoutMs(), ourIp).then(
      (s) => {
        if (done || !this.conns.has(conn)) return void s.sock.destroy();
        session = s;
        conn.upstream = s.sock;
        applyTcpKeepAlive(s.sock);
        this.meActive++;
        this.meTotal++;
        this.meLastOkAt = Date.now();
        let counted = true;
        const release = (reason?: string) => {
          if (counted) this.meActive--;
          counted = false;
          end(reason);
        };
        s.sock.on('data', (d: Buffer) => {
          try {
            for (const p of s.reader.push(d)) {
              const t = p.readUInt32LE(0);
              if (t === RPC_PROXY_ANS) {
                const out = hs.enc.update(framer.wrap(p.subarray(16)));
                this.count(userId, 0, out.length);
                // And the other way: a slow client must pause the middle proxy, not grow our heap.
                if (!sock.write(out) && !middlePaused) {
                  middlePaused = true;
                  s.sock.pause();
                  sock.once('drain', () => {
                    middlePaused = false;
                    if (!conn.closed) s.sock.resume();
                  });
                }
              } else if (t === RPC_SIMPLE_ACK) {
                sock.write(hs.enc.update(framer.ack(p.subarray(12, 16))));
              } else if (t === RPC_CLOSE_EXT || t === RPC_CLOSE_CONN) {
                return release('middle proxy closed connection');
              } else if (t === RPC_PING) {
                const pong = Buffer.alloc(12);
                pong.writeUInt32LE(RPC_PONG, 0);
                p.copy(pong, 4, 4, 12);
                s.sock.write(s.writer.frame(pong));
              }
            }
          } catch (e) {
            this.lastError = `middle proxy: ${(e as Error).message}`;
            release(`middle proxy error: ${(e as Error).message}`);
          }
        });
        s.sock.on('error', (e) => release(`middle upstream error: ${e.message}`));
        s.sock.on('close', () => release('middle upstream closed'));
        sock.on('close', () => release('client closed'));
        try {
          for (const p of plainBuf.splice(0)) send(p);
        } catch (e) {
          release(`middle send error: ${(e as Error).message}`);
        }
      },
      (e: Error) => {
        if (done || !this.conns.has(conn)) return;
        this.meFail(`${addr.host}:${addr.port}: ${e.message}`);
        // Hand the socket to the direct relay cleanly: remove the handlers *this* path installed (the previous
        // code removed `end` for error/close, which was never registered, so the middle-proxy idle timer and the
        // old close handler stayed alive on a socket the direct relay now owns).
        sock.removeListener('data', onClient);
        sock.removeListener('error', onClientError);
        sock.removeListener('close', onClientClose);
        sock.removeListener('timeout', onClientTimeout);
        sock.setTimeout(0);
        conn.route = 'direct';
        this.d.log('warn', `[mtproto] middle proxy unavailable, falling back to direct DC: ${addr.host}:${addr.port}: ${e.message}`);
        this.direct(conn, hs, Buffer.alloc(0), dcId, dcAddr, plainBuf.splice(0));
      }
    );
  }
}
