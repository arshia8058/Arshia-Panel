# Traffic accounting and expiry

One account has one quota (`users.quota_bytes`), one usage pair (`users.used_up`, `users.used_down`) and one expiry date (`users.expire_at`). Every protocol reports into that row.

## Where the usage comes from

| Protocol | Source | Shape | Reset of the source |
|---|---|---|---|
| Xray (VLESS, VMess, Trojan, Shadowsocks) | `xray api statsquery … -reset` per client email | delta since the previous read | the query resets the counter |
| MTProto | in-memory counters per user | delta since the previous read; the map is cleared on read | cleared on read |
| Sudoku | controller `GET /users` (per user `upTotal`, `downTotal`) | cumulative since the core started | the core resets the counters when it restarts |

## Sudoku accounting (v1.12.14)

- `CoreService.collectTraffic` reads the controller and maps each Sudoku user to the panel account by **alias = username**.
- The last recorded cumulative counters are stored per panel user in `sudoku_traffic` (`up_total`, `down_total`).
- The recorded traffic is `counterDelta(current, previous)`:
  - current ≥ previous → the difference;
  - current < previous → the core restarted, so the current value is the traffic of the new epoch. Never negative, never a re-add.
- The first observation of a user stores only a baseline; traffic measured before the panel started tracking is not backfilled.
- The delta is added and the new baseline is written in **one database transaction** (`users.addTraffic` runs inside the same transaction), so a crash cannot record the same traffic twice.
- `collectTraffic` runs one at a time (a promise queue), so an overlapping tick cannot read the same counters twice.
- A failed or invalid controller read returns `ok: false` and a message. No traffic is recorded, the previous baseline and the account values stay, and `SudokuService.lastTrafficError` exposes the error. The panel raises a warning note and the Sudoku page shows the error.
- A Sudoku user that has no panel account (created directly on the Sudoku page) is not charged to any panel user.

## Reset Traffic

`POST /api/admin/users/:id/reset-traffic` now calls `CoreService.resetUserTraffic`:

1. Collect pending traffic from every protocol first, so traffic measured before the reset cannot land in the account after it.
2. Set `users.used_up` and `users.used_down` to 0 and `last_reset_at` to now.
3. Sudoku: rebase the core's own monthly quota — `dataOffsetGb = used bytes reported by the controller`, and `data = quota + dataOffsetGb`. Without this, the core would keep the user blocked by its old counter. When the controller cannot report the usage, the result for Sudoku is `ok: false` with the reason.
4. Re-sync every adapter, so an account that was limited becomes usable again.

The response lists one result per protocol (`panel`, `xray`, `mtproto`, `sudoku`). The Users page shows an error toast when any protocol failed. Periodic quota resets run through the same path (`applyPeriodicResets` → `resetUsersTraffic`), so a scheduled reset also rebases Sudoku.

Manual blocks and suspension are not touched by a reset.

## What is not covered

- Traffic between two Sudoku reads (up to one traffic tick) is lost if the core restarts in that window.
- The core resets its own monthly counter on its own schedule; the panel offset is not adjusted for that, so a user may get a small extra allowance in the month the core resets. The panel's own quota check still applies.
- Sudoku is attached to the panel account by alias, not by a foreign key. Renaming a panel user makes the old Sudoku user orphaned until the next sync creates the new one.
