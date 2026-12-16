import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SudokuService } from '../../src/services/sudoku.js';

/**
 * The link cache must remove the per-request binary spawn of v1.18.7 without ever serving a link for
 * another host, another key or a blocked account. A tiny fake core prints a unique link per run and
 * counts its invocations, so both halves (memoisation *and* invalidation) are measurable here — no
 * real core process is started and nothing listens on a port.
 */

const USER_KEY = 'a'.repeat(64);
const MASTER_PUBLIC = 'c'.repeat(64);

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-cache-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'sudoku'), { recursive: true });
  const counter = path.join(dir, 'runs.txt');
  fs.writeFileSync(counter, '');
  const fake = path.join(binDir, 'sudoku');
  fs.writeFileSync(
    fake,
    `#!/bin/sh\nprintf 'run\\n' >> '${counter}'\necho "Short link for user: sudoku://$(wc -l < '${counter}' | tr -d ' ')"\n`
  );
  fs.chmodSync(fake, 0o755);
  const users = [{ id: 'u1', alias: 'alice', key: USER_KEY, bandwidth: [0, 0], data: 0, blocked: false, createdAt: 1, expiresAt: 0 }];
  fs.writeFileSync(path.join(dir, 'sudoku', 'users.json'), JSON.stringify(users));
  const state: Record<string, string> = { 'sudoku.masterPublicKey': MASTER_PUBLIC, 'sudoku.masterPrivateKey': 'd'.repeat(64) };
  const settings = {
    getState: (k: string) => state[k] ?? null,
    setState: (k: string, v: string) => { state[k] = v; },
    get: () => ({})
  } as any;
  // Same shape as SecretBox: v1:<iv>:<tag>:<ciphertext> (four colon-separated parts).
  const box = {
    encrypt: (v: string) => (v.startsWith('v1:') ? v : `v1:x:y:${v}`),
    decrypt: (v: string) => (v.startsWith('v1:') ? v.slice(v.lastIndexOf(':') + 1) : v)
  } as any;
  const svc = new SudokuService(dir, settings, box, { event: () => undefined } as any);
  const runs = () => fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
  return { svc, runs, dir };
}

describe('Sudoku user-link cache', () => {
  it('mints once for repeated calls with the same user, host and key', () => {
    const { svc, runs } = makeService();
    const a = svc.exportUserLink('u1', 'vpn.example.com:8388');
    const b = svc.exportUserLink('u1', 'vpn.example.com:8388');
    expect(a).toMatch(/^sudoku:\/\//);
    expect(b).toBe(a);
    expect(runs()).toBe(1);
  });

  it('mints again when the advertised endpoint changes', () => {
    const { svc, runs } = makeService();
    const a = svc.exportUserLink('u1', 'vpn.example.com:8388');
    const b = svc.exportUserLink('u1', 'other.example.com:8388');
    expect(b).not.toBe(a);
    expect(runs()).toBe(2);
  });

  it('drops cached links when the user record is written (key rotation, block)', async () => {
    const { svc, runs } = makeService();
    const before = svc.exportUserLink('u1', 'vpn.example.com:8388');
    expect(runs()).toBe(1);
    await svc.updateUser('u1', { alias: 'alice-renamed' });
    const after = svc.exportUserLink('u1', 'vpn.example.com:8388');
    expect(after).not.toBe(before);
    expect(runs()).toBe(2);
  });

  it('refuses a blocked user before the cache can answer', async () => {
    const { svc, runs } = makeService();
    svc.exportUserLink('u1', 'vpn.example.com:8388');
    await svc.updateUser('u1', { blocked: true });
    expect(() => svc.exportUserLink('u1', 'vpn.example.com:8388')).toThrow(/blocked/);
    expect(runs()).toBe(1);
  });

  it('treats a port change as a different endpoint', () => {
    const { svc, runs } = makeService();
    const a = svc.exportUserLink('u1', 'vpn.example.com:8388');
    svc.setPort(9443);
    const b = svc.exportUserLink('u1', 'vpn.example.com:8388');
    expect(runs()).toBe(2);
    // the host part is unchanged; only the port the link is minted for differs
    expect(b).not.toBe(a);
  });
});
