import { describe, expect, it } from 'vitest';
import { normaliseNumberText, parseNumberText } from '../../frontend/src/lib/num.js';

/**
 * The bug these tests lock down: `<input type="number">` drops Persian/Arabic-Indic digits, so an
 * operator typing «۱۰» on a Persian keyboard saw the quota stay at 0. The normaliser is the fix's
 * core and is pure, so it is tested directly.
 */
describe('number entry normalisation', () => {
  it('maps Persian digits to ASCII (the operator case: «۱۰» means 10)', () => {
    expect(normaliseNumberText('۱۰')).toBe('10');
    expect(normaliseNumberText('۲۵')).toBe('25');
    expect(parseNumberText(normaliseNumberText('۱۰'))).toBe(10);
  });

  it('maps Arabic-Indic digits too', () => {
    expect(normaliseNumberText('١٠')).toBe('10');
  });

  it('keeps ASCII digits untouched', () => {
    expect(normaliseNumberText('10')).toBe('10');
    expect(normaliseNumberText('0.5')).toBe('0.5');
  });

  it('accepts the Persian decimal separator', () => {
    expect(normaliseNumberText('۱۰٫۵')).toBe('10.5');
    expect(parseNumberText(normaliseNumberText('۱۰٫۵'))).toBe(10.5);
  });

  it('drops grouping separators instead of turning them into decimals', () => {
    expect(normaliseNumberText('1,024')).toBe('1024');
    expect(normaliseNumberText('۱٬۰۲۴')).toBe('1024');
  });

  it('keeps a single decimal point and a leading minus', () => {
    expect(normaliseNumberText('1.2.3')).toBe('1.23');
    expect(normaliseNumberText('-5')).toBe('-5');
    expect(normaliseNumberText('5-')).toBe('5');
  });

  it('drops letters, spaces and other junk', () => {
    expect(normaliseNumberText('1e5')).toBe('15');
    expect(normaliseNumberText('  ')).toBe('');
    expect(normaliseNumberText('GiB')).toBe('');
  });

  it('treats an empty field or a lone sign as no value', () => {
    expect(parseNumberText('')).toBeNull();
    expect(parseNumberText('-')).toBeNull();
    expect(parseNumberText('.')).toBeNull();
    expect(parseNumberText('10')).toBe(10);
  });

  it('a full Persian-typed quota round-trips to the same bytes the backend stores', () => {
    // «۱۰» GiB must become exactly 10 * 1024^3 bytes, the value the create route writes
    const gb = parseNumberText(normaliseNumberText('۱۰'));
    expect(Math.round((gb as number) * 1024 ** 3)).toBe(10_737_418_240);
  });
});
