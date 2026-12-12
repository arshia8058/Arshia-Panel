# Backup & restore

A snapshot is the unit of a full backup. It carries every persistent file the panel needs to run again, plus a
manifest that lets a restore check the files before it replaces anything.

## What a snapshot contains

| Component | File | Notes |
|---|---|---|
| Database | `backups/snapshot-<time>-<rand>.db` | SQLite file produced by `db.backupTo` after `db.flush()` |
| Sudoku users | `backups/snapshot-<time>-<rand>.db.sudoku-users.json` | Copy of `data/sudoku/users.json`; written as `[]` when the file does not exist, so the restore is deterministic |
| Manifest | `backups/snapshot-<time>-<rand>.db.manifest.json` | Format version, app version, creation time, component list and SHA-256 of both files |

The manifest looks like this:

```json
{
  "format": "arshia-snapshot",
  "version": 1,
  "appVersion": "1.12.16",
  "createdAt": 1765470000000,
  "database": { "file": "snapshot-....db", "size": 123456, "sha256": "…" },
  "sudokuUsers": { "file": "snapshot-….db.sudoku-users.json", "accounts": 2, "sha256": "…" },
  "components": ["database", "sudoku-users"]
}
```

`data/secret.key` is not copied into the snapshot on purpose: it is the key that decrypts the database fields, so
it must be kept separately (the Backup page says this). A snapshot without the matching `secret.key` cannot be read
on another server.

## Restore flow

1. The admin schedules a restore. `SnapshotService.verify` checks the database header, size, `backups.checksum` and
   the manifest (format, version not newer than this panel, both checksums, sidecar is a JSON array). An invalid
   snapshot is refused immediately with `409`, so the marker is never written for a known-bad file.
2. On the next start, before the database is opened, `applyPendingRestore` re-runs the same checks, then stages the
   database and the sidecar as `*.restore-tmp` files.
3. The live files are copied to `*.pre-restore`, then the staged files are renamed into place. If a rename fails,
   the live files are copied back from the `.pre-restore` copies.
4. The outcome is written to `data/restore-result.json` and returned in `GET /api/admin/backup/snapshots`
   (`lastRestore`) for the Backup page. `applyPendingRestore` never throws; a bad or interrupted restore leaves the
   previous data untouched and the app still starts.

If the panel is not running under a supervisor, the UI says to restart the host panel to apply the restore.

## Compatibility

- A snapshot from before 1.12.16 (no manifest) is accepted when the database exists and its stored checksum matches.
  A sidecar next to it is restored when it parses.
- A database-only snapshot restores the database and leaves the current Sudoku users in place. The result records
  `sudoku: "not-in-backup"`; the data is never silently deleted.
- A manifest that claims a newer format version than the running panel is refused.

## What a restore does not do

- It does not merge: the snapshot replaces the database and the Sudoku users file as a unit.
- It does not include `data/secret.key`, logs, temporary files or runtime caches.
- It does not verify that traffic counters were collected just before the snapshot; it is a point-in-time copy of
  the files.
