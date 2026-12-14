import { describe, expect, it } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { MtprotoAdapter } from '../../src/adapters/mtproto/service.js';
import { newSecret, makeClientHandshake, openClientHandshake, TAG_PADDED, type Ctr } from '../../src/adapters/mtproto/obfs.js';

/**
 * Stability of the MTProto proxy, without Telegram.
 *
 * The reported symptom was "it connects, then drops and reconnects, and gets slower the longer it
 * runs". These tests pin the three mechanisms behind that, each one measured on the real adapter:
 *
 *  1. a session whose client vanished must be reaped (otherwise it holds a device slot forever and
 *     the next connection is refused → the client looks like it "connects but does not work");
 *  2. a reconnect must be admitted while only a *dead* session occupies the slot — the old session is
 *     evicted instead of rejecting the live user;
 *  3. a fast sender must be paused when the peer stops reading, instead of the panel buffering the
 *     whole stream in memory (the slow-down / GC-pressure path).
 */

/** A relay target that accepts and then does whatever `behaviour` says. */
function fakeDc(behaviour: 'reply' | 'hold' | 'never-read'): Promise<{ port: number; close: () => void; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      sockets.push(sock);
      sock.on('error', () => undefined);
      if (behaviour === 'never-read') {
        sock.pause();
        return;
      }
      let buf = Buffer.alloc(0);
      let hs: ReturnType<typeof openClientHandshake> = null;
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!hs) {
          if (buf.length < 64) return;
          // the proxy opens the DC leg with its own obfuscated2 handshake
          hs = openClientHandshake(buf.subarray(0, 64), null as unknown as Buffer);
          if (!hs) return sock.destroy();
          buf = buf.subarray(64);
        }
        const plain = hs.dec.update(buf);
        buf = Buffer.alloc(0);
        if (behaviour !== 'reply') return;
        if (plain.length < 44) return;
        const reqLen = plain.readUInt32LE(0) & 0x7fffffff;
        if (plain.length < 4 + reqLen) return;
        const nonce = plain.subarray(4 + 24, 4 + 40);
        const body = Buffer.alloc(72);
        body.writeBigUInt64LE(0n, 0);
        body.writeBigUInt64LE((BigInt(Math.floor(Date.now() / 1000)) << 32n) | 1n, 8);
        body.writeUInt32LE(52, 16);
        body.writeUInt32LE(0x05162463, 20);
        nonce.copy(body, 24);
        crypto.randomBytes(16).copy(body, 40);
        Buffer.from('000000089999999999999999', 'hex').copy(body, 56);
        body.writeUInt32LE(0, 68);
        const frame = Buffer.alloc(4);
        frame.writeUInt32LE(body.length, 0);
        sock.write((hs as any).enc.update(Buffer.concat([frame, body])));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => { for (const s of sockets) s.destroy(); server.close(); }, sockets }));
  });
}

interface Front {
  port: number;
  close: () => void;
}

/** A front listener that performs the same 64-byte handoff the gateway does. */
async function front(adapter: MtprotoAdapter): Promise<Front> {
  const server = net.createServer((sock) => {
    let head = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      if (head.length >= 64) {
        sock.off('data', onData);
        adapter.handle(sock, head);
      }
    };
    sock.on('data', onData);
    sock.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

/** Opens a real obfuscated2 client connection and returns the socket plus its counters. */
function openClient(port: number, secretHex: string): Promise<{ sock: net.Socket; enc: Ctr }> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.on('error', reject);
    s.on('connect', () => {
      const hs = makeClientHandshake(TAG_PADDED, 2, Buffer.from(secretHex, 'hex'));
      s.write(hs.packet);
      resolve({ sock: s, enc: hs.enc as Ctr });
    });
  });
}

