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
  downloadMbps: z.number().int().min(0).default(0),
  uploadMbps: z.number().int().min(0).default(0),
  connLimitEnabled: z.boolean().default(false),
  note: z.string().max(1000).default(''),
  subToken: z.string().min(16).max(128),
  creds: z.object({ uuid: z.string().uuid(), password: z.string().min(8).max(128), mtSecret: z.string().regex(/^[0-9a-f]{32}$/) }),
  // v2 (1.18.3): ownership, reservation state, lifetime usage, traffic history and deleted-user archive
  createdBy: z.string().nullable().default(null),
  quotaReleased: z.boolean().default(false),
  lifetimeUsed: z.number().min(0).optional(),
  lastActivityAt: z.number().nullable().default(null),
  trafficLogs: z.array(z.object({ bucket: z.number().int(), protocol: z.string().max(32), up: z.number().min(0), down: z.number().min(0) })).max(200000).default([])
});
const archiveSchema = z.object({
  userId: z.number().int(), username: z.string().default(''), createdBy: z.string().nullable().default(null), quotaBytes: z.number().min(0).default(0),
  usedBytes: z.number().min(0).default(0), lifetimeUsed: z.number().min(0).default(0), quotaReleased: z.boolean().default(false),
  deletedAt: z.number().int(), deletedByName: z.string().default('')
});
const fileSchema = z.object({
  format: z.literal(USERS_BACKUP_FORMAT), version: z.number(), exportedAt: z.number(),
  users: z.array(userSchema).max(100000),
  usageArchive: z.array(archiveSchema).max(200000).default([])
});

