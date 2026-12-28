import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

/**
 * Telegram "middle proxy" (ME) client, used only when an ad tag (sponsored channel) is configured.
 * Wire format follows the official MTProxy (net-tcp-rpc-*.c, mtproto-proxy.c) and mtg v1 (mtglib rpc):
 *  - frames: len(u32 LE, whole frame) | seq(i32 LE) | payload | crc32(len..payload)
 *  - nonce exchange in clear (seq -2), then AES-256-CBC both ways (keys from md5/sha1 over nonces,
 *    addresses and the proxy secret), handshake at seq -1, data from seq 0; 4-byte 0x04 padding words.
 *  - client messages travel as RPC_PROXY_REQ (with the ad tag in the extra block), replies come back as
 *    RPC_PROXY_ANS / RPC_SIMPLE_ACK / RPC_CLOSE_EXT.
 */

export const RPC_NONCE = 0x7acb87aa;
export const RPC_HANDSHAKE = 0x7682eef5;
export const RPC_HANDSHAKE_ERROR = 0x6a27beda;
export const RPC_PROXY_REQ = 0x36cef1ee;
export const RPC_PROXY_ANS = 0x4403da0d;
export const RPC_CLOSE_EXT = 0x5eb634a2;
export const RPC_CLOSE_CONN = 0x1fcf425d;
export const RPC_SIMPLE_ACK = 0x3bac409b;
export const RPC_PING = 0x5730a2df;
export const RPC_PONG = 0x8430eaa7;
export const RPC_CRYPTO_AES = 1;
/** TL constructor of the proxy-tag extra field (bytes ae 26 1e db on the wire). */
export const TL_PROXY_TAG = 0xdb1e26ae;

export const FLAG_NOT_ENCRYPTED = 0x2;
export const FLAG_HAS_AD_TAG = 0x8;
export const FLAG_MAGIC = 0x1000;
export const FLAG_EXTMODE2 = 0x20000;
export const FLAG_PAD = 0x8000000;
export const FLAG_INTERMEDIATE = 0x20000000;
export const FLAG_ABRIDGED = 0x40000000;
export const FLAG_QUICKACK = 0x80000000;

export const AD_TAG_RE = /^[0-9a-f]{32}$/i;

export const ME_SECRET_URL = 'https://core.telegram.org/getProxySecret';
export const ME_CONFIG_URL = 'https://core.telegram.org/getProxyConfig';

