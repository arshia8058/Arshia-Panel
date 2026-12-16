import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { migrate, MIGRATION_NAMES } from '../../src/db/database.js';
import { openRawDatabase } from '../../src/db/driver.js';

const GiB = 1024 ** 3;
const fixtures = path.join(process.cwd(), 'tests', 'fixtures', 'migrations');

/**
 * Phase 4: real upgrade paths from the actual release databases.
 *
 * The .db fixtures were produced by the real code of v1.18.1, v1.18.2 and v1.18.3 (tags of this repository) with
 * varied data: an operator with 400 GiB credit, an active user, an expired user whose reservation was released,
 * a deleted user, a suspended user, an owner user, and — in the v1.18.1 fixture — a user orphaned by the old
 * operator-deletion behaviour. They are opened here by the new code, exactly like a panel upgrade.
 */
for (const [label, sourceVersion, until] of [
  ['1.18.1', 14, [15, 16, 17]],
  ['1.18.2', 15, [16, 17]],
  ['1.18.3', 16, [17]]
] as Array<[string, number, number[]]>) {
  describe(`upgrade v${label} → current`, () => {
    it('keeps every user, token, usage, archive row and credit value, and re-running the migration changes nothing', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `arshia-upgrade-${label}-`));
      const srcDb = path.join(fixtures, `v${label}.db`);
      const facts = JSON.parse(fs.readFileSync(path.join(fixtures, `v${label}.db.json`), 'utf8'));
      const target = path.join(dir, 'arshia-panel.db');
      fs.copyFileSync(srcDb, target);
      // the encrypted credentials/tokens are only readable with the same master key the old install had
      fs.copyFileSync(path.join(fixtures, `v${label}.db.key`), path.join(dir, 'secret.key'));

      // the fixture itself must carry the authentic schema of its release, not the new schema
      const raw = await openRawDatabase(target);
      const beforeVersion = Number(raw.pragma('user_version', { simple: true }));
      raw.close();
      expect(beforeVersion).toBe(sourceVersion);

      const t = await makeApp(dir);
      try {
        expect(t.ctx.db.pragma('user_version', { simple: true })).toBe(MIGRATION_NAMES.length);
        const applied = t.ctx.db.prepare('SELECT version, status FROM schema_migrations ORDER BY version').all() as any[];
        for (const v of until) {
          expect(applied.find((m) => m.version === v)?.status).toBe('applied');
        }

        // users: exact stored fields survive (the orphan of v1.18.1 is repaired to the owner by migration 15)
        const rows = t.ctx.db.prepare('SELECT id, username, created_by, quota_bytes, used_up + used_down AS used, lifetime_used, quota_released, expire_at, status FROM users ORDER BY id').all() as any[];
        expect(rows.length).toBe(facts.users.length);
        for (const f of facts.users) {
          const r = rows.find((x) => x.id === f.id);
          expect(r, `user ${f.username}`).toBeTruthy();
          expect(r.username).toBe(f.username);
          expect(r.quota_bytes).toBe(f.quota_bytes);
          expect(r.used).toBe(f.used);
          expect(r.lifetime_used).toBe(f.lifetime_used);
          expect(r.quota_released).toBe(f.quota_released);
          expect(r.expire_at).toBe(f.expire_at);
          expect(r.status).toBe(f.status);
          const expectedCreator = facts.orphanId === f.id ? null : f.created_by;
          expect(r.created_by, `created_by of ${f.username}`).toBe(expectedCreator);
        }

        // credentials and subscription tokens are byte-for-byte the old ones, and a restored token still works
        for (const f of facts.users) {
          expect(t.ctx.core.users.subToken(f.id)).toBe(facts.tokens[f.username]);
          const live = t.ctx.db.prepare('SELECT COUNT(*) n FROM subscriptions WHERE user_id = ? AND revoked_at IS NULL').get(f.id) as any;
          expect(Number(live.n)).toBe(1);
        }
        const active = facts.users.find((u: any) => u.username === 'mig-active');
        const subRes = await t.app.inject({ method: 'GET', url: `/sub/${facts.tokens['mig-active']}?format=json` });
        expect(subRes.statusCode).toBe(200);
        const sub = JSON.parse(subRes.body);
        expect(sub.username).toBe('mig-active');
        expect(sub.quotaBytes).toBe(active.quota_bytes);
        expect(sub.used).toBe(active.used);

        // traffic history is unchanged and never recomputed
        const traffic = Object.fromEntries(
          (t.ctx.db.prepare('SELECT user_id, SUM(up + down) AS total FROM traffic_logs GROUP BY user_id').all() as any[]).map((r) => [String(r.user_id), Number(r.total)])
        );
        expect(traffic).toEqual(facts.trafficByUser);

        // deleted users: v1.18.1 had no archive; v1.18.2+ keep the exact archive row
        const arch = t.ctx.db.prepare('SELECT user_id, username, created_by, quota_bytes, used_bytes, lifetime_used, quota_released, deleted_at FROM usage_archive ORDER BY id').all() as any[];
        if (sourceVersion >= 15) {
          expect(arch).toEqual(facts.archiveRows);
          expect(arch.find((a) => a.username === 'mig-deleted')?.used_bytes).toBe(1 * GiB);
        } else {
          expect(arch).toEqual([]); // v1.18.1 erased deleted-user history before this fix existed
          expect(rows.some((r) => r.username === 'mig-deleted')).toBe(false);
          expect(traffic[String(facts.orphanId)]).toBeUndefined();
        }

        // operator credit: total 400 GiB, reserved = active 100 + suspended 10, consumed = spent bytes
        const c = t.ctx.operators.credit(facts.operatorId);
        expect(c.total).toBe(400 * GiB);
        expect(c.reserved).toBe(110 * GiB);
        expect(c.consumed).toBe((sourceVersion >= 15 ? 3 : 2) * GiB);
        expect(c.free).toBe((sourceVersion >= 15 ? 287 : 288) * GiB);
        expect(c.free).toBe(c.total - c.reserved - c.consumed);

        // the owner account and password hash still work after the upgrade
        const call = api(t.app, await login(t.app));
        const list = await call('GET', '/api/admin/users');
        expect(list.status, list.body).toBe(200);

        // idempotency: another migrate() run and another boot do not move any value
        const snapshot = () =>
          JSON.stringify({
            credit: t.ctx.operators.credit(facts.operatorId),
            users: t.ctx.db.prepare('SELECT id, username, created_by, quota_bytes, used_up, used_down, lifetime_used, quota_released, expire_at, status FROM users ORDER BY id').all(),
            traffic: t.ctx.db.prepare('SELECT user_id, SUM(up + down) AS total FROM traffic_logs GROUP BY user_id ORDER BY user_id').all(),
            archive: t.ctx.db.prepare('SELECT * FROM usage_archive ORDER BY id').all(),
            subs: t.ctx.db.prepare('SELECT user_id, token_hash, revoked_at FROM subscriptions ORDER BY id').all()
          });
        const first = snapshot();
        migrate(t.ctx.db);
        expect(snapshot()).toBe(first);
      } finally {
        await t.close();
      }

      // reopen once more, like the next restart after the upgrade
      const t2 = await makeApp(dir);
      try {
        const c2 = t2.ctx.operators.credit(facts.operatorId);
        expect(c2.total).toBe(400 * GiB);
        expect(c2.reserved).toBe(110 * GiB);
        expect(c2.consumed).toBe((sourceVersion >= 15 ? 3 : 2) * GiB);
        expect(c2.free).toBe((sourceVersion >= 15 ? 287 : 288) * GiB);
        expect(t2.ctx.db.prepare('SELECT COUNT(*) n FROM users').get()).toEqual({ n: facts.users.length });
        expect(t2.ctx.db.prepare('SELECT COUNT(*) n FROM usage_archive').get()).toEqual({ n: sourceVersion >= 15 ? 1 : 0 });
      } finally {
        await t2.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 90_000);
  });
}
