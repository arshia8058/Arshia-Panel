import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { openDatabase } from '../../src/db/database.js';

// Regression for the update path that broke user creation in the field:
// v1.14.0 added `download_mbps`/`upload_mbps` inside the *body* of migration 7 (v1.12.0) instead of appending a
// step, so a database stamped 7..12 by v1.12.x/v1.13.x already "ran" step 7 and never received those columns.
// Every user INSERT then failed with `table users has no column named download_mbps` — an HTTP 500 and no user
// created — while reads and the configs of existing users kept working.
//
// This builds exactly that database: current schema, columns dropped, stamped back to 12. Opening it must
// repair it, and creating a user must then succeed.
describe('upgrade repair: a database stamped 12 without download_mbps', () => {
  let dir: string;
  let t: Awaited<ReturnType<typeof makeApp>>;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-repair-'));
    const db = await openDatabase(path.join(dir, 'arshia-panel.db'));
    expect((db.prepare("SELECT name FROM pragma_table_info('users') WHERE name = 'download_mbps'").get() as any)).toBeTruthy();
    // roll the schema back to what v1.13.x left behind
    db.exec('ALTER TABLE users DROP COLUMN download_mbps');
    db.exec('ALTER TABLE users DROP COLUMN upload_mbps');
    db.pragma('user_version = 12');
    expect((db.prepare("SELECT name FROM pragma_table_info('users') WHERE name = 'download_mbps'").get() as any)).toBeUndefined();
    db.close();

    // reopening runs migrate() — exactly what the panel does on boot after an update
    t = await makeApp(dir);
    call = api(t.app, await login(t.app));
  }, 60_000);

  afterAll(async () => {
    await t?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restores the missing columns on the next boot', () => {
    const cols = (t.ctx.db.prepare("SELECT name FROM pragma_table_info('users')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('download_mbps');
    expect(cols).toContain('upload_mbps');
  });

  it('creates a user again, and the row really lands in the database', async () => {
    const r = await call('POST', '/api/admin/users', { username: 'repair-1', quotaGb: 4, days: 30 });
    expect(r.status, r.body).toBe(200);
    const row = t.ctx.db.prepare('SELECT id, username, quota_bytes, download_mbps, upload_mbps FROM users WHERE username = ?').get('repair-1') as any;
    expect(row).toBeTruthy();
    expect(row.quota_bytes).toBe(4 * 1024 ** 3);
    expect(row.download_mbps).toBe(0);
    expect(row.upload_mbps).toBe(0);
  }, 30_000);
});