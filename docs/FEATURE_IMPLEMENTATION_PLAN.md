# Feature Implementation Plan

Project: Arshia-Panel

This file tracks requested features, current status, remaining work, and next phase.

## Status values
MISSING / PARTIAL / UI ONLY / BACKEND ONLY / BROKEN / IMPLEMENTING / TESTING / COMPLETE / BLOCKED

## Feature list

1. Sudoku integration
- Status: IMPLEMENTING
- Files: src/services/sudoku.ts, src/services/core.ts, src/admin/routes.ts, tests/services/sudoku.test.ts
- Remaining: show remaining volume/time in subscription/config output where supported; verify real usage sync.
- Tests: unit/integration for configsFor and subscription JSON.

2. Config volume/time display
- Status: IMPLEMENTING
- Files: src/modules/subscriptions/routes.ts, src/services/core.ts
- Remaining: expose remaining volume/time in Sudoku remark and JSON entries.

3. Proxy performance optimization
- Status: PARTIAL
- Files: src/services/core.ts, src/services/sysres.ts, scripts/bench-api.mjs
- Remaining: measure before/after, document real numbers.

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
- Remaining: volume/time status separation tests.

11. Operators
- Status: PARTIAL
- Files: src/services/operators.ts, src/admin/operators.ts
- Remaining: policy enforcement tests.

12. Multi-server
- Status: PARTIAL
- Files: src/services/core.ts, frontend/src/pages/Servers.tsx
- Remaining: credential isolation tests.

13. Subscription
- Status: PARTIAL
- Files: src/modules/subscriptions/routes.ts
- Remaining: client compatibility checks.

14. Frontend/mobile
- Status: PARTIAL
- Files: frontend/src
- Remaining: responsive verification.

15. Security
- Status: PARTIAL
- Files: src/app.ts, src/admin/common.ts, src/security
- Remaining: audit and tests.

16. Performance
- Status: PARTIAL
- Files: src/services/core.ts, src/services/sysres.ts
- Remaining: measured benchmarks.

## Current phase
Phase 1: Sudoku (in progress)
"