export function crc32(b: Buffer): number {
  // zlib.crc32 exists on Node >= 20.15 / 22.2; keep a table fallback for older runtimes
  const z = (zlib as unknown as { crc32?: (d: Buffer) => number }).crc32;
  if (z) return z(b) >>> 0;
  let c = ~0;
  for (let i = 0; i < b.length; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

export interface MeAddr {
  host: string;
  port: number;
}

/** Parse proxy-multi.conf (`proxy_for <dc> <ip>:<port>;`, `default <dc>;`). IPv6 entries are skipped. */
export function parseProxyMulti(text: string): { proxies: Map<number, MeAddr[]>; defaultDc: number | null } {
  const proxies = new Map<number, MeAddr[]>();
  let defaultDc: number | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    let m = /^proxy_for\s+(-?\d+)\s+(\d+\.\d+\.\d+\.\d+):(\d+)\s*;/.exec(line);
    if (m) {
      const dc = Number(m[1]);
      const list = proxies.get(dc) ?? [];
      list.push({ host: m[2], port: Number(m[3]) });
      proxies.set(dc, list);
      continue;
    }
    m = /^default\s+(-?\d+)\s*;/.exec(line);
    if (m) defaultDc = Number(m[1]);
  }
  return { proxies, defaultDc };
}

/** Fetches/caches Telegram's proxy secret and proxy-multi.conf; refreshed about daily, cache used on failure. */
export class MiddleProxyConfig {
  secret: Buffer | null = null;
  proxies = new Map<number, MeAddr[]>();
  defaultDc: number | null = null;
  fetchedAt: number | null = null;
  lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<boolean> | null = null;

  constructor(
    private readonly dir: string,
    private readonly urls: { secret: string; config: string } = { secret: ME_SECRET_URL, config: ME_CONFIG_URL }
  ) {
    this.loadCache();
  }

  get ready() {
    return !!this.secret && this.secret.length >= 32 && this.proxies.size > 0;
  }

  private file(n: string) {
    return path.join(this.dir, n);
  }

  private apply(secret: Buffer, conf: string) {
    const p = parseProxyMulti(conf);
    if (!p.proxies.size) throw new Error('proxy config has no proxy_for entries');
    if (secret.length < 32) throw new Error('proxy secret too short');
    this.secret = secret;
    this.proxies = p.proxies;
    this.defaultDc = p.defaultDc;
  }

  loadCache() {
    try {
      const s = fs.readFileSync(this.file('proxy-secret'));
      const c = fs.readFileSync(this.file('proxy-multi.conf'), 'utf8');
      this.apply(s, c);
      this.fetchedAt = fs.statSync(this.file('proxy-multi.conf')).mtimeMs;
    } catch {
      /* no cache yet */
    }
  }

  refresh(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const get = async (u: string) => {
          const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`${u} → HTTP ${r.status}`);
          return Buffer.from(await r.arrayBuffer());
        };
        const [s, c] = await Promise.all([get(this.urls.secret), get(this.urls.config)]);
        this.apply(s, c.toString('utf8'));
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.file('proxy-secret'), s);
        fs.writeFileSync(this.file('proxy-multi.conf'), c);
        this.fetchedAt = Date.now();
        this.lastError = null;
        return true;
      } catch (e) {
        this.lastError = (e as Error).message;
        return false;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** Refresh now when stale (>24 h or never) and keep refreshing daily. */
  ensure() {
    if (!this.fetchedAt || Date.now() - this.fetchedAt > 24 * 3600_000) void this.refresh().catch(() => undefined);
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh().catch(() => undefined), 24 * 3600_000);
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Pick a middle proxy for a (signed) DC id: exact, then |dc|, then the config default. */
  pick(dc: number): MeAddr | null {
    const list = this.proxies.get(dc) ?? this.proxies.get(Math.abs(dc)) ?? (this.defaultDc !== null ? this.proxies.get(this.defaultDc) : undefined);
    if (!list?.length) return null;
    return list[Math.floor(Math.random() * list.length)];
  }
}

function ip4(addr: string): Buffer {
  const a = addr.replace(/^::ffff:/, '');
  if (!net.isIPv4(a)) return Buffer.alloc(4);
  return Buffer.from(a.split('.').map(Number));
}

/** AES key/iv as MTProxy's aes_create_keys / mtg deriveKeys (IPv4). purpose: 'CLIENT' (our writes) | 'SERVER'. */
export function deriveMeKeys(purpose: 'CLIENT' | 'SERVER', srvNonce: Buffer, cltNonce: Buffer, cltTs: Buffer, clt: { ip: string; port: number }, srv: { ip: string; port: number }, secret: Buffer) {
  const port = (p: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(p);
    return b;
  };
  const s = Buffer.concat([srvNonce, cltNonce, cltTs, Buffer.from(ip4(srv.ip)).reverse(), port(clt.port), Buffer.from(purpose), Buffer.from(ip4(clt.ip)).reverse(), port(srv.port), secret, srvNonce, cltNonce]);
  const key = Buffer.concat([crypto.createHash('md5').update(s.subarray(1)).digest().subarray(0, 12), crypto.createHash('sha1').update(s).digest()]);
  const iv = crypto.createHash('md5').update(s.subarray(2)).digest();
  return { key, iv };
}

