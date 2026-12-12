import { describe, expect, it } from 'vitest';
import { normalizeMtSecret, withTelegramProxy } from '../../src/modules/users/service.js';

// Pure-function tests for the Telegram (MTProto) proxy block of the create/edit user form.
// No panel, gateway or proxy process is started here.

describe('normalizeMtSecret', () => {
  const hex32 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

  it('accepts a bare 16-byte secret in 32 hex characters', () => {
    expect(normalizeMtSecret(hex32)).toBe(hex32);
  });

  it('accepts the dd-prefixed form clients use and strips the prefix', () => {
    expect(normalizeMtSecret(`dd${hex32}`)).toBe(hex32);
    expect(normalizeMtSecret(`DD${hex32.toUpperCase()}`)).toBe(hex32);
  });

  it('lowercases and trims what an admin pastes', () => {
    expect(normalizeMtSecret(`  ${hex32.toUpperCase()}  `)).toBe(hex32);
  });

  it('rejects secrets that are not 16 bytes', () => {
    expect(normalizeMtSecret('abc')).toBeNull();
    expect(normalizeMtSecret(hex32.slice(0, 31))).toBeNull();
    expect(normalizeMtSecret(`${hex32}00`)).toBeNull();
    expect(normalizeMtSecret('zz'.repeat(16))).toBeNull();
    expect(normalizeMtSecret('')).toBeNull();
    expect(normalizeMtSecret(null)).toBeNull();
    expect(normalizeMtSecret(undefined)).toBeNull();
  });

  it('does not strip dd from a bare secret that happens to start with dd', () => {
    // 32 chars starting with dd is a valid secret on its own, not a prefix
    const startsWithDd = 'dd112233445566778899001122334455';
    expect(startsWithDd).toHaveLength(32);
    expect(normalizeMtSecret(startsWithDd)).toBe(startsWithDd);
  });
});

describe('withTelegramProxy', () => {
  it('leaves the list untouched when the form did not send the block', () => {
    expect(withTelegramProxy(['vless', 'vmess'])).toEqual(['vless', 'vmess']);
    expect(withTelegramProxy(['vless'], null)).toEqual(['vless']);
  });

  it('adds mtproto when enabled, keeping the other protocols and their order', () => {
    expect(withTelegramProxy(['vless', 'vmess'], { enabled: true })).toEqual(['vless', 'vmess', 'mtproto']);
  });

  it('removes mtproto when disabled', () => {
    expect(withTelegramProxy(['vless', 'mtproto', 'vmess'], { enabled: false })).toEqual(['vless', 'vmess']);
  });

  it('is idempotent for both directions', () => {
    const once = withTelegramProxy(['vless'], { enabled: true });
    expect(withTelegramProxy(once, { enabled: true })).toEqual(once);
    expect(withTelegramProxy(['vless'], { enabled: false })).toEqual(['vless']);
  });

  it('never mutates the array it is given', () => {
    const src = ['vless'];
    withTelegramProxy(src, { enabled: true });
    expect(src).toEqual(['vless']);
  });
});
