import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MtprotoAdapter } from '../../src/adapters/mtproto/service.js';
import { makeClientHandshake, deriveCiphers, newSecret, TAG_PADDED, TAG_INTERMEDIATE } from '../../src/adapters/mtproto/obfs.js';
import {
  RpcReader, RpcWriter, deriveMeKeys, parseProxyMulti, crc32, RPC_NONCE, RPC_HANDSHAKE, RPC_PROXY_REQ, RPC_PROXY_ANS, RPC_CRYPTO_AES,
  TL_PROXY_TAG, FLAG_HAS_AD_TAG, FLAG_INTERMEDIATE, FLAG_PAD, FLAG_EXTMODE2, FLAG_MAGIC, FLAG_NOT_ENCRYPTED
} from '../../src/adapters/mtproto/middle.js';
import { mtprotoSettingsSchema } from '../../src/services/settings.js';

/* No real Telegram traffic: a local fake middle proxy (server side of the ME handshake) and a local fake DC. */

const PROXY_SECRET = crypto.randomBytes(128);
const AD_TAG = crypto.randomBytes(16).toString('hex');
const listen = (srv: net.Server | http.Server) => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as net.AddressInfo).port)));

interface MeSeen { conns: number; reqs: Array<{ flags: number; tag: Buffer; tlTag: number; msg: Buffer; connId: Buffer }>; errors: string[] }

function fakeMiddleProxy(seen: MeSeen, reply: (msg: Buffer) => Buffer) {
  return net.createServer((s) => {
    seen.conns++;
    const rd = new RpcReader();
    const wr = new RpcWriter();
    let stage: 'nonce' | 'hs' | 'data' = 'nonce';
    s.on('error', () => undefined);
    s.on('data', (d: Buffer) => {
      try {
        if (stage === 'nonce') {
          const [p] = rd.push(d, 1);
          if (!p) return;
          expect(p.readUInt32LE(0)).toBe(RPC_NONCE);
          expect(p.subarray(4, 8).equals(PROXY_SECRET.subarray(0, 4))).toBe(true);
          expect(p.readUInt32LE(8)).toBe(RPC_CRYPTO_AES);
          const srvNonce = crypto.randomBytes(16);
          const ans = Buffer.alloc(32);
          ans.writeUInt32LE(RPC_NONCE, 0);
          PROXY_SECRET.copy(ans, 4, 0, 4);
          ans.writeUInt32LE(RPC_CRYPTO_AES, 8);
          p.copy(ans, 12, 12, 16);
          srvNonce.copy(ans, 16);
          s.write(wr.frame(ans));
          const clt = { ip: s.remoteAddress!, port: s.remotePort! };
          const srv = { ip: s.localAddress!, port: s.localPort! };
          const r = deriveMeKeys('CLIENT', srvNonce, p.subarray(16, 32), p.subarray(12, 16), clt, srv, PROXY_SECRET);
          const w = deriveMeKeys('SERVER', srvNonce, p.subarray(16, 32), p.subarray(12, 16), clt, srv, PROXY_SECRET);
          wr.cipher = crypto.createCipheriv('aes-256-cbc', w.key, w.iv).setAutoPadding(false);
          rd.encrypt(crypto.createDecipheriv('aes-256-cbc', r.key, r.iv).setAutoPadding(false));
          stage = 'hs';
          d = Buffer.alloc(0);
        }
        for (const p of rd.push(d)) {
          const t = p.readUInt32LE(0);
          if (stage === 'hs') {
            expect(t).toBe(RPC_HANDSHAKE);
            s.write(wr.frame(p));
            stage = 'data';
            continue;
          }
          expect(t).toBe(RPC_PROXY_REQ);
          const flags = p.readUInt32LE(4);
          const connId = p.subarray(8, 16);
          const extraLen = p.readUInt32LE(56);
          const extra = p.subarray(60, 60 + extraLen);
          const msg = p.subarray(60 + extraLen);
          seen.reqs.push({ flags, connId, tlTag: extra.readUInt32LE(0), tag: extra.subarray(5, 5 + extra[4]), msg });
          const out = Buffer.alloc(16);
          out.writeUInt32LE(RPC_PROXY_ANS, 0);
          connId.copy(out, 8);
          s.write(wr.frame(Buffer.concat([out, reply(msg)])));
        }
      } catch (e) {
        seen.errors.push((e as Error).message);
        s.destroy();
      }
    });
  });
}