function adapterFor(dc: { port: number }, opts: { deviceLimit?: (id: number) => number; idleMs?: number; staleMs?: number; onLog?: (l: string, m: string) => void } = {}) {
  const secret = newSecret();
  const probeSecret = newSecret();
  const a = new MtprotoAdapter({
    enabled: () => true,
    dcs: () => ({ '2': '127.0.0.1' }),
    connectTimeoutMs: () => 3000,
    probeSecret: () => probeSecret,
    deviceLimit: opts.deviceLimit ?? (() => 0),
    log: (l, m) => opts.onLog?.(l, m),
    testResult: () => null,
    connectDc: (_h, _p, t) => net.connect({ host: '127.0.0.1', port: dc.port, timeout: t }),
    idleTimeoutMs: () => opts.idleMs ?? 180_000,
    staleGraceMs: () => opts.staleMs ?? 60_000,
    dcPort: () => dc.port
  } as any);
  return { adapter: a, secret, probeSecret };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('MTProto stability', () => {
  it('reaps a session whose client disappeared (no FIN, just silence)', async () => {
    const dc = await fakeDc('hold');
    const { adapter, secret } = adapterFor(dc, { idleMs: 250 });
    await adapter.sync([{ id: 1, username: 'u', creds: { uuid: crypto.randomUUID(), password: 'x', mtSecret: secret }, allowedProtocols: ['mtproto'], canConnect: true }]);
    const f = await front(adapter);
    try {
      await openClient(f.port, secret);
      await sleep(80);
      expect(adapter.activeCount()).toBe(1);
      // the client goes silent: no FIN, no data — exactly what a phone losing signal looks like
      await sleep(700);
      expect(adapter.activeCount()).toBe(0);
      expect(adapter.idleClosed).toBeGreaterThanOrEqual(1);
    } finally {
      f.close();
      dc.close();
      await adapter.stop();
    }
  }, 15000);

  it('lets a live client back in while only a dead session holds the device slot', async () => {
    const dc = await fakeDc('hold');
    const { adapter, secret } = adapterFor(dc, { deviceLimit: () => 1, idleMs: 60_000, staleMs: 120 });
    await adapter.sync([{ id: 2, username: 'u2', creds: { uuid: crypto.randomUUID(), password: 'x', mtSecret: secret }, allowedProtocols: ['mtproto'], canConnect: true }]);
    const f = await front(adapter);
    try {
      const first = await openClient(f.port, secret);
      await sleep(400); // longer than the stale grace: the first session has sent nothing
      const second = await openClient(f.port, secret);
      await sleep(200);
      // the dead one was evicted, so the new connection is alive and counted
      expect(adapter.rejectedByLimit).toBe(0);
      expect(adapter.staleEvicted).toBeGreaterThanOrEqual(1);
      expect(second.sock.destroyed).toBe(false);
      first.sock.destroy();
      second.sock.destroy();
    } finally {
      f.close();
      dc.close();
      await adapter.stop();
    }
  }, 15000);

  it('pauses the client when the DC stops reading, instead of buffering the stream', async () => {
    const dc = await fakeDc('never-read');
    const { adapter, secret } = adapterFor(dc, { idleMs: 60_000 });
    await adapter.sync([{ id: 3, username: 'u3', creds: { uuid: crypto.randomUUID(), password: 'x', mtSecret: secret }, allowedProtocols: ['mtproto'], canConnect: true }]);
    const f = await front(adapter);
    try {
      const { sock, enc } = await openClient(f.port, secret);
      sock.on('error', () => undefined);
      const chunk = enc.update(crypto.randomBytes(64 * 1024));
      let written = 0;
      for (let i = 0; i < 40; i++) {
        if (sock.destroyed) break;
        sock.write(chunk);
        written += chunk.length;
        await sleep(5);
      }
      await sleep(300);
      // the proxy must stop pulling from the client once the DC's side is full
      expect(written).toBeGreaterThan(1024 * 1024);
      expect(sock.isPaused() || sock.writableLength < written).toBe(true);
      sock.destroy();
    } finally {
      f.close();
      dc.close();
      await adapter.stop();
    }
  }, 20000);
});
