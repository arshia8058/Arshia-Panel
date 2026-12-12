import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, MIGRATION_NAMES } from '../../src/db/database.js';
import { SecretBox } from '../../src/security/crypto.js';
import { UserService } from '../../src/modules/users/service.js';

// The new tables arrive through the project's own versioned migrations: an existing database keeps its
// rows and gains the schema without being recreated.

const box = new SecretBox(Buffer.alloc(32, 3));

describe('external panels migration', () => {
  it('upgrades an existing database in place and keeps user rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arshia-ext-'));
    const file = path.join(dir, 'panel.db');
    const db1 = await openDatabase(file, { driver: 'sqljs' });
    const users1 = new UserService(db1, box);
    const created = users1.create({
      username: 'legacy',
      quotaBytes: 10e9,
      expireAt: null,
      durationDays: 30,
      startOnFirstUse: false,
      allowedProtocols: ['vless'],
      deviceLimit: 0,
      note: 'before upgrade',
      resetPeriod: 'none'
    } as any);
    // pretend this database predates the new schema
    db1.exec('DROP TABLE external_panels');
    db1.exec('DROP TABLE external_sync_logs');
    db1.prepare('DELETE FROM schema_migrations WHERE version >= 12').run();
    db1.exec('PRAGMA user_version = 11');
    await db1.close?.();

    const db2 = await openDatabase(file, { driver: 'sqljs' });
    const tables = (db2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
    for (const t of ['external_panels', 'external_panel_credentials', 'external_panel_health', 'external_sync_jobs', 'external_sync_logs', 'external_users', 'user_panel_mappings', 'external_config_snapshots', 'subscription_aggregation_logs']) {
      expect(tables, t).toContain(t);
    }
    const row = db2.prepare('SELECT username, service_source FROM users WHERE id = ?').get(created.id) as any;
    expect(row.username).toBe('legacy');
    expect(row.service_source).toBe('main'); // existing accounts keep today's behaviour
    const versions = (db2.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as any[]).map((r) => r.version);
    expect(versions).toContain(MIGRATION_NAMES.length);
    await db2.close?.();
  });
});