/** Frame writer: seq numbers from -2, optional AES-CBC with 0x04 padding words to 16 bytes. */
export class RpcWriter {
  seq = -2;
  cipher: crypto.Cipher | null = null;
  frame(payload: Buffer): Buffer {
    const len = payload.length + 12;
    const f = Buffer.alloc(len);
    f.writeUInt32LE(len, 0);
    f.writeInt32LE(this.seq++, 4);
    payload.copy(f, 8);
    f.writeUInt32LE(crc32(f.subarray(0, len - 4)), len - 4);
    if (!this.cipher) return f;
    const padN = (16 - (len % 16)) % 16;
    const pad = Buffer.alloc(padN);
    for (let i = 0; i < padN; i += 4) pad.writeUInt32LE(4, i);
    return this.cipher.update(Buffer.concat([f, pad]));
  }
}

/** Frame reader: verifies length, seq and CRC; skips 4-byte padding words when encrypted. */
export class RpcReader {
  seq = -2;
  decipher: crypto.Decipher | null = null;
  private raw = Buffer.alloc(0);
  private plain = Buffer.alloc(0);
  /** Feed bytes; returns complete payloads. Throws on a bad frame. `max` stops after n frames (rest stays buffered). */
  push(d: Buffer, max = Infinity): Buffer[] {
    if (d.length) this.raw = Buffer.concat([this.raw, d]);
    this.decryptAvail();
    const out: Buffer[] = [];
    while (out.length < max) {
      if (this.plain.length < 4) break;
      const len = this.plain.readUInt32LE(0);
      if (this.decipher && len === 4) {
        this.plain = this.plain.subarray(4);
        continue;
      }
      if (len < 12 || len > 16 * 1024 * 1024 || len % 4) throw new Error(`bad RPC frame length ${len}`);
      if (this.plain.length < len) break;
      const f = this.plain.subarray(0, len);
      this.plain = this.plain.subarray(len);
      const seq = f.readInt32LE(4);
      if (seq !== this.seq) throw new Error(`bad RPC seq ${seq} (want ${this.seq})`);
      this.seq++;
      if (crc32(f.subarray(0, len - 4)) !== f.readUInt32LE(len - 4)) throw new Error('bad RPC frame CRC');
      out.push(Buffer.from(f.subarray(8, len - 4)));
    }
    return out;
  }
  /** Switch to encrypted mode (any already-received raw bytes are decrypted from here on). */
  encrypt(d: crypto.Decipher) {
    this.decipher = d;
    this.raw = Buffer.concat([this.plain, this.raw]);
    this.plain = Buffer.alloc(0);
    this.decryptAvail();
  }
  private decryptAvail() {
    if (!this.decipher) {
      this.plain = Buffer.concat([this.plain, this.raw]);
      this.raw = Buffer.alloc(0);
      return;
    }
    const n = this.raw.length - (this.raw.length % 16);
    if (!n) return;
    this.plain = Buffer.concat([this.plain, this.decipher.update(this.raw.subarray(0, n))]);
    this.raw = this.raw.subarray(n);
  }
}

const PID = Buffer.from('IPIPPRPDTIME');

export function isPrivate4(ip: string): boolean {
  const m = /^(\d+)\.(\d+)\./.exec(ip);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
}

export interface MeSession {
  sock: net.Socket;
  writer: RpcWriter;
  reader: RpcReader;
}

/**
 * Connect to a middle proxy and run the nonce + handshake exchange.
 * `ourIp` replaces the socket's local IPv4 in key derivation when that one is private (NAT): Telegram computes
 * the keys from the address it sees, so the egress IP must be the public IP registered with @MTProxybot.
 */