/** Fake Telegram DC for the direct path: opens the proxy's obfuscated2 header (no secret) and echoes a reply. */
function fakeDc(got: Buffer[], reply: (plain: Buffer) => Buffer) {
  return net.createServer((s) => {
    let head = Buffer.alloc(0);
    let fwd: ReturnType<typeof deriveCiphers>['fwd'] | null = null;
    let back: ReturnType<typeof deriveCiphers>['back'] | null = null;
    s.on('error', () => undefined);
    s.on('data', (d: Buffer) => {
      if (!fwd) {
        head = Buffer.concat([head, d]);
        if (head.length < 64) return;
        const c = deriveCiphers(head.subarray(0, 64), null);
        fwd = c.fwd;
        back = c.back;
        fwd.update(head.subarray(0, 64));
        d = head.subarray(64);
        if (!d.length) return;
      }
      const plain = fwd.update(d);
      got.push(plain);
      s.write(back!.update(reply(plain)));
    });
  });
}

const servers: Array<net.Server | http.Server> = [];
let mePort = 0, dcPort = 0, cfgPort = 0, deadPort = 0;
const meSeen: MeSeen = { conns: 0, reqs: [], errors: [] };
const dcGot: Buffer[] = [];
let configText = '';

beforeAll(async () => {
  const me = fakeMiddleProxy(meSeen, (m) => Buffer.concat([Buffer.from('ANS:'), m]));
  const dc = fakeDc(dcGot, () => Buffer.concat([Buffer.from([8, 0, 0, 0]), Buffer.from('DIRECTOK')]));
  const dead = net.createServer();
  servers.push(me, dc, dead);
  mePort = await listen(me);
  dcPort = await listen(dc);
  deadPort = await listen(dead);
  await new Promise<void>((r) => dead.close(() => r())); // free port, nothing listening
  const cfg = http.createServer((req, res) => {
    if (req.url === '/secret') return res.end(PROXY_SECRET);
    res.end(configText);
  });
  servers.push(cfg);
  cfgPort = await listen(cfg);
});

afterAll(() => {
  for (const s of servers) s.close();
});

function setup(opts: { tag: string; meTarget: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'me-'));
  const userSecret = newSecret();
  const logs: string[] = [];
  const a = new MtprotoAdapter({
    enabled: () => true,
    dcs: () => ({ '2': '127.0.0.1' }),
    dcPort: () => dcPort,
    connectTimeoutMs: () => 3000,
    probeSecret: () => newSecret(),
    deviceLimit: () => 0,
    log: (_l, m) => logs.push(m),
    testResult: () => null,
    adTag: () => opts.tag,
    meDir: dir,
    meUrls: { secret: `http://127.0.0.1:${cfgPort}/secret`, config: `http://127.0.0.1:${cfgPort}/config` }
  });
  configText = `# test\ndefault 2;\nproxy_for 2 127.0.0.1:${opts.meTarget};\nproxy_for -2 127.0.0.1:${opts.meTarget};\n`;
  return { a, dir, userSecret, logs };
}

async function front(a: MtprotoAdapter) {
  const srv = net.createServer((sock) => {
    let head = Buffer.alloc(0);
    const on = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      if (head.length < 64) return;
      sock.removeListener('data', on);
      sock.pause();
      a.handle(sock, head);
    };
    sock.on('data', on);
  });
  servers.push(srv);
  return listen(srv);
}

