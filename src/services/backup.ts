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

export const SNAPSHOT_FORMAT = 'arshia-snapshot';
export const SNAPSHOT_FORMAT_VERSION = 1;
const SIDECAR = '.sudoku-users.json';
const MANIFEST = '.manifest.json';

function sha256File(file: string): string {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

interface SnapshotManifest {
  format: typeof SNAPSHOT_FORMAT;
  version: number;
  appVersion: string;
  createdAt: number;
  database: { file: string; size: number; sha256: string };
  sudokuUsers: { file: string; accounts: number; sha256: string };
  components: string[];
}

export interface RestoreResult {
  at: number;
  file: string | null;
  ok: boolean;
  error: string | null;
  /** What happened to the Sudoku users file during the restore. */
  sudoku: 'restored' | 'not-in-backup' | 'unchanged';
}

/** Full database snapshots in <data>/backups (restored on the next start). */
export class SnapshotService {
  readonly dir: string;
  constructor(private readonly db: DB, private readonly dataDir: string, private readonly dbFile: string, private readonly appVersion = '') {
    this.dir = path.join(dataDir, 'backups');
  }
  /** kind 'snapshot' = created by the admin; 'scheduled' = created by the backup schedule (pruned by it). */
  create(note: string | null, kind: 'snapshot' | 'scheduled' = 'snapshot'): { id: number; file: string; size: number; checksum: string; sudokuAccounts: number } {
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

    // The Sudoku users file is part of the backup. It is always written (empty array when there is none), so a
    // restore never has to guess whether the Sudoku state was left out on purpose.
    const sudokuUsers = path.join(this.dataDir, 'sudoku', 'users.json');
    let accounts = 0;
    let sidecarData = '[]';
    if (fs.existsSync(sudokuUsers)) {
      sidecarData = fs.readFileSync(sudokuUsers, 'utf8');
      const parsed = JSON.parse(sidecarData);
      if (!Array.isArray(parsed)) throw new Error('Sudoku users file is not an array; backup aborted');
      accounts = parsed.length;
    }
    const sidecarFile = `${file}${SIDECAR}`;
    const sidecarTmp = `${sidecarFile}.tmp`;
    fs.writeFileSync(sidecarTmp, sidecarData, { mode: 0o600 });
    fs.renameSync(sidecarTmp, sidecarFile);

    const size = fs.statSync(file).size;
    const checksum = sha256File(file);
    const manifest: SnapshotManifest = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_FORMAT_VERSION,
      appVersion: this.appVersion,
      createdAt: Date.now(),
      database: { file: name, size, sha256: checksum },
      sudokuUsers: { file: path.basename(sidecarFile), accounts, sha256: sha256File(sidecarFile) },
      components: ['database', 'sudoku-users']
    };
    const manifestFile = `${file}${MANIFEST}`;
    const manifestTmp = `${manifestFile}.tmp`;
    fs.writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    fs.renameSync(manifestTmp, manifestFile);

    // store checksum when the column exists (migration 10); older schemas keep working
    let info: any;
    try {
      info = this.db.prepare('INSERT INTO backups(ts, file, size, kind, note, checksum) VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), name, size, kind, note, checksum);
    } catch {
      info = this.db.prepare('INSERT INTO backups(ts, file, size, kind, note) VALUES (?, ?, ?, ?, ?)').run(Date.now(), name, size, kind, note);
    }
    return { id: Number(info.lastInsertRowid), file: name, size, checksum, sudokuAccounts: accounts };
  }
  list() {
    return (this.db.prepare('SELECT * FROM backups ORDER BY id DESC').all() as any[]).map((b) => {
      const manifestFile = path.join(this.dir, `${b.file}${MANIFEST}`);
      let manifest: SnapshotManifest | null = null;
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { manifest = null; }
      return {
        ...b,
        exists: fs.existsSync(path.join(this.dir, b.file)),
        manifest: manifest ? { version: manifest.version, appVersion: manifest.appVersion, createdAt: manifest.createdAt, components: manifest.components, sudokuAccounts: manifest.sudokuUsers?.accounts ?? 0 } : null
      };
    });
  }
  pathOf(id: number): string | null {
    const b = this.db.prepare('SELECT file FROM backups WHERE id = ?').get(id) as { file: string } | undefined;
    if (!b || !/^snapshot-[\w.-]+\.db$/.test(b.file)) return null;
    const p = path.join(this.dir, b.file);
    return fs.existsSync(p) ? p : null;
  }
  /**
   * Validates a snapshot: database file (size, checksum, SQLite header), manifest (format, version, checksums) and
   * the Sudoku users file. An older snapshot without a manifest is accepted only when its files exist and parse.
   */
  verify(id: number): { ok: boolean; error?: string; file?: string; size?: number; checksum?: string; manifest?: boolean; sudokuAccounts?: number; appVersion?: string } {
    const b = this.db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as any;
    if (!b) return { ok: false, error: 'snapshot not found' };
    if (!/^snapshot-[\w.-]+\.db$/.test(b.file)) return { ok: false, error: 'bad file name' };
    const p = path.join(this.dir, b.file);
    if (!fs.existsSync(p)) return { ok: false, error: 'file missing' };
    const st = fs.statSync(p);
    if (b.size && st.size !== Number(b.size)) return { ok: false, error: `size mismatch (${st.size} vs ${b.size})` };
    const buf = fs.readFileSync(p);
    if (buf.length < 16 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0') return { ok: false, error: 'not a SQLite database' };
    const checksum = sha256File(p);
    if (b.checksum && checksum !== String(b.checksum)) return { ok: false, error: 'checksum mismatch' };

    const sidecar = `${p}${SIDECAR}`;
    const manifestFile = `${p}${MANIFEST}`;
    let manifest: SnapshotManifest | null = null;
    if (fs.existsSync(manifestFile)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { return { ok: false, error: 'manifest is not valid JSON' }; }
      if (manifest!.format !== SNAPSHOT_FORMAT) return { ok: false, error: 'unknown snapshot format' };
      if (!Number.isInteger(manifest!.version) || manifest!.version > SNAPSHOT_FORMAT_VERSION) return { ok: false, error: `snapshot version ${manifest!.version} is newer than this panel` };
      if (manifest!.database?.sha256 && manifest!.database.sha256 !== checksum) return { ok: false, error: 'manifest database checksum mismatch' };
      if (manifest!.database?.size && Number(manifest!.database.size) !== st.size) return { ok: false, error: 'manifest database size mismatch' };
      if ((manifest!.components || []).includes('sudoku-users')) {
        if (!fs.existsSync(sidecar)) return { ok: false, error: 'Sudoku users file is missing from the snapshot' };
        if (manifest!.sudokuUsers?.sha256 && sha256File(sidecar) !== manifest!.sudokuUsers.sha256) return { ok: false, error: 'Sudoku users checksum mismatch' };
        try {
          const arr = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
          if (!Array.isArray(arr)) return { ok: false, error: 'Sudoku users file is not an array' };
        } catch {
          return { ok: false, error: 'Sudoku users file is not valid JSON' };
        }
      }
    } else if (fs.existsSync(sidecar)) {
      // pre-manifest snapshot: the sidecar is optional but must parse when present
      try {
        const arr = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
        if (!Array.isArray(arr)) return { ok: false, error: 'Sudoku users file is not an array' };
      } catch {
        return { ok: false, error: 'Sudoku users file is not valid JSON' };
      }
    }
    return { ok: true, file: b.file, size: st.size, checksum, manifest: !!manifest, sudokuAccounts: manifest?.sudokuUsers?.accounts, appVersion: manifest?.appVersion };
  }
  delete(id: number) {
    const p = this.pathOf(id);
    if (p) {
      for (const f of [p, `${p}${SIDECAR}`, `${p}${MANIFEST}`, `${p}.tmp`, `${p}${SIDECAR}.tmp`, `${p}${MANIFEST}.tmp`]) fs.rmSync(f, { force: true });
    }
    this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
  }
  /** Marks a snapshot for restore; the swap happens before the database opens on the next start. */
  scheduleRestore(id: number) {
    const v = this.verify(id);
    if (!v.ok) throw new Error(v.error || 'snapshot invalid');
    const p = this.pathOf(id);
    if (!p) throw new Error('snapshot not found');
    fs.writeFileSync(
      path.join(this.dataDir, 'restore-pending.json'),
      JSON.stringify({ file: path.basename(p), at: Date.now(), checksum: v.checksum, manifest: v.manifest ?? false }), { mode: 0o600 }
    );
  }
}

export function readRestoreResult(dataDir: string): RestoreResult | null {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'restore-result.json'), 'utf8')); } catch { return null; }
}

