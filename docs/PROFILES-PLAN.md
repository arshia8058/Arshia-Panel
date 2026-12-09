# Connection Profiles — plan and progress (target v1.5.0)

Branch: `feat/connection-profiles`. Main stays at v1.4.0 until every increment below is done and CI is green.

## Current state (v1.4.0)

- **Server side is per inbound.** `inbounds` table rows: `protocol` (vless|vmess|trojan|shadowsocks), `transport` (ws|httpupgrade|grpc|xhttp|raw), `path`, `settings` JSON (`security: none|reality`, `sni`, `target`, `modes`, `method`). Constants in `src/adapters/xray/config.ts` (`XRAY_PROTOCOLS`, `XRAY_TRANSPORTS`, `XHTTP_MODES`).
- **Client variants** are derived ad hoc in `clientVariants()` (`config.ts`): WS + WS-0RTT (`?ed=2048`), gRPC gun/multi (multi VLESS only), XHTTP modes (edge → packet-up only), raw → REALITY-Vision. Labels end up in remarks/share links.
- **Validation** was inline in `src/admin/routes.ts` (`inboundProblem`): SS only over WS; REALITY only VLESS raw/XHTTP; raw only with REALITY; gRPC path rule.
- **TLS** is not an inbound property: it comes from the endpoint (`Endpoint.tls`, the HTTPS edge that terminates TLS; `httpOnly` blocks gRPC/REALITY/MTProto there; `edgeXhttp` opt-in).
- **Subscriptions** (`src/modules/subscriptions/{routes,formats}.ts`) serialize `ConfigEntry` per client app (UA tailoring); QR from the same links.
- **Xray version**: `src/adapters/xray/binary.ts` (`xrayVersionOf`, pinned 26.11.9, verified download). No capability mapping.
- **UI** (`frontend/src/pages/Protocols.tsx`): add-inbound form hardcodes protocols and WS/HTTPUpgrade.

## Target design

- `src/profiles/registry.ts` — pure data + pure functions, no UI/DB/generator code:
  - dimensions `PROTOCOLS`, `TRANSPORTS`, `SECURITIES` (`none` = plaintext direct, `tls` = TLS at the HTTPS edge, `reality` = REALITY via the SNI gateway, direct only) + client `mode`.
  - `PROFILES`: every non-invalid combination, each with stable `id` (`<protocol>-<transport>[-<mode>]-<security>`, e.g. `vless-xhttp-stream-one-reality`), fa+en name, label (identical to pre-1.5 variant labels), required params, `status` (`supported` | `unsupported_on_host` + `reason`), `minXray`, `enabledByDefault`.
  - `validateCombo()` — the single validation (invalid combos never listed; host limits listed as unsupported with reason).
  - `availability(profile, xrayVersion)` — version gate with reason and upgrade path. Minimum versions cited from Xray release notes in code comments.
- Generators stay keyed by the dimensions (Xray inbound builder, share link / Clash / sing-box / Xray-JSON serializers) and look up the profile instead of re-deriving rules.
- `GET /api/admin/profiles` — registry + host status + version availability; the UI builds its option lists from it.

## Migration plan

- No schema change is required for the dimensions: inbound rows already store protocol/transport/security. A profile is (inbound row × client variant × endpoint security).
- Planned additive DB step (idempotent, next `user_version`): `profile_settings(profile_id TEXT PRIMARY KEY, enabled INTEGER)` seeded only for profiles currently produced, so the enabled set and every sub link are identical after upgrade (strict superset at most). Rollback-safe: older builds ignore the table.

## Increments

