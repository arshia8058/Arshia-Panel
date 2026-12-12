import crypto from 'node:crypto';

/** MTProto transport tags (bytes 56..60 of the decrypted obfuscated2 header). */
export const TAG_ABRIDGED = 0xefefefef;
export const TAG_INTERMEDIATE = 0xeeeeeeee;
export const TAG_PADDED = 0xdddddddd;
const VALID_TAGS = new Set([TAG_ABRIDGED, TAG_INTERMEDIATE, TAG_PADDED]);

export type Ctr = crypto.Cipher | crypto.Decipher;
const ctr = (key: Buffer, iv: Buffer): Ctr => crypto.createCipheriv('aes-256-ctr', key, iv);

function keyFor(material: Buffer, secret: Buffer | null): Buffer {
  return secret ? crypto.createHash('sha256').update(Buffer.concat([material, secret])).digest() : Buffer.from(material);
}

/** Ciphers for one side of an obfuscated2 connection, from the 64-byte header. */
export function deriveCiphers(header: Buffer, secret: Buffer | null): { fwd: Ctr; back: Ctr } {
  const fwdKey = keyFor(header.subarray(8, 40), secret);
  const fwdIv = header.subarray(40, 56);
  const rev = Buffer.from(header.subarray(8, 56)).reverse();
  const backKey = keyFor(rev.subarray(0, 32), secret);
  const backIv = rev.subarray(32, 48);
  return { fwd: ctr(fwdKey, Buffer.from(fwdIv)), back: ctr(backKey, Buffer.from(backIv)) };
}

export interface ParsedHandshake {
  tag: number;
  dc: number;
  /** decrypts client → proxy (already advanced past the 64-byte header) */
  dec: Ctr;
  /** encrypts proxy → client */
  enc: Ctr;
}

/** Server side: try to open a client's 64-byte header with `secret` (16 bytes). */
export function openClientHandshake(header: Buffer, secret: Buffer): ParsedHandshake | null {
  if (header.length < 64) return null;
  const { fwd, back } = deriveCiphers(header.subarray(0, 64), secret);
  const plain = fwd.update(header.subarray(0, 64));
  const tag = plain.readUInt32LE(56);
  if (!VALID_TAGS.has(tag)) return null;
  return { tag, dc: plain.readInt16LE(60), dec: fwd, enc: back };
}

const FORBIDDEN_STARTS = [0x44414548 /* HEAD */, 0x54534f50 /* POST */, 0x20544547 /* GET  */, 0x4954504f /* OPTI */, 0xeeeeeeee, 0xdddddddd, 0x02010316];

/** Client side: build a header for `tag`/`dc` (secret null = direct connection to a Telegram DC). */
export function makeClientHandshake(tag: number, dc: number, secret: Buffer | null): { packet: Buffer; enc: Ctr; dec: Ctr } {
  let rnd: Buffer;
  for (;;) {
    rnd = crypto.randomBytes(64);
    if (rnd[0] === 0xef) continue;
    if (FORBIDDEN_STARTS.includes(rnd.readUInt32LE(0))) continue;
    if (rnd.readUInt32LE(4) === 0) continue;
    break;
  }
  rnd.writeUInt32LE(tag >>> 0, 56);
  rnd.writeInt16LE(dc, 60);
  const { fwd, back } = deriveCiphers(rnd, secret);
  const encrypted = fwd.update(rnd);
  const packet = Buffer.concat([rnd.subarray(0, 56), encrypted.subarray(56, 64)]);
  return { packet, enc: fwd, dec: back };
}

export function newSecret(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Bytes that make a stream look like HTTP (used by the single-port gateway). */
export function looksLikeHttp(b: Buffer): boolean {
  if (b.length < 4) return false;
  const s = b.subarray(0, 8).toString('latin1');
  return /^(GET|POST|PUT|HEAD|DELETE|OPTIONS|PATCH|CONNECT|TRACE|PRI) /.test(s) || /^(GET|PUT|POS|HEA|DEL|OPT|PAT|CON|TRA|PRI)/.test(s.slice(0, 3)) && b.length < 8;
}
