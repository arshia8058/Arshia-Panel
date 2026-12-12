import { describe, expect, it } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { MtprotoAdapter } from '../../src/adapters/mtproto/service.js';
import { openClientHandshake, newSecret } from '../../src/adapters/mtproto/obfs.js';
import { mtprotoProbe } from '../../src/adapters/mtproto/client.js';

/**
 * End-to-end test of the MTProto proxy without Telegram: a fake DC speaks the same obfuscated2
 * transport and answers `req_pq_multi` with a `resPQ`. This proves the panel's proxy path
 * (secret lookup → device limit → DC handshake → relay both ways) independently of whether the
 * host can reach Telegram's real DCs (a sandbox / filtering issue, not a panel one).
 */
function fakeDc(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      let hs: ReturnType<typeof openClientHandshake> = null;
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!hs) {
          if (buf.length < 64) return;
          hs = openClientHandshake(buf.subarray(0, 64), null as unknown as Buffer);
          if (!hs) return sock.destroy();
          buf = buf.subarray(64);
        }
        const plain = hs.dec.update(buf);
        buf = Buffer.alloc(0);
        if (plain.length < 44) return;
        const reqLen = plain.readUInt32LE(0) & 0x7fffffff;
        if (plain.length < 4 + reqLen) return;
        const nonce = plain.subarray(4 + 24, 4 + 40);
        // resPQ#05162463 nonce:int128 server_nonce:int128 pq:bytes(8) fingerprints:vector<long>(0)
        const body = Buffer.alloc(72);
        body.writeBigUInt64LE(0n, 0); // auth_key_id
        body.writeBigUInt64LE((BigInt(Math.floor(Date.now() / 1000)) << 32n) | 1n, 8); // message_id
        body.writeUInt32LE(52, 16); // message length (after this field)
        body.writeUInt32LE(0x05162463, 20); // resPQ
        nonce.copy(body, 24);
        crypto.randomBytes(16).copy(body, 40); // server_nonce
        Buffer.from('000000089999999999999999', 'hex').copy(body, 56); // pq
        body.writeUInt32LE(0, 68); // empty fingerprint vector
        const frame = Buffer.alloc(4);
        frame.writeUInt32LE(body.length, 0);
        sock.write(hs.enc.update(Buffer.concat([frame, body])));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() }));
  });
}

describe('MTProto proxy end-to-end (fake DC, real obfuscated2)', () => {
  it('accepts a user secret and relays req_pq → resPQ both ways', async () => {
    const dc = await fakeDc();
    const userSecret = newSecret();
    const probeSecret = newSecret();
    const adapter = new MtprotoAdapter({
      enabled: () => true,
      dcs: () => ({ '2': '127.0.0.1' }),
      connectTimeoutMs: () => 5000,
      probeSecret: () => probeSecret,
      deviceLimit: () => 0,
      log: () => undefined,
      testResult: () => null,
      connectDc: (_host, _port, timeoutMs) => net.connect({ host: '127.0.0.1', port: dc.port, timeout: timeoutMs })
    });
    await adapter.sync([{ id: 7, username: 'mt', creds: { uuid: crypto.randomUUID(), password: 'x', mtSecret: userSecret }, allowedProtocols: ['mtproto'], canConnect: true }]);
    const front = net.createServer((sock) => {
      let head = Buffer.alloc(0);
      const onData = (d: Buffer) => {
        head = Buffer.concat([head, d]);
        if (head.length >= 64) {
          sock.off('data', onData);
          adapter.handle(sock, head);
        }
      };
      sock.on('data', onData);
    });
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', () => r()));
    const frontPort = (front.address() as net.AddressInfo).port;
    try {
      const ok = await mtprotoProbe('127.0.0.1', frontPort, userSecret, 2, 5000);
      expect(ok.ok).toBe(true);
      expect(ok.serverNonceHex).toHaveLength(32);
      expect(adapter.totalConnections).toBe(1);
      // a wrong secret is not relayed at all
      const bad = await mtprotoProbe('127.0.0.1', frontPort, newSecret(), 2, 3000);
      expect(bad.ok).toBe(false);
      expect(adapter.rejected).toBe(1);
    } finally {
      front.close();
      dc.close();
      await adapter.stop();
    }
  }, 20000);
});