export function exportUsers(users: UserService) {
  const db = users.dbHandle;
  const adminNames = new Map<number, string>();
  for (const a of db.prepare('SELECT id, username FROM admins').all() as Array<{ id: number; username: string }>) adminNames.set(a.id, a.username);
  const traffic = db.prepare('SELECT user_id, bucket, protocol, up, down FROM traffic_logs ORDER BY user_id, bucket, protocol').all() as Array<{ user_id: number; bucket: number; protocol: string; up: number; down: number }>;
  const byUser = new Map<number, Array<{ bucket: number; protocol: string; up: number; down: number }>>();
  for (const t of traffic) {
    const list = byUser.get(t.user_id) ?? [];
    list.push({ bucket: t.bucket, protocol: t.protocol, up: t.up, down: t.down });
    byUser.set(t.user_id, list);
  }
  const archive = db.prepare('SELECT * FROM usage_archive ORDER BY id').all() as any[];
  return {
    format: USERS_BACKUP_FORMAT,
    version: 2,
    exportedAt: Date.now(),
    users: users.all().map((u) => ({
      username: u.username, status: u.status, createdAt: u.createdAt, expireAt: u.expireAt, durationDays: u.durationDays, startOnFirstUse: u.startOnFirstUse,
      activatedAt: u.activatedAt, quotaBytes: u.quotaBytes, usedUp: u.usedUp, usedDown: u.usedDown, resetPeriod: u.resetPeriod, allowedProtocols: u.allowedProtocols,
      allowedSchemes: u.allowedSchemes, allowedSecurities: u.allowedSecurities, allowedTransports: u.allowedTransports, configCount: u.configCount,
      deviceLimit: u.deviceLimit, connLimitEnabled: u.connLimitEnabled, downloadMbps: u.downloadMbps, uploadMbps: u.uploadMbps, note: u.note, subToken: users.subToken(u.id), creds: users.creds(u.id),
      createdBy: u.createdBy != null ? adminNames.get(u.createdBy) ?? null : null, quotaReleased: u.quotaReleased, lifetimeUsed: u.lifetimeUsed, lastActivityAt: u.lastActivityAt,
      trafficLogs: byUser.get(u.id) ?? []
    })),
    usageArchive: archive.map((a) => ({
      userId: a.user_id, username: a.username, createdBy: a.created_by != null ? adminNames.get(a.created_by) ?? null : null, quotaBytes: a.quota_bytes,
      usedBytes: a.used_bytes, lifetimeUsed: a.lifetime_used, quotaReleased: !!a.quota_released, deletedAt: a.deleted_at, deletedByName: a.deleted_by_name ?? ''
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
  const ops = new Map<string, number>();
  for (const a of db.prepare("SELECT id, username FROM admins WHERE role = 'operator'").all() as Array<{ id: number; username: string }>) ops.set(a.username.toLowerCase(), a.id);
  const creatorId = (name: string | null) => (name ? ops.get(name.toLowerCase()) ?? null : null);
  const log = db.prepare('INSERT INTO traffic_logs(bucket, user_id, protocol, up, down) VALUES (?, ?, ?, ?, ?) ON CONFLICT(bucket, user_id, protocol) DO UPDATE SET up = excluded.up, down = excluded.down');
  const arch = db.prepare('INSERT OR IGNORE INTO usage_archive(user_id, username, created_by, quota_bytes, used_bytes, lifetime_used, quota_released, deleted_at, deleted_by, deleted_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)');
  let added = 0, replaced = 0, skipped = 0, archived = 0;
  db.transaction(() => {
    for (const u of parsed.users) {
      const k = u.username.toLowerCase();
      const input = { ...u, createdBy: creatorId(u.createdBy), quotaReleased: u.quotaReleased, lifetimeUsed: u.lifetimeUsed, lastActivityAt: u.lastActivityAt } as any;
      let id: number | null = null;
      if (allowed.has(k)) { id = users.importUser(input); allowed.delete(k); added++; }
      else if (dup.has(k) && mode === 'overwrite') { id = users.importUser(input, dup.get(k)); dup.delete(k); replaced++; }
      else { skipped++; continue; }
      for (const l of u.trafficLogs) log.run(l.bucket, id, l.protocol, l.up, l.down);
    }
    // deleted-user usage: dedupe by user + deletion time so a repeated restore never charges twice
    for (const a of parsed.usageArchive) {
      archived += arch.run(a.userId, a.username, creatorId(a.createdBy), a.quotaBytes, a.usedBytes, a.lifetimeUsed, a.quotaReleased ? 1 : 0, a.deletedAt, a.deletedByName).changes;
    }
  })();
  users.changed();
  return { added, replaced, skipped, archived };
}

/** Full database snapshots in <data>/backups (restored on the next start). */
export class SnapshotService {
  readonly dir: string;
  constructor(private readonly db: DB, private readonly dataDir: string, private readonly dbFile: string) {
    this.dir = path.join(dataDir, 'backups');
  }
  /** kind 'snapshot' = created by the admin; 'scheduled' = created by the backup schedule (pruned by it). */
  create(note: string | null, kind: 'snapshot' | 'scheduled' = 'snapshot'): { id: number; file: string; size: number; checksum: string } {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const name = `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.db`;
    const file = path.join(this.dir, name);
    const tmp = `${file}.tmp`;
    this.db.flush();
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    this.db.backupTo(tmp);
    fs.chmodSync(tmp, 0o600);
    const buf = fs.readFileSync(tmp);
    if (buf.length < 16 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0') throw new Error('backup produced an invalid database');
    fs.renameSync(tmp, file);
    // keep Sudoku users alongside the database snapshot when they exist
    const sudokuUsers = path.join(this.dataDir, 'sudoku', 'users.json');
    if (fs.existsSync(sudokuUsers)) {
      fs.copyFileSync(sudokuUsers, `${file}.sudoku-users.json`);
      fs.chmodSync(`${file}.sudoku-users.json`, 0o600);
    }
    const size = fs.statSync(file).size;
    const checksum = this.sha256(file);
    // store checksum when the column exists (migration 10); older schemas keep working
    let info: any;
    try {
      info = this.db.prepare('INSERT INTO backups(ts, file, size, kind, note, checksum) VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), name, size, kind, note, checksum);
    } catch {
      info = this.db.prepare('INSERT INTO backups(ts, file, size, kind, note) VALUES (?, ?, ?, ?, ?)').run(Date.now(), name, size, kind, note);
    }
    return { id: Number(info.lastInsertRowid), file: name, size, checksum };
  }
  private sha256(file: string): string {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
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
  /** Validates a snapshot: file exists, size matches, checksum matches, SQLite header present. */
  verify(id: number): { ok: boolean; error?: string; file?: string; size?: number; checksum?: string } {
    const b = this.db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as any;
    if (!b) return { ok: false, error: 'snapshot not found' };
    if (!/^snapshot-[\w.-]+\.db$/.test(b.file)) return { ok: false, error: 'bad file name' };
    const p = path.join(this.dir, b.file);
    if (!fs.existsSync(p)) return { ok: false, error: 'file missing' };
    const st = fs.statSync(p);
    if (b.size && st.size !== Number(b.size)) return { ok: false, error: `size mismatch (${st.size} vs ${b.size})` };
    const buf = fs.readFileSync(p);
    if (buf.length < 16 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0') return { ok: false, error: 'not a SQLite database' };
    const checksum = this.sha256(p);
    if (b.checksum && checksum !== String(b.checksum)) return { ok: false, error: 'checksum mismatch' };
    return { ok: true, file: b.file, size: st.size, checksum };
  }
  delete(id: number) {
    const p = this.pathOf(id);
    if (p) fs.rmSync(p, { force: true });
    this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
  }
  /** Marks a snapshot for restore; the swap happens before the database opens on the next start. */
  scheduleRestore(id: number) {
    const v = this.verify(id);
    if (!v.ok) throw new Error(v.error || 'snapshot invalid');
    const p = this.pathOf(id);
    if (!p) throw new Error('snapshot not found');
    fs.writeFileSync(path.join(this.dataDir, 'restore-pending.json'), JSON.stringify({ file: path.basename(p), at: Date.now(), checksum: v.checksum }), { mode: 0o600 });
  }
}

/** Called at boot, before the DB is opened. Keeps the current DB as pre-restore copy. */
export function applyPendingRestore(dataDir: string, dbFile: string): string | null {
  const marker = path.join(dataDir, 'restore-pending.json');
  if (!fs.existsSync(marker)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const file = parsed?.file;
    if (!/^snapshot-[\w.-]+\.db$/.test(file)) throw new Error('bad marker');
    const src = path.join(dataDir, 'backups', file);
    if (!fs.existsSync(src)) throw new Error('snapshot missing');
    // structural check before replacing the live database
    const buf = fs.readFileSync(src);
    if (buf.length < 16 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0') throw new Error('snapshot is not a valid SQLite database');
    if (parsed.checksum) {
      const h = crypto.createHash('sha256'); h.update(buf);
      if (h.digest('hex') !== parsed.checksum) throw new Error('snapshot checksum mismatch');
    }
    // Sudoku users are stored outside the database; restore them atomically with it when present
    const sudokuSidecar = path.join(dataDir, 'backups', `${file}.sudoku-users.json`);
    let sudokuBackup: string | null = null;
    if (fs.existsSync(sudokuSidecar)) {
      const raw = fs.readFileSync(sudokuSidecar, 'utf8');
      const parsedUsers = JSON.parse(raw);
      if (!Array.isArray(parsedUsers)) throw new Error('invalid sudoku users backup');
      sudokuBackup = raw;
    }
    if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, `${dbFile}.pre-restore`);
    const sudokuUsers = path.join(dataDir, 'sudoku', 'users.json');
    if (fs.existsSync(sudokuUsers)) fs.copyFileSync(sudokuUsers, `${sudokuUsers}.pre-restore`);
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
    fs.copyFileSync(src, dbFile);
    if (sudokuBackup) {
      fs.mkdirSync(path.join(dataDir, 'sudoku'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(sudokuUsers, sudokuBackup, { mode: 0o600 });
    }
    return file;
  } finally {
    fs.rmSync(marker, { force: true });
  }
}
