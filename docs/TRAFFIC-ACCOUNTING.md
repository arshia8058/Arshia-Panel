# Traffic accounting and expiry

One account has one quota (`users.quota_bytes`), one usage pair (`users.used_up`, `users.used_down`) and one expiry date (`users.expire_at`). Every protocol reports into that row.

## Where the usage comes from

| Protocol | Source | Shape | Reset of the source |
|---|---|---|---|
| Xray (VLESS, VMess, Trojan, Shadowsocks) | `xray api statsquery … -reset` per client email | delta since the previous read | the query resets the counter |
| MTProto | in-memory counters per user | delta since the previous read; the map is cleared on read | cleared on read |
| Sudoku | controller `GET /users` (per user `upTotal`, `downTotal`) | cumulative since the core started | the core resets the counters when it restarts |

## Sudoku accounting (v1.12.14)

- `CoreService.collectTraffic` reads the controller and maps each Sudoku user name (its alias) to the panel account through the stored **panelUserId**, never through the username. A renamed account and an alias with a  suffix are charged correctly, and a standalone account is never charged to a panel user.
- The last recorded cumulative counters are stored per panel user in `sudoku_traffic` (`up_total`, `down_total`).
- The recorded traffic is `counterDelta(current, previous)`:
  - current ≥ previous → the difference;
  - current < previous → the core restarted, so the current value is the traffic of the new epoch. Never negative, never a re-add.
- The first observation of a user stores only a baseline; traffic measured before the panel started tracking is not backfilled.
- The delta is added and the new baseline is written in **one database transaction** (`users.addTraffic` runs inside the same transaction), so a crash cannot record the same traffic twice.
- `collectTraffic` runs one at a time (a promise queue), so an overlapping tick cannot read the same counters twice.
- A failed or invalid controller read returns `ok: false` and a message. No traffic is recorded, the previous baseline and the account values stay, and `SudokuService.lastTrafficError` exposes the error. The panel raises a warning note and the Sudoku page shows the error.
- A Sudoku user that has no panel account (created directly on the Sudoku page) is not charged to any panel user.

## Access enforcement (v1.12.15)

- The panel user is the only access decision. `effectiveStatus` (status, expiry, shared quota, first-use) decides.
- `CoreService.syncAdapters` now also applies that decision to every Sudoku user that already exists in the core: suspended, expired, limited, or Sudoku removed from the account sets `blocked: true`; an active account clears it.
- The Sudoku user's `expiresAt` is the panel `users.expire_at`; the `data` quota is the panel quota (+ the reset offset).
- Missing Sudoku users are not created during a sync, so an ordinary sync never installs, starts or restarts the core.
- A block set by an admin on the Sudoku page is stored as `manualBlocked` in the Sudoku users file. A panel sync keeps it; only an admin unblock on the Sudoku page clears it. A panel-driven limit is stored in `blocked` only and is re-evaluated on each sync.
- After a core or panel restart the blocked flags are read from the Sudoku users file, so an expired or blocked user stays blocked. The core also enforces its own `expiresAt` every minute.
- The subscription and the native/YAML exports are only produced for a user that can connect; already-issued links stop working because the core blocks the user, not only because the link is hidden.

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

## Restart gap (documented limitation)

The Sudoku controller exposes counters that are cumulative **since the core started** and keeps them in memory; the
core does not persist history across a restart. The panel stores a durable baseline in `sudoku_traffic`, so a
restart is detected (new counter < stored baseline) and the new epoch is added from zero, never as a negative value
and never as a re-add of the old traffic.

What cannot be recovered: traffic that the core received **after the last successful read and before an unexpected
restart or crash**. That interval exists only inside the core process and no API returns it. The maximum gap is one
traffic tick (`TRAFFIC_INTERVAL`), plus the time between a crash and the next successful read. The panel reports a
failed controller read as an error; it does not fabricate the missing bytes.