function writeRestoreResult(dataDir: string, r: RestoreResult): void {
  try { fs.writeFileSync(path.join(dataDir, 'restore-result.json'), JSON.stringify(r, null, 2), { mode: 0o600 }); } catch { /* never block boot */ }
}

function sudokuValidation(dataDir: string, sidecar: string, markerChecksum: string | null): string | null {
  if (!fs.existsSync(sidecar)) return 'Sudoku users file declared in the backup is missing';
  const raw = fs.readFileSync(sidecar, 'utf8');
  if (markerChecksum) {
    const h = crypto.createHash('sha256'); h.update(raw);
    if (h.digest('hex') !== markerChecksum) return 'Sudoku users checksum mismatch';
  }
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return 'Sudoku users file is not an array';
  } catch {
    return 'Sudoku users file is not valid JSON';
  }
  return null;
}

/**
 * Called at boot, before the DB is opened. Never throws and never leaves a partial swap: a snapshot is validated
 * and staged first, the live database is copied to `.pre-restore`, and a failure after the swap rolls back.
 * The outcome is written to restore-result.json for the panel to show.
 */
export function applyPendingRestore(dataDir: string, dbFile: string): RestoreResult | null {
  const marker = path.join(dataDir, 'restore-pending.json');
  if (!fs.existsSync(marker)) return null;
  const result: RestoreResult = { at: Date.now(), file: null, ok: false, error: null, sudoku: 'unchanged' };
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const file = parsed?.file;
    if (!/^snapshot-[\w.-]+\.db$/.test(file)) throw new Error('bad restore marker');
    result.file = file;
    const src = path.join(dataDir, 'backups', file);
    if (!fs.existsSync(src)) throw new Error('snapshot file is missing');
    const buf = fs.readFileSync(src);
    if (buf.length < 16 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0') throw new Error('snapshot is not a valid SQLite database');
    const h = crypto.createHash('sha256'); h.update(buf);
    const dbSum = h.digest('hex');
    if (parsed.checksum && dbSum !== parsed.checksum) throw new Error('snapshot checksum mismatch');

    const sidecar = `${src}${SIDECAR}`;
    const manifestFile = `${src}${MANIFEST}`;
    let manifest: SnapshotManifest | null = null;
    if (fs.existsSync(manifestFile)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { throw new Error('snapshot manifest is not valid JSON'); }
      if (manifest!.format !== SNAPSHOT_FORMAT) throw new Error('unknown snapshot format');
      if (!Number.isInteger(manifest!.version) || manifest!.version > SNAPSHOT_FORMAT_VERSION) throw new Error(`snapshot version ${manifest!.version} is newer than this panel`);
      if (manifest!.database?.sha256 && manifest!.database.sha256 !== dbSum) throw new Error('manifest database checksum mismatch');
    }
    const hasSudoku = !!manifest && (manifest.components || []).includes('sudoku-users');
    const sudokuUsers = path.join(dataDir, 'sudoku', 'users.json');
    let sudokuData: string | null = null;
    if (hasSudoku) {
      const err = sudokuValidation(dataDir, sidecar, manifest!.sudokuUsers?.sha256 ?? null);
      if (err) throw new Error(err);
      sudokuData = fs.readFileSync(sidecar, 'utf8');
    } else if (fs.existsSync(sidecar)) {
      // older snapshot with a sidecar but no manifest
      const err = sudokuValidation(dataDir, sidecar, null);
      if (err) throw new Error(err);
      sudokuData = fs.readFileSync(sidecar, 'utf8');
    }

    // stage both files before touching the live ones
    const dbTmp = `${dbFile}.restore-tmp`;
    fs.copyFileSync(src, dbTmp);
    fs.chmodSync(dbTmp, 0o600);
    const staged = fs.readFileSync(dbTmp);
    if (staged.length !== buf.length) throw new Error('staged database copy is incomplete');
    const sidecarTmp = `${sudokuUsers}.restore-tmp`;
    if (sudokuData != null) {
      fs.mkdirSync(path.dirname(sudokuUsers), { recursive: true, mode: 0o700 });
      fs.writeFileSync(sidecarTmp, sudokuData, { mode: 0o600 });
    }

    const hadDb = fs.existsSync(dbFile);
    const hadSudoku = fs.existsSync(sudokuUsers);
    if (hadDb) fs.copyFileSync(dbFile, `${dbFile}.pre-restore`);
    if (hadSudoku) fs.copyFileSync(sudokuUsers, `${sudokuUsers}.pre-restore`);
    for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
    try {
      fs.renameSync(dbTmp, dbFile);
      if (sudokuData != null) fs.renameSync(sidecarTmp, sudokuUsers);
    } catch (e) {
      // put the live files back and keep the failure visible
      try { if (hadDb) fs.copyFileSync(`${dbFile}.pre-restore`, dbFile); } catch { /* best effort */ }
      try { if (hadSudoku) fs.copyFileSync(`${sudokuUsers}.pre-restore`, sudokuUsers); } catch { /* best effort */ }
      throw e;
    } finally {
      fs.rmSync(dbTmp, { force: true });
      fs.rmSync(sidecarTmp, { force: true });
    }
    result.ok = true;
    result.sudoku = sudokuData != null ? 'restored' : 'not-in-backup';
  } catch (e) {
    result.ok = false;
    result.error = (e as Error).message;
  } finally {
    try { fs.rmSync(marker, { force: true }); } catch { /* ignore */ }
    writeRestoreResult(dataDir, result);
  }
  return result;
}
