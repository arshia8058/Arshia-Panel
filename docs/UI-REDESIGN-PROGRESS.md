# UI Redesign — Progress Log

Mission: prove and fix the test slowness (not hide it), make the suite trustworthy, then redesign the
whole UI (M4–M8) and only then release. Nothing here is declared a PASS without a recorded run.

Repo: `/data/workspace/arshia-panel-fix` · branch `main` · origin `arshia8058/Arshia-Panel`.

---

## Phase 1 — Root cause of the slow/hanging tests (PROVEN)

### Instrumentation

Temporary timestamped logs were added to `sudoku.ts` (`ensureKeys`, `installBinary`, `syncUser`, the
private `download()` helper) — start time, end time and duration — and removed again after diagnosis.
No production change was kept from this step.

### What the logs showed (single run of `operators.test.ts`)

```
syncUser START     12
syncUser END        0
ensureKeys START   12
installBinary START 12   (installed=false, every time)
download START     24
installBinary END   0
```

Every user create/update reached `syncUser → ensureKeys → installBinary → download`, and **the real
HTTPS request to the GitHub release URL was issued on every run**:

```
download START  url=https://github.com/SUDOKU-ASCII/sudoku/releases/download/v0.5.2-1/sudoku-linux-amd64.tar.gz
download FAIL   status=618 msg="jwt:jwt-not-provided"
                headers={"server":"Varnish","via":"1.1 varnish, 1.1 varnish",
                         "x-served-by":"cache-iad-…, cache-fra-…","x-cache":"MISS, MISS", …}
                dur=169ms
```

The same URL, probed straight from the VM:

```
$ curl -L … /sudoku-linux-amd64.tar.gz
http_code=503 size=452 time_total=46.2   → body: "Error 503 first byte timeout" (Varnish)
$ node  (node:https.get, no timeout)
GET github.com        status=302 dur=25ms
GET release-assets…   status=503 dur=61335ms   ← 61 seconds
```

### Proven cause

* The default user selection includes the `sudoku` protocol (`allowedProtocols = [...ALL_PROTOCOLS]`),
  and `POST/PUT /api/admin/users` calls `core.sudoku.syncUser(...)` whenever the user has it
  (`src/admin/routes.ts` lines 297–299, 370–372).
* A fresh test data dir has no `bin/sudoku`, so `syncUser` (new alias) → `ensureKeys()` →
  `installBinary()` downloads the release tarball from GitHub (`RELEASE_URL`).
* **This VM's egress proxy answers that request with `618 jwt:jwt-not-provided`, and sometimes lets it
  through to the asset host which answers `503 first byte timeout` after 46–61 s.** The download never
  succeeds.
* `download()` has **no timeout**, so the call waits the full remote latency.
* `syncUser` runs inside `withLock()` — a serial queue (`this.opQueue`) — so one slow download blocks
  every later user operation.

### Why it looked like "18 unrelated failures"

It was one hang, not N bugs. The shared `beforeAll` never finished, so tests after it failed in
1–17 ms on half-initialised state (`expected 48318382080 to be 10737418240`, `expected null to deeply
equal {…}`, a history array missing its last entry). With `--testTimeout=120000` most of them passed
and the real cost became visible: individual requests taking 42 s and one scenario exceeding 120 s.

Conclusion: **the slowness is a real network download the tests were never meant to need — not a file
lock, not the database, not a concurrency deadlock.**

---

## Phase 2 — Test infrastructure fix (no production change)

* New `tests/helpers/sudoku-stub.mjs` — a test-only double for the external Go core. It answers only
  the two invocations the panel makes while managing users (`-keygen`, `-keygen -more <priv>`) and
  implements **no** Sudoku protocol logic.
* `tests/helpers/app.ts` now seeds `<dataDir>/bin/sudoku` *before* `createContext()`:
  * the **real** binary when `SUDOKU_BIN` (or `./data/bin/sudoku`) exists → real-behaviour suites run
    against the real core;
  * otherwise the stub → no test reaches the network.
* `installBinary()` therefore returns on its first line (`if (this.installed()) return;`) in the
  default run. **No production code was touched.**
* No test was deleted, skipped or weakened. The five suites that genuinely need the real core
  (`tests/services/sudoku.test.ts`, `sudoku-concurrency`, `sudoku-subscription`, `sudoku-backup-restore`,
  `sudoku-expired-access`) remain `describe.skipIf(!binReady)` and are reported as **skipped, not passed**.

Evidence the panel's real Sudoku path still runs under the stub (temp data dir after the operators run):

```
$ ls …/bin            → sudoku (1500 bytes, the stub)
$ jq length …/sudoku/users.json → 6
  aliases: a-u1, a-u2, owner-u1, b-u1, race-1, plain-msg      (keys stored encrypted, "v1:…")
```

`operators.test.ts` before → hang / 20 s timeouts; after → **13 passed in 1.40 s**.

---