/** Real obfuscated2 client handshake with a dd secret; sends one framed message and returns decrypted reply bytes. */
function clientRoundTrip(port: number, secretHex: string, tag: number, frame: Buffer, want: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const c = makeClientHandshake(tag, -2, Buffer.from(secretHex, 'hex'));
    const s = net.connect({ host: '127.0.0.1', port });
    let got = Buffer.alloc(0);
    const t = setTimeout(() => (s.destroy(), reject(new Error('client timeout'))), 8000);
    s.on('connect', () => s.write(Buffer.concat([c.packet, c.enc.update(frame)])));
    s.on('data', (d) => {
      got = Buffer.concat([got, c.dec.update(d)]);
      if (got.length >= want) {
        clearTimeout(t);
        s.destroy();
        resolve(got);
      }
    });
    s.on('error', reject);
  });
}

describe('MTProto middle proxy (ad tag)', () => {
  it('RPC framing: CRC and seq are verified, padding skipped', () => {
    const w = new RpcWriter();
    const r = new RpcReader();
    const f1 = w.frame(Buffer.from('abcdefgh'));
    const f2 = w.frame(Buffer.from('12345678'));
    expect(f1.readUInt32LE(0)).toBe(20);
    expect(f1.readInt32LE(4)).toBe(-2);
    expect(f1.readUInt32LE(16)).toBe(crc32(f1.subarray(0, 16)));
    expect(r.push(Buffer.concat([f1, f2])).map(String)).toEqual(['abcdefgh', '12345678']);
    const bad = Buffer.from(new RpcWriter().frame(Buffer.from('abcdefgh')));
    bad[9] ^= 1;
    expect(() => new RpcReader().push(bad)).toThrow(/CRC/);
    const wrongSeq = new RpcWriter();
    wrongSeq.seq = 5;
    expect(() => new RpcReader().push(wrongSeq.frame(Buffer.from('abcdefgh')))).toThrow(/seq/);
  });

  it('parses proxy-multi.conf incl. negative (media) DCs and default', () => {
    const p = parseProxyMulti('default 2;\nproxy_for 1 149.154.175.50:8888;\nproxy_for -1 149.154.175.50:8888;\nproxy_for 2 1.2.3.4:80;\nproxy_for 2 1.2.3.5:80;\nproxy_for 3 [2001:b28:f23d:f003::d]:80;\n');
    expect(p.defaultDc).toBe(2);
    expect(p.proxies.get(-1)).toEqual([{ host: '149.154.175.50', port: 8888 }]);
    expect(p.proxies.get(2)!.length).toBe(2);
    expect(p.proxies.has(3)).toBe(false);
  });

  it('stores an explicit sponsored-channel switch, channel name and last update', () => {
    const s = mtprotoSettingsSchema.parse({});
    expect(s.adTagEnabled).toBe(true);
    expect(s.adTagChannel).toBe('');
    expect(s.adTagUpdatedAt).toBe(0);
    expect(mtprotoSettingsSchema.parse({ adTag: AD_TAG, adTagEnabled: false }).adTagEnabled).toBe(false);
  });

  it('validates the ad tag setting (32 hex or empty)', () => {
    expect(mtprotoSettingsSchema.parse({}).adTag).toBe('');
    expect(mtprotoSettingsSchema.parse({ adTag: 'AB'.repeat(16) }).adTag).toBe('ab'.repeat(16));
    expect(mtprotoSettingsSchema.safeParse({ adTag: 'xyz' }).success).toBe(false);
    expect(mtprotoSettingsSchema.safeParse({ adTag: 'a'.repeat(31) }).success).toBe(false);
    expect(mtprotoSettingsSchema.safeParse({ adTag: 'g'.repeat(32) }).success).toBe(false);
  });

  it('relays end-to-end through the fake middle proxy with the ad tag in RPC_PROXY_REQ', async () => {
    const { a, userSecret } = setup({ tag: AD_TAG, meTarget: mePort });
    expect(await a.me!.refresh()).toBe(true);
    expect(a.me!.ready).toBe(true);
    await a.sync([{ id: 5, username: 'u', creds: { mtSecret: userSecret }, allowedProtocols: ['mtproto'], canConnect: true } as any]);
    const port = await front(a);
    const msg = Buffer.concat([Buffer.alloc(8), crypto.randomBytes(12)]); // auth_key_id 0 → NOT_ENCRYPTED
    const frame = Buffer.alloc(4 + msg.length + 2); // padded transport: 2 bytes random padding
    frame.writeUInt32LE(msg.length + 2, 0);
    msg.copy(frame, 4);
    const before = meSeen.reqs.length;
    const got = await clientRoundTrip(port, userSecret, TAG_PADDED, frame, 4 + 4 + msg.length);
    expect(meSeen.errors).toEqual([]);
    const req = meSeen.reqs[before];
    expect(req.tlTag).toBe(TL_PROXY_TAG);
    expect(req.tag.toString('hex')).toBe(AD_TAG);
    expect(req.msg.equals(msg)).toBe(true);
    const want = FLAG_HAS_AD_TAG | FLAG_MAGIC | FLAG_EXTMODE2 | FLAG_INTERMEDIATE | FLAG_PAD | FLAG_NOT_ENCRYPTED;
    expect(req.flags >>> 0).toBe(want >>> 0);
    expect(got.readUInt32LE(0)).toBe(4 + msg.length);
    expect(got.subarray(4, 8).toString()).toBe('ANS:');
    expect(got.subarray(8).equals(msg)).toBe(true);
    expect(a.middleProxyStatus().state).toBe('connected');
    expect(a.meTotal).toBe(1);
    expect(fs.existsSync(path.join(a.me!['dir' as never] as string, 'proxy-multi.conf'))).toBe(true);
  });

  it('falls back to the direct DC when the middle proxy is down (and logs it)', async () => {
    const { a, userSecret, logs } = setup({ tag: AD_TAG, meTarget: deadPort });
    expect(await a.me!.refresh()).toBe(true);
    await a.sync([{ id: 6, username: 'v', creds: { mtSecret: userSecret }, allowedProtocols: ['mtproto'], canConnect: true } as any]);
    const port = await front(a);
    const frame = Buffer.alloc(12);
    frame.writeUInt32LE(8, 0);
    const n = dcGot.length;
    const got = await clientRoundTrip(port, userSecret, TAG_INTERMEDIATE, frame, 12);
    expect(got.subarray(4).toString()).toBe('DIRECTOK');
    expect(Buffer.concat(dcGot.slice(n)).equals(frame)).toBe(true);
    expect(a.meFallbacks).toBe(1);
    expect(a.middleProxyStatus().state).toBe('fallback_direct');
    expect(logs.some((l) => /falling back to direct DC/.test(l))).toBe(true);
  });

  it('uses the cached config when the fetch fails', async () => {
    const { a, dir } = setup({ tag: AD_TAG, meTarget: mePort });
    expect(await a.me!.refresh()).toBe(true);
    const b = new MtprotoAdapter({ enabled: () => true, dcs: () => ({}), connectTimeoutMs: () => 1000, probeSecret: () => newSecret(), deviceLimit: () => 0, log: () => undefined, testResult: () => null, adTag: () => AD_TAG, meDir: dir, meUrls: { secret: 'http://127.0.0.1:1/x', config: 'http://127.0.0.1:1/y' } });
    expect(b.me!.ready).toBe(true);
    expect(await b.me!.refresh()).toBe(false);
    expect(b.me!.ready).toBe(true);
    expect(b.middleProxyStatus().configError).toBeTruthy();
  });

  it('empty tag: no middle proxy is used, traffic goes direct', async () => {
    const { a, userSecret } = setup({ tag: '', meTarget: mePort });
    expect(await a.me!.refresh()).toBe(true); // even with a ready config
    await a.sync([{ id: 7, username: 'w', creds: { mtSecret: userSecret }, allowedProtocols: ['mtproto'], canConnect: true } as any]);
    const port = await front(a);
    const conns = meSeen.conns;
    const frame = Buffer.alloc(12);
    frame.writeUInt32LE(8, 0);
    const got = await clientRoundTrip(port, userSecret, TAG_PADDED, frame, 12);
    expect(got.subarray(4).toString()).toBe('DIRECTOK');
    expect(meSeen.conns).toBe(conns);
    expect(a.middleProxyStatus().state).toBe('off');
    expect(a.meFallbacks).toBe(0);
  });
});
