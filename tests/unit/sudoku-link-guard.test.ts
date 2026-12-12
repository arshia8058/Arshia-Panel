import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SudokuService, assertUserLinkKey } from '../../src/services/sudoku.js';

// Link guards for the Sudoku integration. No binary is executed: the guard runs before any spawn,
// and the positive path only reaches the "not installed" check.

const PRIVATE_64 = 'a'.repeat(64); // 32-byte private key (valid client key)
const PRIVATE_128 = 'b'.repeat(128); // 64-byte private key (what -keygen -more prints)
const MASTER_PUBLIC = 'c'.repeat(64); // server config key: public, never a client key

function makeService(state: Record<string, string>, users: any[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-link-'));
  fs.mkdirSync(path.join(dir, 'sudoku'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sudoku', 'users.json'), JSON.stringify(users));
  const settings = {
    getState: (k: string) => state[k] ?? null,
    setState: (k: string, v: string) => { state[k] = v; },
    get: () => ({})
  } as any;
  const box = { encrypt: (v: string) => v, decrypt: (v: string) => v } as any;
  return new SudokuService(dir, settings, box, { event: () => {} } as any);
}

const userRow = (key: string) => [{ id: 'u1', alias: 'alice', key, bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }];

describe('assertUserLinkKey', () => {
  it('accepts a real private key (32 or 64 bytes)', () => {
    expect(() => assertUserLinkKey(PRIVATE_64, MASTER_PUBLIC)).not.toThrow();
    expect(() => assertUserLinkKey(PRIVATE_128, MASTER_PUBLIC)).not.toThrow();
  });

  it('refuses the master public key', () => {
    expect(() => assertUserLinkKey(MASTER_PUBLIC, MASTER_PUBLIC)).toThrow(/master public key/);
  });

  it('refuses anything that is not a hex private key', () => {
    expect(() => assertUserLinkKey('1234', null)).toThrow(/not a hex private key/);
    expect(() => assertUserLinkKey('z'.repeat(128), null)).toThrow(/not a hex private key/);
    expect(() => assertUserLinkKey('', null)).toThrow(/not a hex private key/);
  });

  it('does not compare against a missing master key', () => {
    expect(() => assertUserLinkKey(PRIVATE_128, null)).not.toThrow();
  });
});

describe('SudokuService link export', () => {
  it('refuses a user whose stored key is the master public key', () => {
    const s = makeService({ 'sudoku.masterPublicKey': MASTER_PUBLIC }, userRow(MASTER_PUBLIC));
    expect(() => s.exportUserLink('u1', 'panel.example.com:8388')).toThrow(/master public key/);
  });

  it('refuses a stored key that is not a private key', () => {
    const s = makeService({}, userRow('deadbeef'));
    expect(() => s.exportUserLink('u1', 'panel.example.com:8388')).toThrow(/not a hex private key/);
  });

  it('passes the guard for a real user key and then stops at "not installed"', () => {
    // no binary in this sandbox: the guard must let a valid key through to the next check
    const s = makeService({ 'sudoku.masterPublicKey': MASTER_PUBLIC }, userRow(PRIVATE_128));
    expect(() => s.exportUserLink('u1', 'panel.example.com:8388')).toThrow(/not installed/);
  });

  it('refuses a blocked user before building a link', () => {
    const blocked = [{ ...userRow(PRIVATE_128)[0], blocked: true }];
    const s = makeService({}, blocked);
    expect(() => s.exportUserLink('u1', 'panel.example.com:8388')).toThrow(/blocked/);
  });

  it('refuses an expired user before building a link', () => {
    const expired = [{ ...userRow(PRIVATE_128)[0], expiresAt: Date.now() - 1000 }];
    const s = makeService({}, expired);
    expect(() => s.exportUserLink('u1', 'panel.example.com:8388')).toThrow(/expired/);
  });

  it('refuses to build a server-level link at all', async () => {
    const s = makeService({}, []);
    await expect(s.exportLink('panel.example.com:8388')).rejects.toThrow(/master public key/);
  });
});