## Phase 3 — Re-validation (real output)

| Gate | Result |
|---|---|
| `tests/integration/operators.test.ts` | **13 passed** (656 ms) |
| Integration subset (26 files) | **144 passed · 19 skipped** |
| Full suite `npx vitest run` | **56 files passed · 5 skipped (61)** — **443 passed · 31 skipped (474)** — 23.19 s |
| `npm run typecheck` (server + frontend) | exit 0 |
| `npm run build:server` | exit 0 |
| `npm run build:web` | exit 0 — 20+ page chunks, `✓ built in 2.21s` |

Skipped = exactly the five real-Sudoku-binary suites, each printing
`Sudoku core not found at …/data/bin/sudoku — set SUDOKU_BIN to run these tests (skipped, not passed).`

### The 48.3 GB vs 10.7 GB difference

Resolved, with evidence: `48318382080` = 45 GiB (the reserved amount the contract expects) and
`10737418240` = 10 GiB (only the *first* user existed). The assertion
`expect(c.reserved).toBe(45 * GiB)` now **passes** in the correctly set-up run, so the old number was an
artefact of the half-finished shared setup, not a credit-calculation bug. No production maths changed.

---

## Phase 4 — Fonts (M3 typography) — DONE

Restored only the font half of `a0b4315` (the whole commit was font work), which `590e689` reverted:
three source edits + three `@fontsource` devDependencies. Commit `812c472`.

* Vazirmatn (Persian, every Arabic-script glyph) · Instrument Sans (Latin UI/body) ·
  Alata (Latin headings) · Spline Sans Mono (identifiers/values).
* Licences: **SIL Open Font License 1.1** for all four, read from each package's `LICENSE`.
* Self-hosted only, no CDN — verified against the real build and the served page:
  * `dist/web/assets/*.woff2` → 14 files, every CSS `url()` same-origin, no `fonts.googleapis`/CDN host;
  * in the browser the page requested only `/assets/{instrument-sans|alata|vazirmatn|spline-sans-mono}-*.woff2`;
  * `document.fonts.check(...)` true for all four families.
* RTL and LTR both verified in a real browser: `dir=rtl, lang=fa` → body `Instrument Sans Variable`,
  headings `Alata`; `dir=ltr, lang=en` → same, mono `Spline Sans Mono`. Persian heading «داشبورد»
  renders with correct letterforms (screenshot reviewed).
* After the restore: `typecheck` exit 0, `build:web` exit 0, full suite still 443 passed / 31 skipped.

## Phase 5–9 — M4…M8: audit of what is already there — IN PROGRESS

The shell and design system are **not** greenfield: v1.15.0 (`e9be92a`) already ships design-system v2.
An audit against the current build (harness on `127.0.0.1:8799`, real backend, real data) shows:

**Already implemented (verified, not assumed)**
* Desktop rail with a collapsed state, mobile drawer, real hamburger (`aria-label="menu"`), mobile
  bottom nav with «بیشتر», permission-aware nav (`NAV` filtered by `p.permissions` / operator role),
  RTL/LTR, theme switch, language switch, logout, online/offline banner.
* Dashboard KPIs + charts read real data from `/api/admin/dashboard` (`traffic30d`, `liveRate`,
  `activeTunnels`, `online.count`, `services`, `protocolDistribution`, `health`) — 4 status cards.
* Responsive audit at 360 / 390 / 430 / 768 / 1024 / 1440 in **RTL**, and 360 / 1440 in **LTR**,
  on dashboard, users, protocols and settings:
  * **no document-level horizontal overflow anywhere** (`scrollWidth - clientWidth === 0`);
  * **zero genuine sub-28px touch targets** once the design-system switch (`h-5 w-9`, whose hit area is
    enlarged by a pseudo-element and was proven with `elementFromPoint` in an earlier session) is excluded;
  * the only remaining `scrollWidth` deltas are 2–5 px on decorative absolutely-positioned dots
    (avatar status ring, switch knob) — sub-6 px, no page scroll, not user-visible.

**Open items for the remaining phases (not started)**
* M4: `design-preview/` uses a topbar (`.topbar`, `--top:56px`) spanning the content column; the panel
  as built has a top bar **only on mobile**. Decide with the user whether a desktop topbar is wanted
  before adding it — it is not in the current shipped shell.
* M4: the earlier brief asked for **five** dashboard KPIs; the shipped dashboard has four.
* M5–M6, M8–M10: the per-page sweep (33 files under `frontend/src/pages`), the Users-page
  table/card/table-pagination rebuild, the full-width/locale regression pass on **all** 25 pages, and
  the release gate have **not** been done.

**Resume point for the next run:** start at Phase 5 (M4) — decide the topbar question, then work
`Users.tsx` (M5) → remaining pages (M6) → full 6-width RTL/LTR pass on every page (M8) → regression
(Phase 9) → release gate (Phase 10). Nothing may be published while any required gate is unrun or red.
