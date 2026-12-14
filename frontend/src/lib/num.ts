/**
 * Number-entry helpers.
 *
 * The panel is used with Persian keyboards, which send Persian (۰-۹, U+06F0..U+06F9) or Arabic-Indic
 * (٠-٩, U+0660..U+0669) digits and «٫» as the decimal separator. `<input type="number">` silently drops
 * every one of those characters, so a typed «۱۰» left the field at 0 and looked like the value would
 * not save. Everything numeric in the UI goes through this normaliser instead.
 */

const DIGIT_MAP: Record<string, string> = {};
for (let i = 0; i <= 9; i++) {
  DIGIT_MAP[String.fromCharCode(0x06f0 + i)] = String(i); // Persian
  DIGIT_MAP[String.fromCharCode(0x0660 + i)] = String(i); // Arabic-Indic
}

/** Arabic thousands separator (U+066C) and the ASCII comma are grouping marks, never decimals. */
const THOUSANDS = new Set(['٬', ',']);

/**
 * Returns ASCII digits with at most one decimal point and an optional leading minus.
 * Persian/Arabic digits are mapped, «٫» becomes '.', grouping commas are dropped.
 */
export function normaliseNumberText(raw: string): string {
  let out = '';
  let dot = false;
  for (const ch of raw) {
    if (DIGIT_MAP[ch] !== undefined) out += DIGIT_MAP[ch];
    else if (ch >= '0' && ch <= '9') out += ch;
    else if (THOUSANDS.has(ch)) continue;
    else if ((ch === '.' || ch === '٫' || ch === '،') && !dot) {
      out += '.';
      dot = true;
    } else if ((ch === '-' || ch === '−') && out === '') out += '-';
  }
  return out;
}

/** A typed string as a number, or null when it is empty / just a sign. */
export function parseNumberText(raw: string): number | null {
  const t = raw.trim();
  if (t === '' || t === '-' || t === '.') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
