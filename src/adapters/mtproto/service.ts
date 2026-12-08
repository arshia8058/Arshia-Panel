import net from 'node:net';
import crypto from 'node:crypto';
import type { AdapterUser, Capability, ConfigEntry, Endpoint, Health, ProtocolAdapter, StatusLabel } from '../types.js';
import { openClientHandshake, makeClientHandshake, type Ctr } from './obfs.js';
import { tcpProbe } from '../../utils/net.js';

interface Conn {
  userId: number;
  ip: string;
  client: net.Socket;
  upstream: net.Socket | null;
}

export interface MtprotoDeps {
  enabled(): boolean;
  dcs(): Record<string, string>;
  connectTimeoutMs(): number;
  probeSecret(): string;
  deviceLimit(userId: number): number;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  testResult(): { ok: boolean; at: number; error?: string | null } | null;
  /** Server name shown in the remark (with its country flag when known). */
  serverLabel?(ep: { serverId: number | null; name: string }): string;
}

/**
 * Userland Telegram MTProto proxy (obfuscated2 transport, "dd" secure secrets), written in Node.
 * It shares the panel's TCP port: the gateway hands every non-HTTP connection to `handle()`.
 * Connections go straight to Telegram's DCs (no middle proxy, so promoted-channel ad tags are not supported).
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

  constructor(private readonly d: MtprotoDeps) {}

  async detectCapability(): Promise<Capability> {
    const dc = this.d.dcs()['2'] || Object.values(this.d.dcs())[0];
    const r = await tcpProbe(dc, 443, 6000);
    this.dcReachable = r.ok;
    this.dcCheckedAt = Date.now();
    return r.ok
      ? { supported: true, reasons: [`Telegram DC ${dc}:443 reachable from this host (${r.ms} ms). Raw TCP on the panel's public IP:port is required.`] }
      : { supported: false, reasons: [`Telegram DC ${dc}:443 is not reachable from this host (${r.error}).`] };
  }

  health(): Health {
    return { running: this.d.enabled(), detail: this.d.enabled() ? `${this.conns.size} active connections` : 'disabled in settings', checkedAt: Date.now() };
  }

  status(): StatusLabel {
    if (!this.d.enabled()) return 'service_offline';
    if (this.dcReachable === false) return 'service_offline';
    const t = this.d.testResult();
    if (!t) return 'not_tested';
    return t.ok ? 'fully_operational' : 'service_offline';
  }

  async start() {
    this.detectCapability().catch(() => undefined);
  }

  async stop() {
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

  private close(c: Conn) {
    this.conns.delete(c);
    c.client.destroy();
    c.upstream?.destroy();
  }

  /** Handle a raw TCP connection whose first bytes (`head`, ≥ 64 bytes) are not HTTP. */
  handle(sock: net.Socket, head: Buffer) {
    sock.setNoDelay(true);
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
      if (limit > 0) {
        const a = this.activeByUser().get(userId);
        if (a && !a.ips.has(ip) && a.ips.size >= limit) {
          this.rejected++;
          this.d.log('warn', `[mtproto] user #${userId} rejected: device limit ${limit} reached`);
          return sock.destroy();
        }
      }
    }
    const dcId = Math.abs(hs.dc) || 2;
    const dcAddr = this.d.dcs()[String(dcId)];
    if (!dcAddr) return sock.destroy();
    this.totalConnections++;
    const conn: Conn = { userId, ip, client: sock, upstream: null };
    this.conns.add(conn);
    const up = net.connect({ host: dcAddr, port: 443, timeout: this.d.connectTimeoutMs() });
    conn.upstream = up;
    const dcHs = makeClientHandshake(hs.tag, hs.dc, null);
    const cDec: Ctr = hs.dec;
    const cEnc: Ctr = hs.enc;
    const pending: Buffer[] = [];
    if (head.length > 64) pending.push(head.subarray(64));
    let connected = false;
    const fromClient = (d: Buffer) => {
      const plain = cDec.update(d);
      this.count(userId, d.length, 0);
      const out = dcHs.enc.update(plain);
      if (connected) up.write(out);
      else pending.push(out);
    };
    // bytes already received after the header were decrypted lazily
    if (pending.length) {
      const extra = pending.splice(0);
      for (const b of extra) fromClient(b);
    }
    sock.on('data', fromClient);
    up.on('connect', () => {
      up.setTimeout(0);
      up.setNoDelay(true);
      connected = true;
      up.write(dcHs.packet);
      for (const b of pending.splice(0)) up.write(b);
    });
    up.on('data', (d: Buffer) => {
      const out = cEnc.update(dcHs.dec.update(d));
      this.count(userId, 0, out.length);
      sock.write(out);
    });
    const end = () => this.close(conn);
    up.on('timeout', () => {
      this.lastError = `timeout connecting to DC ${dcId} (${dcAddr})`;
      end();
    });
    up.on('error', (e) => {
      this.lastError = `DC ${dcId}: ${e.message}`;
      end();
    });
    up.on('close', end);
    sock.on('error', end);
    sock.on('close', end);
    sock.resume();
  }
}
