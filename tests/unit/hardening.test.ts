import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRawDatabase, loadNodeSqlite, hardenDataFiles } from '../../src/db/driver.js';
import { downloadAsset, type ReleaseAsset } from '../../src/update/github.js';

const hasChmod = process.platform !== 'win32';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-hardening-'));
}

describe('data files are owner-only', () => {
  it.skipIf(!hasChmod)('turns an existing 0644 database owner-only on open', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'arshia-panel.db');
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);

    const db = await openRawDatabase(file, { driver: 'sqljs' });
    db.close();

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!hasChmod)('creates a fresh database owner-only', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'arshia-panel.db');
    const db = await openRawDatabase(file, { driver: 'sqljs' });
    db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);');
    db.flush();
    db.close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.runIf(hasChmod && !!loadNodeSqlite())('keeps the node:sqlite driver owner-only too (db, -wal, -shm)', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'arshia-panel.db');
    const db = await openRawDatabase(file, { driver: 'node' });
    db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);');
    db.flush?.();
    hardenDataFiles(file);
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      if (fs.existsSync(f)) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('release downloads are authenticated', () => {
  const asset = (digest: string | null): ReleaseAsset => ({
    name: 'Arshia-Panel-v1.0.0.zip',
    size: 0,
    apiUrl: 'https://api.github.com/repos/o/r/releases/assets/1',
    browserUrl: 'https://example.invalid/pkg.zip',
    digest
  });

  const fetchReturning = (body: Uint8Array): typeof fetch =>
    (async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } })) as unknown as typeof fetch;

  it('refuses a release asset that GitHub gave no digest for', async () => {
    const bytes = new TextEncoder().encode('pretend-zip');
    await expect(
      downloadAsset({ repo: 'o/r', fetchImpl: fetchReturning(bytes) }, asset(null))
    ).rejects.toMatchObject({ code: 'digest_missing' });
  });

  it('refuses bytes that do not match the declared digest', async () => {
    const bytes = new TextEncoder().encode('pretend-zip');
    await expect(
      downloadAsset({ repo: 'o/r', fetchImpl: fetchReturning(bytes) }, asset('sha256:' + '0'.repeat(64)))
    ).rejects.toMatchObject({ code: 'digest_mismatch' });
  });

  it('accepts bytes that match the declared digest', async () => {
    const bytes = new TextEncoder().encode('pretend-zip');
    const { createHash } = await import('node:crypto');
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const buf = await downloadAsset({ repo: 'o/r', fetchImpl: fetchReturning(bytes) }, asset(digest));
    expect(buf.equals(Buffer.from(bytes))).toBe(true);
  });
});