export function meConnect(addr: MeAddr, secret: Buffer, timeoutMs: number, ourIp: string | null): Promise<MeSession> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: addr.host, port: addr.port });
    try { (sock as any).setKeepAlive(true, 60_000, 30_000, 3); } catch { try { (sock as any).setKeepAlive(true, 60_000); } catch { /* best-effort */ } }
    const writer = new RpcWriter();
    const reader = new RpcReader();
    let state: 'nonce' | 'hs' = 'nonce';
    const cltNonce = crypto.randomBytes(16);
    const ts = Buffer.alloc(4);
    ts.writeUInt32LE(Math.floor(Date.now() / 1000) >>> 0);
    const timer = setTimeout(() => fail(new Error(`middle proxy ${addr.host}:${addr.port} handshake timeout`)), timeoutMs);
    function fail(e: Error) {
      clearTimeout(timer);
      sock.removeAllListeners('data');
      sock.destroy();
      reject(e);
    }
    sock.once('error', fail);
    sock.on('connect', () => {
      sock.setNoDelay(true);
      try { (sock as any).setKeepAlive(true, 60_000, 30_000, 3); } catch { try { (sock as any).setKeepAlive(true, 60_000); } catch { /* best-effort */ } }
      const p = Buffer.alloc(32);
      p.writeUInt32LE(RPC_NONCE, 0);
      secret.copy(p, 4, 0, 4);
      p.writeUInt32LE(RPC_CRYPTO_AES, 8);
      ts.copy(p, 12);
      cltNonce.copy(p, 16);
      sock.write(writer.frame(p));
    });
    sock.on('data', (d: Buffer) => {
      try {
        if (state === 'nonce') {
          const [p] = reader.push(d, 1);
          if (!p) return;
          if (p.length < 32 || p.readUInt32LE(0) !== RPC_NONCE) throw new Error('middle proxy: bad nonce answer');
          if (!p.subarray(4, 8).equals(secret.subarray(0, 4))) throw new Error('middle proxy: key selector mismatch (stale proxy secret?)');
          if (p.readUInt32LE(8) !== RPC_CRYPTO_AES) throw new Error('middle proxy: unsupported crypto');
          const srvNonce = p.subarray(16, 32);
          const la = (sock.localAddress || '').replace(/^::ffff:/, '');
          // behind NAT Telegram sees our public egress IP, not the private local one (official MTProxy: nat_info)
          const local = { ip: ourIp && isPrivate4(la) ? ourIp : la, port: sock.localPort || 0 };
          const remote = { ip: sock.remoteAddress || addr.host, port: sock.remotePort || addr.port };
          const w = deriveMeKeys('CLIENT', srvNonce, cltNonce, ts, local, remote, secret);
          const r = deriveMeKeys('SERVER', srvNonce, cltNonce, ts, local, remote, secret);
          const c = crypto.createCipheriv('aes-256-cbc', w.key, w.iv).setAutoPadding(false);
          const dc = crypto.createDecipheriv('aes-256-cbc', r.key, r.iv).setAutoPadding(false);
          writer.cipher = c;
          const hs = Buffer.alloc(32);
          hs.writeUInt32LE(RPC_HANDSHAKE, 0);
          hs.writeUInt32LE(0, 4);
          PID.copy(hs, 8);
          PID.copy(hs, 20);
          sock.write(writer.frame(hs));
          state = 'hs';
          reader.encrypt(dc);
          d = Buffer.alloc(0);
        }
        const [p] = reader.push(d, 1);
        if (!p) return;
        const t = p.readUInt32LE(0);
        if (t === RPC_HANDSHAKE_ERROR) throw new Error('middle proxy rejected handshake (egress IP / proxy secret mismatch?)');
        if (t !== RPC_HANDSHAKE) throw new Error(`middle proxy: unexpected handshake answer 0x${t.toString(16)}`);
        clearTimeout(timer);
        sock.removeAllListeners('data');
        sock.removeListener('error', fail);
        resolve({ sock, writer, reader });
      } catch (e) {
        fail(e as Error);
      }
    });
    sock.on('close', () => fail(new Error(`middle proxy ${addr.host}:${addr.port} closed during handshake`)));
  });
}

function ipPort16(ip: string, port: number): Buffer {
  const b = Buffer.alloc(20);
  const a = ip.replace(/^::ffff:/, '');
  if (net.isIPv4(a)) {
    b.writeUInt16LE(0xffff, 10);
    ip4(a).copy(b, 12);
  }
  b.writeUInt32LE(port >>> 0, 16);
  return b;
}

