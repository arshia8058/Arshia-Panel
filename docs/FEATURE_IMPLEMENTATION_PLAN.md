# Feature Implementation Plan

Project: Arshia-Panel

This file tracks requested features, current status, remaining work, and next phase.

## Status values
MISSING / PARTIAL / UI ONLY / BACKEND ONLY / BROKEN / IMPLEMENTING / TESTING / COMPLETE / BLOCKED

## Feature list

1. Sudoku integration
- Status: TESTING
- Files: src/services/sudoku.ts, src/services/core.ts, src/adapters/sudoku/yaml.ts, src/admin/routes.ts, tests/services/sudoku.test.ts
- Output architecture (native `sudoku://` + mihomo YAML, no other formats): COMPLETE — see docs/SUDOKU-OUTPUTS.md.
- Unified traffic accounting (v1.12.14): COMPLETE — Sudoku deltas join `users.used_up`, one transaction per tick, reset rebases the core quota. See docs/TRAFFIC-ACCOUNTING.md.
- Unified expiry and access enforcement (v1.12.15): COMPLETE — the panel status is applied to the Sudoku core on every sync; an admin block on the Sudoku page is never cleared by a sync.
- Remaining: user attachment is alias-based; the core monthly counter reset gives a small extra allowance in that month; portable backup of Sudoku users outside snapshots.
- Tests: unit/integration for configsFor, subscription formats and YAML.

2. Config volume/time display
- Status: TESTING
- Files: src/modules/subscriptions/routes.ts, src/services/core.ts
- Remaining: expose remaining volume/time in JSON entries and the account page; the Sudoku remark already shows them.

3. Proxy performance optimization
- Status: TESTING
- Files: src/services/core.ts, src/services/sysres.ts, scripts/bench-api.mjs, tests/integration/high-load.test.ts
- Remaining: no production tuning done; local high-load results are recorded in the release notes.

4. Telegram proxy stability
- Status: PARTIAL
- Files: src/adapters/mtproto/service.ts, src/services/core.ts
- Remaining: real crash/restart tests and recovery verification.

5. Server Health
- Status: PARTIAL
- Files: src/services/sysres.ts, src/services/core.ts, frontend/src/pages/Health.tsx
- Remaining: deeper diagnostics and verification.

6. Smart Telegram notifications
- Status: PARTIAL
- Files: src/services/notifications.ts, src/modules/telegram/bot.ts
- Remaining: owner-only enforcement verification and tests.

7. Backup/Restore
- Status: PARTIAL
- Files: src/services/backup.ts, tests/integration/backup-restore.test.ts
- Remaining: automated schedule tests and restore verification.

8. Migration
- Status: PARTIAL
- Files: src/db/database.ts, src/services/backup.ts
- Remaining: versioned migration tests.

9. Connected IPs
- Status: PARTIAL
- Files: src/services/connections.ts, frontend/src/pages/Connections.tsx
- Remaining: verify correct user attribution.

10. User management
- Status: PARTIAL
- Files: src/modules/users/service.ts, src/admin/routes.ts

## Current phase
Phase 1: Sudoku output architecture complete; remaining Sudoku items are usage sharing and portable backup.
