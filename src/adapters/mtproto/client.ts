import net from 'node:net';
import crypto from 'node:crypto';
import { makeClientHandshake, TAG_PADDED, type Ctr } from "./obfs.js";

/**
 * Real end-to-end MTProto check: connects to the proxy with a "dd" secret, sends an unencrypted
 * `req_pq_multi` and waits for Telegram's `resPQ` answer (proves the proxy relays to a real Telegram DC).
 */
export function mtprotoProbe(host: string, port: number, secretHex: string, dc = 2, timeoutMs = 15000): Promise<{ ok: boolean; ms: number; error?: string; serverNonceHex?: string }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const secret = Buffer.from(secretHex.replace(/^dd/, '').slice(0, 32), 'hex');
    const s = net.connect({ host, port });
    try { (s as any).setKeepAlive(true, 60_000, 30_000, 3); } catch { try { (s as any).setKeepAlive(true, 60_000); } catch { /* best-effort */ } }
    const nonce = crypto.randomBytes(16);
    let enc: Ctr, dec: Ctr;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => finish(false, 'timeout waiting for resPQ'), timeoutMs);
    function finish(ok: boolean, error?: string, serverNonceHex?: string) {
      clearTimeout(timer);
      s.destroy();
      resolve({ ok, ms: Date.now() - t0, error, serverNonceHex });
    }
    s.on('error', (e) => finish(false, e.message));
    s.on('close', () => finish(false, 'connection closed by proxy'));
    s.on('connect', () => {
      const hs = makeClientHandshake(TAG_PADDED, dc, secret);
      enc = hs.enc as Ctr;
      dec = hs.dec as Ctr;
      const msg = Buffer.alloc(40);
      // auth_key_id = 0 (8), message_id (8), length (4), req_pq_multi#be7e8ef1 nonce:int128
      const msgId = (BigInt(Math.floor(Date.now() / 1000)) << 32n) | (BigInt(crypto.randomInt(0, 2 ** 30)) << 2n);
      msg.writeBigUInt64LE(msgId, 8);
      msg.writeUInt32LE(20, 16);
      msg.writeUInt32LE(0xbe7e8ef1, 20);
      nonce.copy(msg, 24);
      const pad = crypto.randomBytes(crypto.randomInt(0, 16));
      const frame = Buffer.alloc(4);
      frame.writeUInt32LE(msg.length + pad.length, 0);
      s.write(Buffer.concat([hs.packet, enc.update(Buffer.concat([frame, msg, pad]))]));
    });
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, dec.update(d)]);
      if (buf.length < 4) return;
      const len = buf.readUInt32LE(0) & 0x7fffffff;
      if (buf.length < 4 + len) return;
      const p = buf.subarray(4, 4 + len);
      if (len < 40) return finish(false, `unexpected answer (${len} bytes)`);
      const ctor = p.readUInt32LE(20);
      if (ctor !== 0x05162463) return finish(false, `unexpected constructor 0x${ctor.toString(16)}`);
      if (!p.subarray(24, 40).equals(nonce)) return finish(false, 'nonce mismatch');
      finish(true, undefined, p.subarray(40, 56).toString('hex'));
    });
  });
}