/** RPC_PROXY_REQ payload (mtg v1 layout): flags with ad tag, ExtMode2, transport flags, then the client message. */
export function proxyReq(o: { transport: 'abridged' | 'intermediate' | 'padded'; quickAck: boolean; connId: Buffer; client: { ip: string; port: number }; ours: { ip: string; port: number }; adTag: Buffer; msg: Buffer }): Buffer {
  let flags = FLAG_HAS_AD_TAG | FLAG_MAGIC | FLAG_EXTMODE2;
  if (o.transport === 'abridged') flags |= FLAG_ABRIDGED;
  else if (o.transport === 'intermediate') flags |= FLAG_INTERMEDIATE;
  else flags |= FLAG_INTERMEDIATE | FLAG_PAD;
  if (o.quickAck) flags |= FLAG_QUICKACK;
  if (o.msg.length >= 8 && o.msg.readBigUInt64LE(0) === 0n) flags |= FLAG_NOT_ENCRYPTED;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(RPC_PROXY_REQ, 0);
  head.writeUInt32LE(flags >>> 0, 4);
  o.connId.copy(head, 8);
  const extra = Buffer.alloc(28);
  extra.writeUInt32LE(24, 0);
  extra.writeUInt32LE(TL_PROXY_TAG, 4);
  extra[8] = o.adTag.length;
  o.adTag.copy(extra, 9);
  return Buffer.concat([head, ipPort16(o.client.ip, o.client.port), ipPort16(o.ours.ip, o.ours.port), extra, o.msg]);
}

/** Splits the client's MTProto transport stream (after obfuscation) into messages. */
export class ClientFramer {
  private buf = Buffer.alloc(0);
  constructor(readonly transport: 'abridged' | 'intermediate' | 'padded') {}
  push(d: Buffer): Array<{ msg: Buffer; quickAck: boolean }> {
    this.buf = Buffer.concat([this.buf, d]);
    const out: Array<{ msg: Buffer; quickAck: boolean }> = [];
    for (;;) {
      let len: number, hdr: number, qa: boolean;
      if (this.transport === 'abridged') {
        if (this.buf.length < 1) break;
        qa = (this.buf[0] & 0x80) !== 0;
        const l = this.buf[0] & 0x7f;
        if (l === 0x7f) {
          if (this.buf.length < 4) break;
          len = this.buf.readUIntLE(1, 3) * 4;
          hdr = 4;
        } else {
          len = l * 4;
          hdr = 1;
        }
      } else {
        if (this.buf.length < 4) break;
        const v = this.buf.readUInt32LE(0);
        qa = (v & 0x80000000) !== 0;
        len = v & 0x7fffffff;
        hdr = 4;
      }
      if (len > 16 * 1024 * 1024) throw new Error('client frame too large');
      if (this.buf.length < hdr + len) break;
      let msg = this.buf.subarray(hdr, hdr + len);
      if (this.transport === 'padded') msg = msg.subarray(0, len - (len % 4));
      this.buf = this.buf.subarray(hdr + len);
      out.push({ msg: Buffer.from(msg), quickAck: qa });
    }
    return out;
  }
  /** Frame a server message back to the client. */
  wrap(data: Buffer): Buffer {
    if (this.transport === 'abridged') {
      const n = data.length / 4;
      const h = n < 0x7f ? Buffer.from([n]) : Buffer.from([0x7f, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
      return Buffer.concat([h, data]);
    }
    const h = Buffer.alloc(4);
    h.writeUInt32LE(data.length);
    return Buffer.concat([h, data]);
  }
  /** Quick-ack confirmation as the client transport expects it. */
  ack(confirm: Buffer): Buffer {
    return this.transport === 'abridged' ? Buffer.from(confirm).reverse() : Buffer.from(confirm);
  }
}
