import QRCode from 'qrcode';

/**
 * Error-correction levels to try, strongest first. A long config link can exceed the capacity at level M
 * while still fitting at L, so the panel steps down instead of failing on a link it could have encoded.
 */
const LEVELS = ['M', 'L'] as const;

/** The QR library reports capacity overflow as a plain Error with this wording. */
export function isQrCapacityError(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e);
  return /too big to be stored|code length overflow|too long to fit|data too long/i.test(m);
}

/**
 * Encode `text` as an SVG QR code, or `null` when the text simply does not fit in a QR code.
 *
 * A config link or a subscription URL can be longer than any QR can hold. That is a property of the
 * input, not a server fault: returning null lets the caller answer with a clear 4xx (or skip the
 * decorative QR) instead of letting the library's exception turn the request into a bare 500.
 */
export async function qrSvgOrNull(text: string): Promise<string | null> {
  for (const errorCorrectionLevel of LEVELS) {
    try {
      return await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel });
    } catch (e) {
      if (!isQrCapacityError(e)) throw e;
    }
  }
  return null;
}