1. **DONE** — registry, `validateCombo`, version gating, `/api/admin/profiles`, admin inbound validation switched to the registry (same accepted set as v1.4.0; only the error text for raw-without-REALITY changed), unit tests (`tests/unit/profiles.test.ts`, incl. a check that every variant v1.4.0 generates maps to a supported profile with an identical label → no sub-link change). `npm test` and `npm run test:sqljs`: 168/168 each.
2. **PARTLY DONE** — `ConfigEntry.profileId` set for every Xray entry (`profileFor()` in `src/adapters/xray/service.ts`: REALITY → `reality`, HTTPS edge → `tls`, direct → `none`); subscription generation skips a variant whose profile is version-gated by the installed core (no change on the pinned 26.11.9 core: every current profile's minimum is ≤ 24.11.30). Done: `clientVariants()` labels come from `labelFor()` in the registry. TODO: skip/log gated inbounds in the server config; show profile names in stats/connection status; same gate in `services/core.ts` test/benchmark paths (lines ~544/607/679/901 use `clientVariants` directly).
3. **PARTLY DONE** — Add-inbound form now takes its protocol/transport options from `/api/admin/profiles` (supported + version-active WS/HTTPUpgrade profiles; same choices as v1.4.0); API test covers `/api/admin/profiles` and registry-backed inbound rejection. TODO: full profile table on the Protocols page (protocol → valid transports → valid security), unsupported profiles shown greyed with reason; user edit/renew per-profile view.
4. **DONE (unit level)** — migration adds `profile_settings(profile_id, enabled, updated_at)` (empty = all defaults → identical config set); `PUT /api/admin/profiles/:id {enabled}` (unsupported profiles cannot be enabled); Xray `buildConfigs` skips admin-disabled profiles. Test: simulated v1.4.0 schema → migrate twice → identical links; disabling one profile drops exactly its links; re-enabling restores the identical set. `configCount()` in `services/core.ts` now subtracts admin-disabled / version-gated profiles too. Protocols page has a "Connection profiles" card listing every profile with status/reason and an on/off switch for supported ones (UI not covered by an automated test).
5. **PARTLY DONE** — `scripts/real-connectivity.mjs` now fails unless every Connection Profile the test subscription offers passed a real Xray handshake and is supported+active in the registry (admin `/users/:id/configs` now returns `profileId`). TODO: make profiles that are selectable but not offered by default (e.g. non-REALITY XHTTP stream-one via the modes setting) part of the handshake run; then to iterate `/api/admin/profiles` and require a real Xray handshake for every `supported` profile; upgrade test from v1.3.1 and v1.4.0 release ZIPs → new build → rollback, comparing sub links.
6. **DONE on branch** — CHANGELOG 1.5.0, README (Persian) profile section, version 1.5.0 in package.json. TODO: release v1.5.0 (tag `pre-v1.5.0-backup` on main first).

## Notes / decisions

- REALITY gRPC: valid in Xray, but not served by this panel (never was; upstream recommends XHTTP stream-up instead) → `unsupported_on_host` with reason.
- gRPC over the HTTPS edge: edge speaks HTTP/1.1 to the origin → unsupported_on_host.
- Raw TCP without REALITY: needs its own port or a certificate → unsupported_on_host.
- QUIC/Hysteria2/TUIC are not Xray stream transports in this panel and need UDP → not in the registry dimensions (documented here, host has no UDP).

## Status at release (v1.5.0)

All increments above are in v1.5.0 except these, left deliberately for a later release:
- Traffic statistics stay per inbound (Xray counts per user email `u<id>.<tag>`; variants of one inbound share it), so
  there is no per-profile traffic figure. The user's config list shows each config's profile id (tooltip).
- User edit/renew still grant access by protocol (allowed protocols); renewing never changes links. No per-user profile
  selection.
- The add-inbound form creates WS/HTTPUpgrade inbounds only (as in v1.4.0); gRPC/XHTTP/REALITY inbounds are seeded.

Verified in CI on the branch (run 48266419666): unit/integration (node:sqlite and sql.js), real connectivity in the
container (every offered profile + XHTTP stream-one via the modes setting), HTTPS edge, upgrade v1.3.1/v1.4.0 → 1.5.0 →
rollback (10/10, 21 links identical, tailored v2rayNG subscription byte-identical).
