import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { DB } from '../db/database.js';
import type { UserService } from '../modules/users/service.js';
import { ALL_PROTOCOLS, RESET_PERIODS } from '../modules/users/service.js';

export const USERS_BACKUP_FORMAT = 'arshia-panel-users';

const userSchema = z.object({
  username: z.string().min(1).max(64),
  status: z.string().default('active'),
  createdAt: z.number().default(0),
  expireAt: z.number().nullable().default(null),
  durationDays: z.number().int().min(0).default(0),
  startOnFirstUse: z.boolean().default(false),
  activatedAt: z.number().nullable().default(null),
  quotaBytes: z.number().min(0).default(0),
  usedUp: z.number().min(0).default(0),
  usedDown: z.number().min(0).default(0),
  resetPeriod: z.enum(RESET_PERIODS).default('none'),
  allowedProtocols: z.array(z.enum(ALL_PROTOCOLS)).default([...ALL_PROTOCOLS]),
  allowedSchemes: z.array(z.enum(['http', 'https'])).default([]),
  allowedSecurities: z.array(z.enum(['none', 'tls', 'reality'])).default([]),
  allowedTransports: z.array(z.enum(['raw', 'ws', 'httpupgrade', 'grpc', 'xhttp'])).default([]),
  configCount: z.number().int().min(0).default(0),
  deviceLimit: z.number().int().min(0).default(0),
  connLimitEnabled: z.boolean().default(false),
  note: z.string().max(1000).default(''),
  subToken: z.string().min(16).max(128),
  creds: z.object({ uuid: z.string().uuid(), password: z.string().min(8).max(128), mtSecret: z.string().regex(/^[0-9a-f]{32}$/) })
});
const fileSchema = z.object({ format: z.literal(USERS_BACKUP_FORMAT), version: z.number(), exportedAt: z.number(), users: z.array(userSchema).max(100000) });

export function exportUsers(users: UserService) {
  return {
    format: USERS_BACKUP_FORMAT,
    version: 1,
    exportedAt: Date.now(),
    users: users.all().map((u) => ({
      username: u.username, status: u.status, createdAt: u.createdAt, expireAt: u.expireAt, durationDays: u.durationDays, startOnFirstUse: u.startOnFirstUse,
      activatedAt: u.activatedAt, quotaBytes: u.quotaBytes, usedUp: u.usedUp, usedDown: u.usedDown, resetPeriod: u.resetPeriod, allowedProtocols: u.allowedProtocols,
      allowedSchemes: u.allowedSchemes, allowedSecurities: u.allowedSecurities, allowedTransports: u.allowedTransports, configCount: u.configCount,
      deviceLimit: u.deviceLimit, connLimitEnabled: u.connLimitEnabled, note: u.note, subToken: users.subToken(u.id), creds: users.creds(u.id)
    }))
  };
}

export interface ImportPreview {
  total: number;
  new: string[];
  duplicates: Array<{ username: string; existingId: number; sameCredentials: boolean }>;
  invalid: string[];
}

export function previewUsersImport(users: UserService, raw: unknown): { preview: ImportPreview; parsed: z.infer<typeof fileSchema> } {
  const r = fileSchema.safeParse(raw);
  if (!r.success) throw new Error(`not an Arshia-Panel users backup: ${r.error.issues[0]?.message}`);
  const p: ImportPreview = { total: r.data.users.length, new: [], duplicates: [], invalid: [] };
  const seen = new Set<string>();
  for (const u of r.data.users) {
    const key = u.username.toLowerCase();
    if (seen.has(key)) {
      p.invalid.push(`${u.username} (duplicate inside file)`);
      continue;
    }
    seen.add(key);
    const ex = users.getByUsername(u.username);
    if (ex) p.duplicates.push({ username: u.username, existingId: ex.id, sameCredentials: users.creds(ex.id).uuid === u.creds.uuid });
    else p.new.push(u.username);
  }
  return { preview: p, parsed: r.data };
}

/** merge = add new users only (existing users are never overwritten); overwrite = also replace duplicates. */
export function applyUsersImport(db: DB, users: UserService, raw: unknown, mode: 'merge' | 'overwrite') {
  const { preview, parsed } = previewUsersImport(users, raw);
  const dup = new Map(preview.duplicates.map((d) => [d.username.toLowerCase(), d.existingId]));
  const allowed = new Set(preview.new.map((n) => n.toLowerCase()));
  let added = 0, replaced = 0, skipped = 0;
  db.transaction(() => {
    for (const u of parsed.users) {
      const k = u.username.toLowerCase();
      if (allowed.has(k)) {
        users.importUser(u as any);
        allowed.delete(k);
        added++;
      } else if (dup.has(k) && mode === 'overwrite') {
        users.importUser(u as any, dup.get(k));
        dup.delete(k);
        replaced++;
      } else skipped++;
    }
  })();
  users.changed();
  return { added, replaced, skipped };
}

/** Full database snapshots in <data>/backups (restored on the next start). */
export class SnapshotService {
  readonly dir: string;
  constructor(private readonly db: DB, private readonly dataDir: string, private readonly dbFile: string) {
    this.dir = path.join(dataDir, 'backups');
  }
  /** kind 'snapshot' = created by the admin; 'scheduled' = created by the backup schedule (pruned by it). */
  create(note: string | null, kind: 'snapshot' | 'scheduled' = 'snapshot'): { id: number; file: string; size: number } {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const name = `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.db`;
    const file = path.join(this.dir, name);
    this.db.flush();
    this.db.backupTo(file);
    fs.chmodSync(file, 0o600);
    const size = fs.statSync(file).size;
    const info = this.db.prepare('INSERT INTO backups(ts, file, size, kind, note) VALUES (?, ?, ?, ?, ?)').run(Date.now(), name, size, kind, note);
    return { id: Number(info.lastInsertRowid), file: name, size };
  }
  list() {
    return (this.db.prepare('SELECT * FROM backups ORDER BY id DESC').all() as any[]).map((b) => ({ ...b, exists: fs.existsSync(path.join(this.dir, b.file)) }));
  }
  pathOf(id: number): string | null {
    const b = this.db.prepare('SELECT file FROM backups WHERE id = ?').get(id) as { file: string } | undefined;
    if (!b || !/^snapshot-[\w.-]+\.db$/.test(b.file)) return null;
    const p = path.join(this.dir, b.file);
    return fs.existsSync(p) ? p : null;
  }
  delete(id: number) {
    const p = this.pathOf(id);
    if (p) fs.rmSync(p, { force: true });
    this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
  }
  /** Marks a snapshot for restore; the swap happens before the database opens on the next start. */
  scheduleRestore(id: number) {
    const p = this.pathOf(id);
    if (!p) throw new Error('snapshot not found');
    fs.writeFileSync(path.join(this.dataDir, 'restore-pending.json'), JSON.stringify({ file: path.basename(p), at: Date.now() }), { mode: 0o600 });
  }
}

/** Called at boot, before the DB is opened. Keeps the current DB as pre-restore copy. */
export function applyPendingRestore(dataDir: string, dbFile: string): string | null {
  const marker = path.join(dataDir, 'restore-pending.json');
  if (!fs.existsSync(marker)) return null;
  try {
    const { file } = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (!/^snapshot-[\w.-]+\.db$/.test(file)) throw new Error('bad marker');
    const src = path.join(dataDir, 'backups', file);
    if (!fs.existsSync(src)) throw new Error('snapshot missing');
    if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, `${dbFile}.pre-restore`);
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
    fs.copyFileSync(src, dbFile);
    return file;
  } finally {
    fs.rmSync(marker, { force: true });
  }
}
