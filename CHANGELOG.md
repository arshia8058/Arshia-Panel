# Changelog

## [1.22.2] - 2026-12-28
Release hotfix: a fresh install no longer serves an empty subscription while Xray downloads/starts, and the release smoke test waits for the core instead of racing it. The v1.22.0 and v1.22.1 tags/releases exist but neither has an install ZIP attached (their Release workflows failed before the publish step), so v1.22.2 supersedes both — same protocol fixes, plus this.

- **Root cause (Release workflow #75, twice):** v1.22.0's honest issuance gating issued Xray configs only while the core was running or inside the restart grace after last running — a core that had never run issued nothing. On a fresh install the panel port opens before the Xray binary downloads, so the smoke test (which waited only for `/healthz` + READY, then immediately read the subscription) got zero links: `SMOKE FAIL: subscription empty`. The same empty window hit real users importing a subscription during first boot, which makes several clients wipe the profile.
- **Fix (panel):** bounded first-boot issuance grace — while the core is actively `installing`/`starting` for the first time, configs are issued for up to the same 5-minute bound (`ISSUANCE_GRACE_MS`, from the first start attempt); `error`/`stopped`/expired still issue nothing, so a dead core never hands out dead configs. The restart grace now also runs from when a long-running core leaves `running` for a restart, not from when it originally started.
- **Fix (scripts):** `smoke-release.mjs` waits (bounded 180 s, with the core state in the failure message) for `/healthz` to report `xray: running` before asserting the subscription; `real-connectivity.mjs` does the same in `--url` mode and after user creation / XHTTP mode changes, and its XHTTP-edge assertion expects the v1.22 `alpn=h2,http/1.1`; `upgrade-test.mjs` compares canonical config identity (protocol/credential/host/port/transport/path) instead of raw link strings, so intentional remark/order/additive-param changes between releases (⚠ no-TLS label, cleartext-last ordering, SS `mux=0`, ALPN list, VMess mode field) no longer read as lost configs — a lost or re-pointed config still fails.
- **CI #123 follow-up (same version, no tag yet):** the heavy jobs then failed on a missing MTProto `tg://` link (Altare real e2e 40/41, HTTPS-edge no-domain, and upgrade missing exactly the old `tg://proxy?server=127.0.0.1…` link). Root cause: v1.22.0's `mtprotoServes` required a publicly reachable host for every server, so when the explicit Direct address was private/loopback (host-allocated single-port address, `FORCE_HOST`, upgrade test) the Telegram proxy silently vanished while Xray configs on that same endpoint were issued. Fix: the Direct (auto) endpoint — the panel's own explicitly configured address — carries MTProto at that address like its Xray configs; the HTTPS edge / TLS fronts still never do, protocol/transport scope is still respected, unspecified addresses issue nothing, and custom server rows still require a publicly reachable host. The connectivity script's per-config Xray/fragment check also waited a fixed 1.5 s instead of for the client SOCKS port (curl exit 7 on slow runners) — it now waits for the port, retries once, captures the client log, and asserts the fragment export really carries the fragment layer/params before driving traffic through it.
- **CI #124 follow-up (same version, still no tag):** Tests, Altare real-connectivity and Upgrade went green; the HTTPS-edge job's last step failed only on the TLS-Fragment export (`fragment #26 failed: HTTP ERR`, 60/61 — the same REALITY-Vision config passed 30/30 without fragment). Root cause: the export used the deprecated freedom-outbound fragment (`settings.fragment` + `sockopt.dialerProxy`), which Xray 26.11.9 warns is migrated to `streamSettings.finalmask.tcp` and which no longer passes REALITY traffic. Fix: `format=fragment` now emits the current form — `streamSettings.finalmask.tcp: [{ type: "fragment", settings: { packets, lengths: [length], delays: [interval] } }]` on the proxy outbound itself (applied after TLS/REALITY), with no freedom dialer outbound. Older cores that do not know `finalmask` ignore the unknown key and still connect unfragmented, so the export degrades instead of failing. The connectivity script asserts the finalmask layer/params before driving real traffic through it.
- **Tests:** issuable matrix extended (first-boot installing/starting inside the bound, expiry, error/stopped/crashed/idle), an integration test that `configsFor` issues during first install and stops after the bound, an MTProto issuance matrix (Direct private/loopback serves, HTTPS/TLS/scope/custom-private excluded, loopback `tg://` end to end), and `format=fragment` render tests (finalmask layer + params on TLS and REALITY-raw configs, endpoint unchanged, no deprecated freedom dialer). Full suite on this host: **88 files passed / 6 skipped, 774 tests passed / 35 skipped**; typecheck and production build green. CI's heavy jobs (real connectivity, HTTPS edge, upgrade) cannot run on the maintainer host and remain CI-verified only.
- **Not verified in this release:** no real phone/client test and no live-server deployment were done from here — that verdict is the owner's on his phone. Prepared locally; publishing is the owner's call.

## [1.22.1] - 2026-12-27
CI hotfix: a background server probe can no longer crash the panel (or the test run) when it finishes after shutdown. The v1.22.0 tag/release exists but its Release workflow failed before attaching the install ZIP, so v1.22.1 supersedes it — same protocol fixes, plus this.

- **Root cause (Release workflow #74 / CI #121, Node 22):** creating a server fired `void core.checkServer(sv)` with no `.catch`. The probe can take up to 8 s; when the panel/test shut down and closed the database while it was still in flight, the result `UPDATE servers …` threw `database is not open` (`ERR_INVALID_STATE`, node:sqlite) as an unhandled rejection, failing the whole run and blocking the release ZIP. Reproduced locally with the addressing suites (2 unhandled rejections from `checkServer` after teardown).
- **Fix:** `PanelCore.stop()` sets a stopped flag (and clears timers properly); `checkServer` skips persisting its result after stop and tolerates exactly the closed-database error on its write/read paths — other DB errors still surface. `checkServers()` isolates per-server failures so one bad check cannot stop the rest or reject the background tick. The server-create route's background check now logs failures instead of dropping them unhandled.
- **Same class, audited and fixed:** connection poll (core start + connections route), GeoIP host resolution, scheduled-backup tick (a synchronous throw in the timer, e.g. closed-DB state write, could take the process down), Sudoku expiry enforcement, Telegram owner/operator bot loops and operator bot start/stop, and MTProto middle-proxy refresh — all now catch/log instead of rejecting unhandled. No behaviour change otherwise.
- **Tests:** new `tests/integration/check-server-shutdown.test.ts` (3): probe resolving when stop+DB-close lands mid-probe (including the route's own background probe), closed-DB write tolerated without the stop flag, and `checkServers` isolation. Full non-proxy suite: **85 files passed / 5 skipped, 758 tests passed / 31 skipped**, no unhandled errors; the addressing + shutdown suites also passed 3 consecutive runs. Typecheck and production build green.
- **Not verified in this release:** no real phone/client test and no live-server deployment were done from here — that verdict is the owner's on his phone. The three socket-level MTProto suites were not run on this host (it must not run a proxy; CI runs them). Prepared locally; publishing is the owner's call.

## [1.22.0] - 2026-12-27
Protocol audit fix release: the panel no longer hands out dead configs, and no longer calls itself healthy when a core is down. Default address routing changed back to `both`, so this is a minor version, not a patch.

- **Addressing (the "most protocols don't work" root cause):** the v1.21.0 edge-only default is gone — the default transport route is `both` again, and edge-only happens only when the admin explicitly saves it. A learned HTTPS name now only *adds* https configs, never removes the direct IP:port ones. The Settings UI can actually save `both` (it used to strip it to `{}` and fall back to edge), and saving one transport no longer forces the others to edge. An explicit `edge` route with the HTTPS server disabled / no usable HTTPS name / the transport out of HTTPS scope falls back to `both` with a warning instead of issuing zero ws/hu/xhttp configs (symmetric for `direct`). A user whose selection is `schemes=['http']` keeps the direct ws/hu/xhttp configs even under a global edge route, with a preview warning. HTTPS names keep their port and path prefix (`panel.example.com:8443/prefix` is honoured in Settings, env, learned names and custom servers); invalid names are reported, not silently truncated to :443.
- **Endpoint capability:** a TLS-terminating front (HTTPS name, custom CDN/TLS server, `linkTls`) is now treated as an edge everywhere, not only when `httpOnly` was set — it issues only WS/HTTPUpgrade/XHTTP-packet-up, never gRPC+TLS, REALITY@cdn:443, raw TLS or XHTTP stream-up. Pinned custom configurations are gated the same way, and benchmark/protocol-test variant selection uses the same rule. The direct-TLS config (VLESS raw + panel certificate) is actually generated now (it mapped to the wrong profile and was silently dropped).
- **Cleartext configs are labelled, not hidden:** direct no-TLS VLESS/Trojan configs (which newer Xray-core clients reject at load for public addresses) are still issued for older clients, but the remark carries `⚠ no-TLS`, catalog/addressing/preview warn in fa/en, and they sort last. The Profiles page remains the way to remove them entirely.
- **Honest core state:** Xray configs are issued only while the core is actually running (or inside a 5-minute restart grace after last verified running, so a transient restart does not make clients wipe the profile); a dead/uninstalled core contributes no Xray entries instead of a full dead subscription, and preview/catalog say so with a hard warning. The preview cache key includes core states. A failed Xray binary download retries with backoff instead of dying permanently at first boot, and the READY block reports per-core state ("panel ready ≠ protocols ready"). The default Xray version is pinned (26.11.9, the version the docs/tests already referenced) instead of "latest"; a cached binary of any other version is replaced deliberately, and a failed upgrade keeps the working binary.
- **Sudoku honesty:** `running` only after the controller and the listener both answer (new `starting` state; state drops when either dies). Binary install maps amd64/arm64, verifies checksum (pin / release sidecar / recorded hash) and a runnable probe before replacing, and replaces a corrupt/wrong-arch file instead of keeping it forever. The doctor can never say `ready` without a real client test (best is `attention`), warns that Sudoku needs its own reachable TCP port separate from the panel port (single-port hosts cannot serve it), and fails if that port equals the panel port. No Sudoku link is issued without a reachable public host (no more 127.0.0.1 or HTTPS-edge-name links). Changing the Sudoku port restarts the core first and reverts if the new port does not come up.
- **MTProto honesty:** health requires enabled + started + gateway present + a fresh DC probe (re-probed every 5 minutes; ad-tag middle-proxy path exempt). Test results expire after 24 h for MTProto and Xray — stale evidence is `not_tested`, never `fully_operational`. MTProto links are issued only for reachable, in-scope direct servers.
- **Admin actions tell the truth:** protocol toggle / inbound create-update-delete / Xray restart / config-health test return the real applied state and error instead of `ok` on failure. Duplicate REALITY/TLS SNI is rejected at inbound save (409), and the gateway routing table poisons a duplicated SNI/path key instead of silently letting the last inbound win. The protocol test is labelled loopback-only, and running it with cores down stores fresh failures instead of leaving a stale `ok`.
- **Gateway:** half-close no longer truncates tail bytes (FIN propagates after queued bytes flush, both ways). XHTTP is always handled per-request, so shared edge connections (any header style) cannot lose subsequent requests into a whole-connection pipe. Unmatched TLS is dropped explicitly and never falls into MTProto. REALITY SNI routing is unambiguous (exact match, or single-REALITY fallback; duplicates/ambiguity refused). gRPC propagates real status, reports `grpc-status:14` for a broken tunnel instead of fabricating `0`, closes the client stream on upstream close/GOAWAY instead of hanging, and both h2 sessions are pinged. Sniff timeouts are idle-based with long limits for trusted edge peers, and TCP keepalive/NoDelay is set, so pooled edge connections are not killed into 502s.
- **Client compatibility:** Clash REALITY entries carry `support-x25519mlkem768: true` and the server pins `minClientVer: '0.0.0'` (an empty value made newer Xray refuse Mihomo/sing-box/older clients). Clash drops dead Trojan-no-TLS and Trojan-HTTPUpgrade; SS-WS is `mux: false` + `udp: false` in Clash and `mux=0` in share links and sing-box. XHTTP ALPN is `h2,http/1.1`. VMess XHTTP mode rides in the standard `type` field. v2RayTun/V2Box are recognised, and an explicit `?format=` is honoured without UA tailoring. The Xray JSON subscription uses the current flat outbound format (no legacy `vnext`/`servers`), and the connectivity scripts were updated to match.
- **Tests:** new suites for addressing policy (unit 9 + integration 10), core honesty (unit 18 + integration 10), subscription formats (17), gateway audit (21; 16 of them failed against the pre-fix code) and settings parsing (3), plus updated expectations where behaviour intentionally changed. Full non-proxy suite: **82 files passed / 5 skipped, 734 tests passed / 31 skipped**. Typecheck and production build green.
- **Not verified in this release:** no real phone/client test and no live-server deployment were done from here — that verdict is the owner's on his phone. The three socket-level MTProto suites were not run on this host (it must not run a proxy; CI runs them), the Sudoku arm64 asset name follows the amd64 naming pattern and is unverified against upstream, and the UI was typechecked/built but not clicked in a browser. Nothing was pushed, published or deployed from this environment; this version was prepared locally for the owner's approval.

## [1.21.1] - 2026-12-21
Nodes that actually save what you typed, a panel that answers its buttons, and a dashboard you can read.

- **Node fixes (root causes, all reproduced in tests):** editing a node's locations was silently dropped (`update()` never read `patch.locations`) — locations now diff by code, kept rows keep their id and assignments, removed codes unassign cleanly. Every edit used to force a full rediscovery (login + identity + node-info + GeoIP, synchronously) because `credsChanged` was true whenever the form sent a username; rediscovery now runs only when the normalised URL, the username or the password really changed, and a note-only edit no longer wipes status/version/country. "Test connection" while editing sent an empty password and always failed validation — it now tests with the stored password server-side (`nodeId` on `POST /api/admin/nodes/test`). A cached session rejected with 401/403 is now classified `auth`, dropped and re-logged-in exactly once (previously only a login 401 counted, so syncs failed until the 5-minute cache expired); concurrent operations share one in-flight login instead of stampeding the remote's login rate limit, and a 429 no longer triggers a retry login. Create/update store the normalised URL and duplicate-check against it (`https://x.com/` vs `https://x.com` is one node); DNS resolution times out at 5 s; IPv6 private ranges are checked numerically (`fe80::/10`, `fc00::/7`, `::ffff:<ipv4>`); a TOTP panel now says so instead of "no session cookie". A disabled node's assignments no longer keep a stale `ok`, and if creating the remote account succeeds but fetching its configs fails, the remote id and secret are already stored, so the retry updates that account instead of creating a second one. Location flags render again (uppercase codes were rejected by the flag component).
- **http node addresses:** a node may now be added as `http://host:port` (e.g. `http://1.2.3.4:2053`) as well as `https://…`. For http the port is mandatory — without it the address is refused with «برای آدرس http حتماً پورت را هم وارد کنید، مثل http://example.com:2053», and the form shows both forms with that note. Private/loopback targets still need the explicit `ARSHIA_NODES_ALLOW_PRIVATE` opt-in; nothing about the SSRF guard was weakened. Note http sends the node password unencrypted — prefer https where the destination has it.
- **Panel speed:** a mutation no longer clears the whole GET cache (every button used to make every page refetch from zero); invalidation is targeted to the mutated resource plus the dashboard. `useApi` ignores stale responses when the URL changes, resets state per URL, and polls never overlap. Requests have a client-side timeout (20 s reads, 35 s writes, longer for backup import/restore and panel update) instead of spinning forever. Node toggle/delete/save/test show pending states, the toggle flips optimistically and reverts on error, save/test/close cannot race, and node-user search is debounced.
- **Dashboard declutter:** the top is status + traffic + users; sessions/configs/services/protocol status, activity/notifications, and server specs/resources/ports moved into three collapsed «جزئیات بیشتر» sections with summary counts — nothing was deleted, and Resources/Ports now lazy-load and only poll while their section is open. The status strip reads the real Xray state (it compared an object to a string and always said «نامشخص») and the services count is computed instead of a hardcoded `3/4`. Charts are memoised.
- **Tests:** new `tests/unit/nodes-service.test.ts` (10) and extended `tests/unit/nodes-client.test.ts` (http with/without port, IPv6 ranges, TOTP order, 401/403 classification, login dedupe, session retry, locations diff, duplicate normalised URL, secret/id preservation). Full suite minus the three socket-level MTProto suites (this host must not run a proxy), after rebasing onto v1.21.0: **77 files passed / 6 skipped, 660 tests passed / 35 skipped** (Sudoku core + opt-in CDN live). Typecheck + production build green.
- **Not verified in this release:** no real internet-hosted node was linked from here (node tests run against local stub panels), the UI was typechecked/built but not clicked in a browser, and nothing was deployed or pushed from this environment.

## [1.21.0] - 2026-12-19
Address routing by transport: when the plain HTTP address is filtered, the panel no longer hands out dead links.

- **Problem:** every enabled server produced a config for every inbound it could carry, so the subscription held both the `https://name:443` variant and the plain `Direct` (HTTP, panel port) variant of WS / HTTPUpgrade / XHTTP. Once the HTTP address is blocked half the list is dead, and there was no way to say "WS over HTTPS, TCP over the direct IP".
- **`servers.transports`** (migration 20, additive, default `[]` = all): a server can be scoped to the transports it really carries; enforced per inbound and editable on the Servers page.
- **`settings.network.transportRoutes`** — per transport `both` | `edge` | `direct` (Settings → Network → *Address per transport*). With an HTTPS name configured the default is `edge` for the transports the edge can carry (`ws`, `httpupgrade`, `xhttp` when `xhttpOnEdge`), so those configs come only as `https://name:443`; without an HTTPS name, and for `raw` / `gRPC` / `REALITY`, it stays `both`. REALITY inbounds are never steered by the policy. An explicit `both` restores the duplicates.
- **`GET /api/admin/addressing`** (`dashboard.read`): per transport the policy, edge capability, the addresses that serve it, https/direct config counts **measured from the generated configs**, and warnings (edge routed for a transport the edge cannot carry, HTTPS name missing, HTTPS/Direct server disabled). The catalog carries the same warnings. No new migration, no protocol or transport removed.
- **Pinned configurations** (Configurations page) follow their server's transport scope and the policy; an explicit `overrides.address` stays standalone so existing overrides keep working.
- **Sponsored channel (MTProto ad tag):** `POST /api/admin/mtproto/sponsored-check` runs the real path (tag → ME config → middle-proxy pick → nonce + handshake) and the MTProto page shows each stage with its own result, plus a 4-step setup guide; the direct-relay handoff after a failed middle-proxy attempt now removes the handlers it installed and clears the idle timer. `docs/SPONSORED-CHANNEL.md` is the text guide. Protocol side, the WS 0-RTT early-data link and Clash raw-TCP output changed on the protocol branch.
- **Tests:** new `tests/integration/addressing.test.ts` (11: default https-only with port 443, explicit `both`, edge/direct per transport, edge-incapable `raw` + warning, measured report, custom server scope, invalid transport rejected, pinned configuration out of scope, `linkTls` counting, disabled-HTTPS warning). Full non-proxy suite **76 files / 643 passed, 23 skipped**; typecheck + build green.
- **Not verified here:** no real client connected over a real domain/edge; the middle proxy handshake was only exercised against the fake ME in the unit suite; the UI was typechecked/built, not clicked in a browser; the CDN behaviour of XHTTP over the edge is untested.

## [1.20.0] - 2026-12-17
Multi-node, actually: a node now has its own real country, its own users, and can serve a user **without** the main server.

- **Root causes that made multi-node unusable (all four reproduced first, on real panels):**
  1. **No node location at all.** `nodes` had no address/country columns and `GET /api/admin/nodes` returned no `ip`/`country`; the "country" was only the two-letter code an operator typed, and discovery never ran at registration (status stayed `unknown` until someone pressed Test).
  2. **The main server always generated configs.** There was no concept of a config source: a user created with only node NL received **22 configs — 11 from the main server plus 11 from the node**. Selecting a node never excluded the local panel.
  3. **Node users were unlinkable.** Mapping was by username only, and an account that already existed on the node made every sync fail with 409 forever ("press connect again" never worked), so that user could never receive a node config.
  4. **Node accounts got quota 0 = unlimited.** The client sent `quotaBytes`, the remote API expects `quotaGb`; every account this panel created on a node silently had no quota.
- **Real node country** (migration 19, additive): `ip`, `country_code`, `country_name`, `geo_state`, `geo_at`, `public_url`, `location_source`, plus a self-description endpoint `GET /api/admin/node-info` on the destination. Detection order: what the node reports about its own public address → GeoIP of the address it serves with → GeoIP of the address we dial. A failed lookup is stored as **`unknown`** and rendered as «کشور نامشخص»; no country is ever guessed. `ARSHIA_NO_GEOIP=1` disables the providers (and only that switch applies to the real service, not to an injected test resolver).
- **Per-user config source** (`config_source`: `local` | `nodes` | `both`, default `both` = previous behaviour): a node-only user is served exclusively by its assigned nodes — no local entry, no Sudoku link, no fallback. `core.configsFor()` honours it for subscriptions, the admin config list, QR and preview. Node-only creation is refused without a node, refused when no node answers (instead of leaving an empty account), and the last node cannot be unassigned. `config-preview` accepts `configSource`/`nodes` so the create dialog no longer reports a local count for a node-only user.
- **Node user identity:** mapping now uses the `remote_user_id` this panel recorded (username only as a labelled fallback), a 409 adopts the existing account and updates it instead of failing, and the node's own users view shows remote id, local id, quota, expiry and status per node.
- **Correct quota/expiry on the remote:** the client sends `quotaGb` + absolute `expireAt`; a 3 GiB / 5-day user really is 3 GiB / 5 days on the node.
- **Session cache per node (5 min, re-login once on rejection):** every config fetch used to log in again, and the remote's own login limiter dropped the third node of a three-node request — one node's configs disappeared from an otherwise fine subscription. Measured before the fix in the new suite: 22 delivered links instead of 33.
- **Tests:** new `tests/integration/multi-node-e2e.test.ts` — three real panels on loopback (NL/SE/DE) plus a dead node and an unresolvable one, 23 scenarios: discovery/identity, per-node country (including the `unknown` case and a declared label that contradicts it), per-node user lists, node-only NL / SE / DE / NL+SE / all, `?node=` and `?source=` scoping, no main-server address anywhere in a node link, partial failure (one dead node), node-only refusal when nothing answered, adoption of a pre-existing account, per-node quota/expiry, and delete/edit isolation. **Full suite: 74 files, 612 passed / 0 failed, 23 skipped** (19 Sudoku need `SUDOKU_BIN`, 4 opt-in CDN live). Typecheck + build green.
- **Real geolocation exercised:** the production `GeoService` (provider consensus, no injection) returned `8.8.8.8 → us`, `1.1.1.1 → au`, `185.143.234.10 → ir`, `45.13.60.1 → fi`.
- **Not verified in this release:** no internet-hosted node (HTTPS, a different real server) was linked — the three-node scenario ran on three real panels over loopback with distinct public addresses and the country lookups were verified separately; the UI flow was not clicked in a browser this time (only typechecked/built); the socket-level MTProto suites were not run here (this host must not run a proxy; CI runs them).

## [1.19.1] - 2026-12-16
Multi-node: the configs of a user now really come from the nodes that user is assigned to.

- **Root cause:** `core.configsFor()` — the single source of every subscription, config list and QR code — only built entries from the local adapters. The node client existed but nothing called it, so every delivered link pointed at the main server even when Netherlands/Sweden/Germany panels were assigned. Remote users were invisible and a node's failure lost its error kind.
- **Config generation:** each assigned, enabled node's configs are fetched from that node's own admin API and appended as normal entries (`source = { nodeId, nodeName, location }`, remark `NL · Panel NL · …`). Remote links are parsed so Clash, sing-box and Xray-JSON output work unchanged; the same link from two assignments is emitted once.
- **Node-scoped links:** `/sub/<token>?node=ID` returns only that node and never falls back to the local panel; `?source=local|nodes` selects one side. Disabled or failing nodes contribute nothing while the rest of the list stays intact.
- **Identity and errors:** migration 18 (additive) adds `instance_name` and `last_error_kind`; a test stores what the remote reports about itself and whether the failure was auth, network, api or timeout — shown on the Nodes page instead of one flattened message.
- **Node users:** `GET /api/admin/nodes/:id/users` proxies the node's own user list and marks each account `linked` or remote-only; the Nodes page has a Users dialog, and node configs are badged with their flag in the user detail. The endpoint requires `servers.manage` (the operator gate keeps operators out of node management, and a node's user list spans every operator's accounts).
- **Tests:** new `tests/integration/nodes-configs.test.ts` (two real panels with distinct addresses: local vs node source, `?node=` never returning the local address, Clash `server:` per node, dedupe, source-tagged admin list, remote-only user, disabled node) and a three-node config-delivery test. Full suite **589 pass / 0 fail** (23 skipped: 19 Sudoku need `SUDOKU_BIN`, 4 opt-in CDN live); typecheck + build green.
- **Not verified here:** real internet-hosted panels in different countries (test panels are loopback with distinct addresses), the socket-level MTProto suites (this host must not run a proxy; CI runs them), and a production deployment — none was performed from this environment.

## [1.19.0] - 2026-12-16
Multi-node: one panel drives several panels, each in its own location.

- **Node registry** (migration 17, additive): `nodes`, `node_locations`, `user_nodes`, `node_ops`. A node is another Arshia-Panel reached through its real admin API — login, `/api/auth/status`, create/update user, fetch that node's own configs. No existing table or row is touched; an upgraded database keeps every user, token, quota and expiry (verified against the real v1.18.1/v1.18.2/v1.18.3 fixtures).
- **Locations:** a node can carry several ISO locations; a user's assignment stores node + location separately, so one panel is not assumed to be one country.
- **User creation:** `POST /api/admin/users` accepts `nodes: [{ nodeId, locationId? }]` and returns a per-node verdict (`ok`, `detail`, `remoteUserId`, `configs`) beside the created user. The local user is created and flushed **before** any node is contacted: a dead node is recorded and reported, never undoes the local user, never blocks the other nodes, and never changes traffic, expiry or quota.
- **Idempotency:** the remote id is stored per assignment; a retry PUTs the same account and a remote 404 recreates it once with the same stored secret — repeated sync cannot create a duplicate.
- **Parallel fan-out:** nodes are contacted concurrently, so one unresponsive node costs one 12 s timeout instead of N × 12 s (measured: 10.0 s with three dead nodes, previously ~30 s).
- **Users list:** per-user node chips (name + location flag + status dot), a multi-node badge, and `nodeId` / `nodeMode=multi|none` filters — served by two extra queries per page (245 users / 10 nodes: 1.1 ms median).
- **User detail:** a Nodes tab showing each assignment's node, location, live status, remote id, last sync and last error, with add / remove / re-locate against the real API.
- **Security:** node credentials are encrypted with the panel's SecretBox and never returned by the API, the event log or the `node_ops` audit; targets must be HTTPS, private/loopback addresses need an explicit `ARSHIA_NODES_ALLOW_PRIVATE`, every DNS answer is checked, redirects are refused, responses are capped at 1 MiB and every call times out at 12 s. A panel with TOTP enabled cannot be linked and says so.
- **Tests:** 577 pass, 23 skipped (19 Sudoku suites need the real core via `SUDOKU_BIN`, 4 opt-in CDN live). New: `tests/integration/nodes.test.ts` (real second panel), `tests/integration/nodes-three.test.ts` (three real panels on loopback, migration on a real v1.18.3 database), `tests/unit/nodes-client.test.ts` (URL policy, redirect refusal, 12 s timeout).
- **Not verified here:** real internet-hosted panels in different countries (the test panels are loopback), the socket-level MTProto suites (this host must not run a proxy; CI runs them), and a production deployment — none was performed from this environment.

## [1.18.9] - 2026-12-16
Sudoku link cache (done correctly) and the MTProto middle-proxy handoff.

- **Sudoku performance:** per-user links are cached again, but keyed by *everything the output depends on* — user id, the user's private key, the advertised `host:port` and the master key — and the map is cleared on every `users.json` write, port change or re-key. v1.18.6's cache (removed in v1.18.7) could hand out a link minted for another host or key; this one cannot serve a rotated, blocked or moved user. Every subscription/config request used to spawn the core binary synchronously (30 s timeout) to mint the same link; measured with a stub core: **2.08 ms → 0.049 ms per link (≈42×, 60 spawns → 1)**. The real Go core is heavier than a stub, so the production saving is larger.
- **MTProto middle-proxy fallback:** the relay now detaches its own `error`/`close`/`timeout` listeners before handing the socket to the direct relay (they were anonymous wrappers, so the old `removeListener` calls never matched) and clears the middle idle timeout. A later client error used to close the relay a second time and stamp the wrong close reason.
- **Audit notes (read-only pass):** `npm audit --omit=dev` → 0 vulnerabilities; CSP, HSTS (behind TLS), X-Frame-Options, COOP and nosniff headers present; session cookie is `httpOnly` + `SameSite=strict` + `secure` when the edge terminates TLS; every query is a prepared statement (the dynamic `SET` lists in CDN/connection filters use fixed column names, never request keys).
- **Tests:** 546 pass, 23 skipped (19 Sudoku suites need the real core via `SUDOKU_BIN`, 4 opt-in CDN live tests). New `tests/unit/sudoku-link-cache.test.ts` proves the memoisation *and* the invalidation (endpoint change, user write, block).
- **Not verified here:** the three socket-level MTProto suites (`mtproto-proxy`, `mtproto-stability`, `middle-proxy`) — this host must not run a proxy of any kind; CI runs them. Real Sudoku core traffic also needs a host where the core may run.

## [1.18.8] - 2026-12-16
MTProto proxy stability, rebased onto v1.18.7 (the current release line).

- **Idle reaping (the "connects, then nothing works" cause):** a session that has moved no bytes in either direction for `mtproto.idleTimeoutMs` (default 180 s; Telegram pings every 30–60 s) is now closed, on both legs and on the middle-proxy path. Before, a phone that changed network left a socket open with no FIN until TCP keepalive gave up minutes later, and since the device limit counts live sessions the same user's reconnect was **refused**.
- **Stale-slot eviction:** when a user's session limit is full, the stalest session that has been silent for at least 45 s is evicted so the live reconnect is admitted. A session that is still moving bytes is never evicted — the limit still holds.
- **Backpressure, both directions, both paths:** `write()` returning `false` now pauses the reader (`pause()`/`drain()`) on the direct relay **and** on the middle-proxy relay, in both directions. Before, a fast sender against a slow peer buffered the whole stream in the panel's heap → GC pressure → bursts of latency and finally drops (the "gets slower the longer it runs" symptom). A client that floods before the middle proxy answers is capped at 2 MB instead of growing without bound.
- **Log volume:** ordinary closes are counted (`ordinaryCloses`) instead of written as one row per connection, and opens are summarised once a minute instead of one row per accept — logging no longer scales with connection count, which is exactly when the event loop is busiest.
- **Monitoring:** `/api/admin/mtproto` (and the «پایداری» card) reports uptime, active, peak, total, idleClosed, staleEvicted, rejectedByLimit, the live thresholds and middle-proxy state from the adapter itself.
- **Not verified here:** the socket-level harness (`tests/unit/mtproto-stability.test.ts`) was **not** executed on this host, which is not allowed to run a proxy of any kind, not even a loopback one. Typecheck and web build pass. Run `npx vitest run tests/unit/mtproto-stability.test.ts` on a host where the proxy is allowed before treating this as behaviourally proven.

## [1.18.7] - 2026-12-15
Sudoku link-cache fix release.

- **Sudoku links:** removed the in-memory `linkCache` in `SudokuService.exportUserLink()` (introduced by v1.18.6 commit 99b5f8c) so each config request regenerates the per-user `sudoku://` link from the current host and user key. The stale cache could hand out a link for a different host/key and break proxy traffic.
- **Doctor:** handshake log signature changed from `/fallback/i` to `/fell back|fallback to/i` to avoid a false WARN on normal startup lines that merely contain "fallback".
- **Verified:** production Sudoku traffic tested end-to-end (Mihomo 1.19.32 client, download 2 MB, upload 256 KB, origin 147.135.104.222) attributed to the test user; `diagnose` overall `ready`; 14/14 protocols OK. Data directory restored from backup (admin password, user config, usage counters preserved).
- **Tests:** build (server + web) and typecheck pass.

## [1.18.6] - 2026-12-15
Operator credit and performance fixes.

- **Operator credit:** legacy credit counters use MAX and in-flight GETs are discarded; operator credit is preserved across periodic resets and cleanup timers are tracked.
- **Performance:** per-user Sudoku links are cached in `SudokuService.exportUserLink()` to avoid repeated binary spawns on config requests.
- **Tests:** full suite passes with these changes.

## [1.18.5] - 2026-12-15
Phase 4 + 5 audit: real upgrade paths, backup overwrite fidelity, rollback and final checks.

- **Real upgrade tests:** `tests/integration/phase4-migration.test.ts` upgrades authentic databases created by the real v1.18.1, v1.18.2 and v1.18.3 code (schemas 14, 15 and 16) to v1.18.4+. It checks users, credentials, subscription tokens, traffic logs, archive rows, `created_by` (including the v1.18.1 orphan repair), `quota_released`, owner/operator credit and a second migration run for idempotency. The fixtures keep their throwaway test keys (`.db.key`) so the encrypted columns stay readable, as in a real data folder.
- **Backup overwrite fix:** overwriting an existing user from a JSON backup now removes that user's old `traffic_logs` buckets too. Before, every overwrite left orphan traffic rows behind and inflated lifetime/dashboard/analytics totals while the old id was gone.
- **Create rollback fix:** when a create request fails after the insert, the cleanup no longer writes a deleted-user `usage_archive` row for a user the admin was told never existed.
- **Sudoku retry:** a user delete whose Sudoku core call fails is queued in settings (`sudoku.pendingDeletes`) and retried by the periodic reconcile. Reconcile also blocks a core account left behind after sudoku was removed from a user. Both Telegram bots (owner and operator) now push suspend/reactivate/renew/reset-usage to the Sudoku core like the panel does.
- **Operator bot text:** help/status/users/user replies use real newlines instead of a literal `\n` sequence.
- **UI:** the Edit user dialog button now says "Save changes" ("ذخیره تغییرات") instead of "Create user".
- **Tests:** new `tests/integration/phase4-audit.test.ts` (overwrite traffic/credit, failed-create rollback, bulk renew rollback, 400 GiB credit lifecycle and report consistency, corrupt snapshot restore, bot newline/Sudoku sync, Sudoku delete retry, database integrity). With the real Sudoku binary (`SUDOKU_BIN`), all 31 previously skipped Sudoku tests pass; the suite's only skipped tests are the 4 opt-in live CDN tests.

## [1.18.4] - 2026-12-15
Phase 3 audit: permissions, atomic bulk actions, Sudoku sync and analytics.

- **Security:** the raw Sudoku core users API (GET/POST/PUT/DELETE) now needs `protocols.manage`, and the operator route gate no longer allows the `/api/admin/sudoku` prefix. Before, an operator could manage Sudoku core accounts directly because it has `users.read`/`users.write`, bypassing ownership and credit.
- **Atomicity:** bulk `regenerate-token` runs in one transaction; a failure in the middle leaves every user on its old token.
- **Sudoku parity:** bulk suspend, reactivate, delete, set-protocols and renew now sync (or delete) the Sudoku core account like the single-user routes do. A failed sync is still logged, and a new periodic reconciliation pushes panel state into the core again every 5 minutes and heals the divergence.
- **Analytics:** the per-user report includes deleted users with their traffic from `traffic_logs` and the archive, so the rows add up to the totals.
- **Tests:** new `tests/integration/phase3-audit.test.ts` (operator permission, token rollback and old-link invalidation, Sudoku bulk sync and retry, deleted-user analytics, concurrent quota increases, idempotent migration).

## [1.18.3] - 2026-12-15
Phase 2 audit: backup fidelity, bots and bulk parity.

- Users JSON backup (version 2) now keeps operator ownership (by username), `quotaReleased`, `lifetimeUsed`, last activity, per-user `traffic_logs` and the deleted-user `usage_archive`. Restoring no longer moves users to the owner, drops usage history or frees reserved credit. A repeated restore is idempotent: traffic buckets are overwritten with the saved values, and archive rows are deduplicated by user + deletion time (migration 16).
- Full database snapshots already keep all of this; a new test restores the pre-snapshot credit, ownership, archive and traffic logs and checks them byte for byte.
- Owner Telegram bot `/renew` now reserves the operator credit again for an expired operator user (same rule as the panel). Both bots revoke active connections on `/suspend`. The operator bot `/credit` shows consumed bytes.
- Operator summary shows live usage plus archived usage of deleted users, matching `credit.consumed`.
- Bulk renew sets `activated_at` like a single renew.

## [1.18.2] - 2026-12-15
Business-logic audit: usage credit and history.

- Deleting a user (single or bulk) no longer erases its traffic history. The rows stay in traffic_logs and the usage is written to the append-only `usage_archive` table (migration 15).
- Traffic a user already consumed stays charged to its operator. Credit is now `total - reserved - consumed`: expired users keep their used bytes charged, deleted users keep them charged through the archive. Free credit can no longer jump back to the full 400 GiB after a user with real usage is deleted. A credit cut below reserved + consumed is refused (409).
- Dashboard lifetime traffic keeps matching real usage after a user is deleted.
- Deleting an operator moves its users back to the owner; the migration also repairs users that pointed at an admin that no longer exists.
- Bulk delete now uses the same archive path as single delete.

## [1.18.1] - 2026-12-14
Operator credit at creation.

- Settings → New admin now asks for the operator volume credit (GiB) and stores it in the same request. Before, an operator created there had 0 credit: every user creation with a real quota was refused with "operator credit is not enough", so no user and no quota were saved.
- The admins create API accepts `quotaGb` for the operator role only; any other role is refused. Only the owner sets it, and it can never be below the reserved credit.
- Verified with a real operator session: users of exactly 1, 5 and 10 GiB, an edit that moves only the difference (5 → 8 GiB), the reserved/free credit, the database row, and the subscription JSON all match. Admin creation is unchanged.

## [1.18.0] - 2026-12-14
**CDN management: real provider API, real DNS, no decoration.**
- New **CDN Management** section (`servers.manage`) with accounts, domains, DNS records, origins,
  nameservers, SSL and proxy state. Two providers ship: **Cloudflare** (API v4) and **ArvanCloud**
  (`napi.arvancloud.ir/cdn/4.0`). Adding a third is one adapter file plus one registry line.
- **Provider adapter layer** (`src/modules/cdn/providers/`): each adapter owns its URL, auth header
  and payload shape behind one `CdnProvider` contract and declares its real `capabilities`, so the UI
  only offers a control the provider actually supports.
- **Tokens** are verified against the provider *before* being stored, encrypted at rest with
  AES-256-GCM, and never returned by any endpoint (the API exposes `tokenSet: true` only). Provider
  errors carry the provider's status and message, never the request headers.
- **Nameservers**: the panel shows the NS the provider requires, resolves the domain's live NS from
  the host resolver and from 1.1.1.1 / 8.8.8.8, compares them set-wise, and reports
  match / partial / mismatch / unknown with a per-resolver breakdown. It states plainly that the NS
  change itself happens at the registrar and prints those steps — it does not pretend to do it.
- **DNS records** (A, AAAA, CNAME, TXT, MX, SRV) are read live from the provider and created, edited,
  deleted and proxy-toggled through its API. Nothing is mirrored locally, so the list is never stale.
- **Origins** (host, IP, port, protocol, proxy) are stored per domain and turn into the A/AAAA record
  the admin would create; multiple domains per account and multiple origins per domain are supported.
- **Error handling**: an `HttpError` that carries a 5xx is now returned with its own message instead
  of being masked as a generic 500 — a provider outage reads as "the provider answered 500", while
  genuinely unexpected faults keep the masked 500 + `ref` behaviour.
- Migration 14 adds `cdn_accounts`, `cdn_domains`, `cdn_origins`; additive and idempotent.
- Tests: 50 hermetic tests (adapters with a faked fetch, NS logic with injected resolvers, full HTTP
  integration incl. RBAC and token-leak checks) plus an opt-in `CDN_LIVE=1` file that probes the real
  APIs. No existing behaviour, config or subscription path was changed.

## [1.17.2] - 2026-12-14
**Subscription page polish.**
- The client-app grid mixed button widths — cards with a deep link had three actions, cards without had two — so the
  grid no longer read as a grid. Every card now keeps the same slot rhythm: the primary action (or a dashed
  "add manually" placeholder of the same shape) spans the row, copy/download split the rest evenly, and the action
  block is pinned to the card bottom so cards in one row line up.
- `theme-color` still carried the pre-v3 `#06090b` / `#f6f6f5`, so the browser chrome did not match the page; it is
  now `#08090b` / `#f4f5f6`.
- Measured on the running page: cards in a row share a height (225/225, 249/249), all 302px wide at 1100px, six
  visible cards at 390px, document overflow 0.

## [1.17.1] - 2026-12-14
**The subscription link page now speaks the same design system as the panel.**
- The public `/sub/<token>` page is a separate HTML document with its own stylesheet, so design v3 had not reached it.
  It now uses the same radius scale (`--r-xs`…`--r-2xl`, `--r-pill`) instead of the hand-picked 3/4/5/7px: boards and
  app cards are 14px with the same 1px top sheen, buttons 10px, chips 8px, status badges are pills, and the usage bar
  is 5px and pill-ended.
- Same palette: base `#08090B`, card `#0E1013`, raised `#131519`, the neon green `#39FF88` with near-black text on
  it, blue/amber/red kept, plus the violet token. The light mirror follows.
- Separators move from a drawn line to the soft seam so the ledger reads as one surface, and the QR popover now
  carries the same elevation as a panel dialog.
- No markup, link, format, QR, chart or copy behaviour changed. Verified on the served page: all v3 tokens present,
  no 3/4/5/7px radii left, and 6 boards / 21 config rows / 44 buttons / 14-day chart intact.

## [1.17.0] - 2026-12-14
**Design system v3 — "Obsidian Neon": deep black, neon green, soft corners everywhere.**
- **One radius scale.** `--r-xs`…`--r-2xl` (6/8/10/12/14/20px) is now the single source of truth, read by both the CSS
  component layer (`.card`, `.input`, `.chip`, `.board`, `.skeleton`) and the Tailwind radius utilities. Cards are
  14px, inputs and buttons 10px, nav rows 12px, modals and sheets 20px, badges are pills. The previous build mixed
  4/7/8/10/12/16px by hand, which is what made it read as square.
- **Palette.** The base is a true black `#08090B` with a stepped surface scale (card `#0E1013` → raised `#131519` →
  overlay `#181B1F`) and a recessed input tone. `#39FF88` neon green stays the only saturated fill; blue, amber and
  red keep their meaning, and **violet** and **cyan** join as complementary accents (violet/cyan/amber/blue mark
  protocol categories in the dashboard chart).
- **Legibility.** Text and seam contrast raised across `fg2/fg3/fg4` and `line/line-strong`; the dark theme was
  correct but faint on black.
- **Depth instead of drawn borders.** Every surface carries one 1px top sheen, elevation grew softer and larger for
  the things that genuinely float, and a subtle glass layer is used only for the mobile header and bottom bar.
- **Shell.** The rail is no longer a full-height slab: the desktop rail, the mobile drawer and the mobile bottom bar
  are floating rounded panels on the deep-black canvas. The drawer scrim blurs.
- **Controls.** Checkboxes are styled by the panel (rounded, neon fill, dark tick) instead of the OS default. All
  tables share one header treatment.
- **Dashboard.** The KPI figures are larger (19px) so the numbers lead, and the protocol chart colours each protocol.
- No route, API, permission or backend behaviour changed. The light theme mirrors the same spec.

## [1.16.3] - 2026-12-14
**Fix: «خطای داخلی سرور» when creating a user after updating from v1.13.x.**
- **Cause, reproduced.** v1.14.0 added `users.download_mbps` and `users.upload_mbps` inside the *body* of migration 7
  (the v1.12.0 step) instead of appending a new migration step. A database stamped at version 7..12 by v1.12.x or
  v1.13.x had already "run" step 7, so it never received those columns — and the migration runner only applies steps
  *after* `user_version`, so it never would. Every later user INSERT then failed with
  `table users has no column named download_mbps`: an HTTP 500, no user created. Reads kept working, which is why the
  configs of existing users were unaffected.
- **Reproduced on real upgrade data**: a v1.13.2 data directory + the v1.16.2 build answered
  `500 {"error":"خطای داخلی سرور","code":"ERR_SQLITE_ERROR"}`, and the log showed the exact SQLite message.
- **Fix.** A new migration step (13) re-asserts, idempotently, every column the earlier steps add (`users`:
  allowed_schemes/securities/transports, config_count, created_by, conn_limit_enabled, download_mbps, upload_mbps,
  quota_released, quota_msg_*, expiry_msg_*; `admins`: config_limit, quota_bytes). Any database is repaired on the
  next boot; a database that already has them is untouched. On the same v1.13.2 data directory the same request then
  answered 200 and the rows were written.
- Regression test: `tests/integration/upgrade-repair.test.ts` builds exactly that database (columns dropped, stamped
  back to 12) and asserts the repair plus a real create that lands in the database.
- Carried over from 1.16.2: the previous UI, the half-created-user rollback, and the self-identifying 500
  (`ref` + stack in the log).

## [1.16.2] - 2026-12-13
Previous UI restored, and user creation can no longer leave a half-created account.
- **UI.** The table and dialog redesign from 1.16.0 is reverted, at the owner's request: the interface is the
  v1.15.0 design-system-v2 UI again. No API, route, permission or capability changed, and the QR error message
  from 1.16.1 is kept.
- **User creation.** A create inserts the row in memory and only later writes it to disk (plus the activity row
  and, for an operator, the ledger entry). If a later step failed, the request answered 500 while the row stayed
  in memory and was persisted by the next unrelated write. All post-insert steps now run in one guard: on failure
  the row is removed and that removal is flushed, then the original error is raised. An operator's reservation is
  derived from the user rows, so removing the user frees the credit as well.
- **Diagnosing a 500.** Every server error now logs the message with its stack under `METHOD /path @ time #id`
  and returns that same short `ref` in the JSON body, so a 500 on a live box identifies itself instead of being
  an unactionable «خطای داخلی سرور». Nothing internal is returned to the client.
- Note: the reported «خطای داخلی سرور» when creating a user could **not** be reproduced on a fresh install, on
  the packaged build (node:sqlite), as owner or operator, through the upgrade path from v1.3.1/v1.4.0, or with a
  read-only data directory. The two defects above are real and in that exact code path; if the cause is something
  else, the crash now names itself in the log with its stack.

## [1.16.1] - 2026-12-13
Fix: «خطای داخلی سرور» when a config link is too long for a QR code.
- Every config link and the subscription URL are rendered as a QR code. The `qrcode` library throws when the text
  does not fit, and that exception escaped the route: `POST /api/admin/qr` answered **500** with the generic
  «خطای داخلی سرور» (reproduced with a ~3 KB link), and the public subscription page could fail the same way.
- A link is now encoded at error-correction level M and, if it still does not fit, at L. If neither fits, the admin
  endpoint answers **413** with a message the admin can act on («از دکمهٔ کپی استفاده کنید»), and the public page
  omits that one QR instead of failing. The QR dialog shows the message instead of an empty white box.
- Regression test: `tests/integration/qr-capacity.test.ts` — a normal link returns 200 + SVG, an oversized link
  returns 413, and the public helper returns an empty string instead of throwing.

## [1.16.0] - 2026-12-13
Consistent tables, and real dialogs where the browser's own prompt used to be.
- **No more `window.prompt`.** Seven actions (bulk and single renew, the Telegram proxy secret, the inbound
  path, the admin config limit and password) used to open the browser's native prompt: unstyled, LTR-only,
  page-blocking and unable to validate anything. They now open the panel's own one-field dialog — same
  question, right-to-left, Enter to submit, and a numeric field that refuses a value outside its range
  before the request is sent. The dialog is the same `Modal` every other form uses, so it keeps the phone
  sheet behaviour and the visual-viewport handling for the soft keyboard.
- **User list on the design-system table.** The list used a hand-rolled table; it now uses the shared table
  style — a real header row on the raised surface, hairline row separators, hover, a selected tint and
  right-aligned tabular numbers. The usage bar turns amber past 85 % and red at the cap, instead of always
  being green. Columns, filters, sorting, bulk actions, pagination and the row-click detail dialog are
  unchanged, as are the mobile cards below the tablet breakpoint.
- **Protocol tables on the same style.** Inbounds, Connection profiles and Per-config health all use it,
  so the three tables in Protocols read as one family instead of three.
- No API, protocol, permission or data change; nothing was removed.

### Not verified in this release
- The visual sweep of the remaining pages: only dashboard, users, protocols and settings were checked at
  360/390/430/768/1024/1440 px in both directions. The remaining pages still mix some older styling with
  the current tokens (they resolve to the same palette, so nothing is broken).
- The admin "config limit" dialog renders only for a non-owner admin; with a single owner account it could
  not be exercised. The reset-password dialog next to it, which shares the same code, was tested.

## [1.15.0] - 2026-12-13
Design system v2 — the whole panel, not just the dashboard.
- **Surfaces and depth.** One flat tone per screen is what made the previous build read as a mock-up: 75 hairline
  boxes competed on the same plane and 126 text nodes sat below 12 px. The token layer now has a real scale —
  app background → card → raised → overlay — with `--line-soft/--line/--line-strong`, a four-step text ramp
  (`fg/fg2/fg3/fg4`) and two shadows that are used only where something genuinely floats (dialogs, drawer).
- **Typography.** Persian text has a floor: every label is ≥11 px (was 8.5–10.5 px), body text 13–13.5 px, page
  titles 21–23 px, figures 27–34 px. Micro-labels stay mono and upper-case, but no longer at the cost of legibility.
- **Components.** Buttons carry exactly one primary action per view (accent fill, dark label) with quiet secondary,
  ghost and danger variants; cards lost the decorative accent bar and gained header typography; stat cards carry a
  tone rail; tables have a sticky tinted header, row hover, selected state and tabular numbers; badges are 11 px
  chips with a status dot; inputs gained hover/focus rings and an invalid state; dialogs sit on the overlay surface
  with a shadow, a sticky footer and the same sheet behaviour on phones; tabs use a real underline with a hover
  affordance; empty states got a proper illustrated circle instead of a bare box.
- **Shell.** Sidebar 244 px (64 px rail) with readable group labels, 36 px rows, an accent rail on the active item
  and a user chip with a presence dot; phone header 56 px with an online/offline pill, 52 px bottom navigation with
  real labels and a 280 px drawer that keeps the full menu.
- **Dashboard.** A status strip answers the first question (is the core running, how many sessions, live rate, users)
  before the traffic/users board, and live-rate figures are isolated with `dir="ltr"` so RTL no longer renders
  `B/s ۰` instead of `0 B/s`.
- Nothing was removed or stubbed: every page still talks to the same APIs, the redesign is styling plus the status
  strip, and the previous behaviours (permissions, RBAC, dialogs, forms, validation) are untouched.

## [1.14.0] - 2026-12-13
Four features: the public subscription page joins the panel's design system, a real Devices section, per-user
bandwidth caps, and an honest answer about Sudoku in Clash clients.
- **Sub Link.** `/sub/:token` is now built from the panel's own design language — flat hairline surfaces, the same
  palette (dark `rgb(6,9,11)` / light `rgb(246,246,245)`), the same radius scale, mono micro-keys, Vazirmatn first in
  the font stack — with a light/dark pair that follows `prefers-color-scheme`. It still renders only that user's own
  data: quota, expiry, links, MTProto deep link and the client-app catalog, never anything from the admin side.
  Verified at 390 px and 1440 px: `scrollWidth === clientWidth`, no control under 36 px.
- **Devices (`دستگاه‌های متصل`).** A dedicated section on top of the real connection data: *Active devices* and
  *Connection history*, filters by user and by exact source IP, per-row detail, per-session disconnect (through the
  core) and per-user "close everything". Connection id, start time, last activity, duration, bytes, protocol, real
  source IP and its country/ISP all come from the backend's own session records, so a tunnel is attributed to the
  user who owns the account — never guessed from a shared IP. The **client application is reported as Unknown**:
  the panel sees the transport, not the app, and guessing it from the protocol would be fiction.
- **Per-user speed limits.** Every user now carries `downloadMbps` / `uploadMbps` (0 = unlimited), independent of each
  other and shared by every device of that account — the limit lives on the account, not on a config, so adding a
  config cannot raise it. The **Sudoku core enforces them for real**: the panel writes the pair into the core's own
  config (`bandwidth: [download, upload]`), verified by test against the generated `config.json`. **Xray-core has no
  per-user rate limit at all** (only `connIdle`/`uplinkOnly`/`downlinkOnly` timeouts and buffer sizes), so for Xray
  configs the value is stored and shown but NOT enforced — the user form says so in plain words instead of pretending.
  Backup export/import carries the new fields.
- **Sudoku in Clash clients.** The Clash profile has always emitted mihomo's native `type: sudoku` (no fake node, no
  pretending it is VLESS/Trojan). The node is missing in FlClash because the Sudoku outbound only exists in mihomo
  **v1.19.31 and newer**, and FlClash ships its own bundled core: an older one silently drops the node. The Sudoku
  doctor now states that minimum version as an explicit step instead of leaving the user guessing; there is no
  legitimate compatibility shim, and the panel will not invent one.

## [1.13.2] - 2026-12-13
Hardening release from an adversarial audit of the public surface (login, sessions, API limits, transport).
- **A stranger can no longer lock the owner out.** The failed-login counter was keyed by username alone, so five bad
  passwords from *any* address locked the account for everyone — a free denial-of-service against the whole panel.
  The lock is now scoped to (account, source address); failures against one account from many addresses only add a
  capped, progressive delay (0–2 s) instead of blocking the real owner (verified: attacker 429, owner from another
  address 200).
- **A dedicated credential budget per address.** Login verifies Argon2id (19 MiB, two passes) on every attempt;
  the general 600 req/min ceiling would still let one host burn 600 of them a minute. `/api/auth/login` now allows
  20 attempts per address per minute, on top of the existing lockout.
- **A global API ceiling.** Per-address limits cannot stop a flood spread over many hosts, so a second limiter
  (`general.globalRateLimitPerMin`, default 3000/min) caps all API traffic together (measured: with the ceiling set
  to 100, a 160-request flood over 50 addresses was cut at the limit).
- **Transport.** `Strict-Transport-Security` is sent when the request is encrypted (direct TLS or a trusted edge
  announcing `X-Forwarded-Proto: https`), and the session cookie is marked `Secure` behind such an edge as well
  (it could previously arrive without `Secure` when nginx terminated TLS and `req.protocol` stayed http).
- **No version disclosure to strangers.** `/healthz` no longer names the running release; authenticated pages
  and `/api/admin/system` still report it. (Existing scripts that parse `version` from `/healthz` must read
  `/api/auth/status` or the authenticated API instead.)
- **Log hygiene.** A username carrying control characters can no longer forge extra log lines.
- Twelve new regression tests (`tests/integration/security-hardening.test.ts`) cover the lockout scope, the per
  address budget, the global ceiling, the 100-way concurrent login burst, HSTS/cookie flags, anonymous surface and
  the operator role boundary; `service-stability` was updated for the new `/healthz` contract.

## [1.13.1] - 2026-12-13
Mobile-touch correction found during the end-to-end audit of 1.13.0.
- **Switch hit area.** The toggle in the new design system was 36×20 px — small enough to mis-tap on a phone. Its
  visual size is unchanged, but a pseudo-element now extends the tappable area to roughly 48×32 px, so the protocol
  toggles on the Protocols page respond to a finger tap 6 px outside the switch body (verified in the running build at
  390 px with `elementFromPoint`).
- No other change: pages, API, data and configs are untouched.

## [1.13.0] - 2026-12-13
A new visual language for the panel — same palette, same features, a professional product surface.
- **Design system instead of a reskin.** One token layer now drives every surface: a flat hairline panel replaces the
  floating glass card (`backdrop-blur`, the gradient overlay and the 10–30 px drop shadow are gone), radii are one tight
  scale (3/4/5/7/9/11 px), the type scale is smaller and denser, and mono micro-keys (`OVERVIEW · ARSHIA-PANEL`,
  `TRAFFIC · 30D`, `SESSIONS`) carry the structural labels. The green accent, the near-black surfaces and every semantic
  colour are byte-for-byte the old values — measured in the running build (`bg rgb(6,9,11)`, `panel rgb(17,23,26)`,
  `fg rgb(236,240,238)`, light theme `rgb(246,246,245)`/white).
- **The dashboard is a ledger, not a card grid.** Three bands of hairline-separated cells: traffic (figure + 30-day
  totals + live rate + the 6-hour CPU/connection chart) beside the user breakdown with a composition bar; configs, the
  service vitals and the protocol mix; protocol status, recent activity and notifications. A fourth strip carries the
  live-session counters (`activeSessions`, `uniqueIps`, `rejected24h`, `shared`) that the API added in 1.12.x.
- **Sidebar and chrome.** 232 px rail (58 px collapsed) with numbered groups (01–04), a 2 px accent marker on the active
  item and no gradient; the mobile drawer keeps the same structure, and the bottom bar is a flat full-width strip with a
  hairline top instead of a floating rounded card. Permission filtering, the operator menu and the unread badge are
  unchanged.
- **Every primitive**, so all 20 pages inherit the language at once: `Button` (solid accent, no gradient/shadow), `Badge`
  (3 px chip with a status dot), `Tabs` (underline instead of a segmented pill), `Modal`/`Toast` (flat panels, no blur),
  `Card`/`StatCard`, `PageHeader`, `EmptyState`, `Pagination`, `Toggle`, inputs.
- **Legibility and touch.** Small labels moved from 10 px to 10.5–11 px, table headers are tracked caps, and the
  measured set of interactive targets under 28 px on a 390 px viewport is now empty (was three per page).
- **Light theme preserved** (same tokens) and verified in the running build, not just in CSS.
- No API, schema, config-key, permission or file-format change. Existing deployments upgrade by extracting the zip as
  before; `data/` is never touched.
- Tests: 425 passing, 31 skipped. NOT verified here: pixel review of the pages whose API responses could not be
  fabricated offline (connections, protocols, MTProto, benchmark, bot, update, monitoring, health, my-history, sudoku) —
  they share the same components and tokens, but were not rendered end-to-end in this environment.

## [1.12.24] - 2026-12-12
Release build for the smart subscription page (no functional change since 1.12.23).

- **Smart Subscription Import:** `/sub/<token>` now offers one card per client — 14 clients (v2rayNG,
  NekoBox, Hiddify, v2RayTun, Happ, FlClash, Clash Meta for Android, Clash Verge Rev, sing-box,
  Shadowrocket, Streisand, V2Box, Mihomo Party, NekoRay) — ordered for the detected platform and
  hidden behind an "all apps" toggle so the list stays short on a phone.
- **Copy and QR:** every card has a copy button for its own format; the subscription QR is real,
  downloadable as SVG, and each config keeps its own QR. Clients without a documented deep link
  (Mihomo Party, NekoRay) show the manual import path instead of a dead button.
- **Format validation:** each family is handed the format it can read — Clash cards
  `?format=clash` (Sudoku included), sing-box cards `?format=singbox`, the rest base64 — and a
  client never receives a protocol it cannot import (v2rayNG gets no Sudoku link).
- **Testability:** the page, its catalogue and the served script are covered by unit tests, including
  the QR cache bound (4000 entries, oldest evicted, concurrent requests collapse to one entry).
- **Regression and security:** full suite green, CSP/no-store/noindex unchanged, no token in logs.

NOT TESTED: deep links were not executed in a real app on a real device; the layout was verified in
Chromium at 360/390/768/1440 px and with Android/iOS user-agent overrides, not on phones.

## [1.12.23] - 2026-12-12
The subscription page now installs the profile instead of only listing links.

- **"Add to an app" section** on `/sub/<token>`: 14 clients as cards, ordered for the detected platform
  (Android / iOS / Windows / macOS / Linux) with an "all apps" button. Every card shows the format it
  needs, its platforms, a Download link and — where the app documents one — a one-tap Open button.
- **Only documented deep links are emitted**, each with its source in the catalogue: v2rayNG
  (`v2rayng://install-sub?url=`), NekoBox (`sn://subscription`), Hiddify (`hiddify://import/…`),
  v2RayTun, Happ, FlClash, Clash Meta for Android, Clash Verge Rev, sing-box
  (`sing-box://import-remote-profile`), Shadowrocket (`shadowrocket://add/sub://<base64>`), Streisand,
  V2Box. Mihomo Party and NekoRay have no documented scheme, so they get copy + QR and a manual note.
- **Format per client:** Clash-family cards fetch `?format=clash` (Sudoku included), sing-box cards
  `?format=singbox`, everything else the base64 link. The user's token, host and path are untouched.
- **QR:** the subscription QR can be downloaded as SVG, and each config keeps its own QR and copy.
- **Fallback:** if a deep link opens nothing, the copy button and QR remain — no dead ends, and a
  failed deep link cannot break the page.

Not verified: the deep links were not executed on real phones in this environment; each is traceable
to the client's documentation, and copy/QR works independently of it.

## [1.12.22] - 2026-12-12
Arshia-Panel is a single-panel product again.

- **Removed:** the external-panel integration (second Arshia-Panel instance), its manager, HTTPS client,
  encrypted credentials, sync scheduler and jobs, external user mapping, config snapshots, health
  monitoring and the subscription aggregation that merged another panel's configs.
- **Removed:** the External Panels page, its API routes and the per-user "service source" selector
  (main / external / both). The subscription is local-only again: same tokens, same URL, same formats.
- **Database:** migration 12 drops the tables the experimental build created and the `service_source`
  column; user rows, tokens, quotas and expiry are untouched. A database that never ran that build has
  nothing to drop.
- **Kept:** VLESS, VMess, Trojan, Shadowsocks, the Sudoku core (including the self-test), the Telegram
  MTProto proxy, user management, limits, backup/restore, monitoring and notifications.

Not changed: subscription output for existing users, and every protocol's config generation.

## [1.12.21] - 2026-12-12
Sudoku now tells you what is wrong instead of silently disappearing from the subscription.

- **"Test Sudoku" on the Sudoku page.** One click runs a backend self-test and prints every step with
  PASS / FAIL / WARNING / NOT VERIFIED: core installed, process running, listener on the expected port
  (read from /proc, no socket is opened), advertised address, master key + AEAD, HTTPMask/table, panel
  vs core users, the chosen account, quota and expiry, the core API, per-user link minting and the real
  subscription render. The verdict is Sudoku Ready / Needs Attention / Not Working, with the reason and
  a hint on every failing step. A real client connection is always shown as NOT VERIFIED.
- **Why a Sudoku proxy can be missing from the YAML.** It is only added while the core is running and
  the protocol is enabled, so a stopped core used to produce a valid Clash profile with no Sudoku entry
  and no explanation. The test names that gate; the export path itself was already correct and is now
  covered by a route-level test (Fastify inject, no core, no network).
- **No key material in the UI:** the diagnostic preview masks every `key:` line and the user list no
  longer prints a key prefix.

Still not verified: loading the profile in a real Mihomo build and a real Sudoku connection.

## [1.12.20] - 2026-12-12
Sudoku is a first-class proxy in Mihomo/Clash.Meta profiles.

- **Native `type: sudoku` in the Clash export.** A user whose link carries a Sudoku config now gets its
  own outbound in `?format=clash`: real server and port, the user's own client key, `aead-method`,
  `table-type`, `httpmask` (disable/mode/tls/host/path-root/multiplex) and `enable-pure-downlink`, all
  taken from that user's `sudoku://` link. Nothing is disguised as Shadowsocks, VLESS or Trojan, and a
  link that cannot be parsed is dropped instead of emitted half-built.
- **Compatibility:** `type: sudoku` first appears in Mihomo v1.19.17, but the current server core (v0.5.2-1) speaks
  the 0.5 KIP handshake, which Mihomo only adopted in **v1.19.31** — that is the minimum; older builds fail the
  handshake with "Failed to read KIP message: EOF". Classic Clash
  (dreamacro) has no Sudoku type and will not load such a profile.
- **Unchanged elsewhere:** Xray and sing-box exports still exclude Sudoku, v2rayNG/Happ/Streisand and
  sing-box clients never receive it, and the Shadowsocks/VLESS/Trojan output is untouched.

Not verified here: loading this profile in a real Mihomo binary, a real Sudoku connection and its
traffic counters. Those need the owner's device or server.

## [1.12.19] - 2026-12-12
Shadowsocks links a client can actually read, and Sudoku links pointing at the right listener.

- **Shadowsocks share links were unparseable.** `shareLink()` base64url'd the whole
  `method:password@host:port/?plugin=…` string (tag included), so the link had no visible host or port:
  clients either dropped the config or imported garbage, which is why SS configs never showed up in a
  subscription. Only the userinfo is base64url now (SIP002); host, port, plugin and tag stay in the
  clear, and the panel's own parser round-trips again.
- **`?proto=` is no longer emptied by User-Agent tailoring.** A client link that explicitly asks for
  `shadowsocks` was filtered out for v2rayNG-like apps, so an SS-only subscription could not be handed
  out even where the v2ray-plugin is installed. The explicit request now wins over the UA guess.
- **Sudoku advertises a direct address.** The core listens on its own raw TCP port; the HTTPS name
  usually resolves to an edge that only speaks HTTP/TLS on 443, so the link pointed at the wrong
  listener. The link now prefers the direct A record, then the panel's public IP, then the HTTPS name.

Still not verified here: real Sudoku traffic and how a real client renders an SS subscription.

## [1.12.18] - 2026-12-12
Sudoku tells the truth about traffic, and every link it hands out can authenticate.

- **Sudoku traffic is real numbers or nothing.** The panel showed the core's server-mode `/traffic`
  stream, which is zero by construction (server mode starts the controller without a tracker), so a
  busy server looked dead. Totals now come from the real per-user counters and are labelled as such;
  controller failures are reported instead of being hidden, and "operational" requires an answered
  `/version`, not a spawned process.
- **Only per-user links are offered.** A server-level link carried the master public key, so a client
  could connect (TCP open, watchdog quiet) and never pass a byte — the "Connected with 0 B/s" report.
  It is gone; the per-user Export refuses keys that cannot authenticate, plus blocked and expired
  users.
- **Sudoku links advertise a usable host.** Without an HTTPS name or direct domain the panel built
  `server_address: 127.0.0.1:<port>`, which no device can reach; it now falls back to the panel's
  public IP.
- **Sudoku stays out of Xray, Clash and sing-box profiles.** A `sudoku://` link is served by the
  Sudoku core; it is still in the full base64 list where its client reads it.
- **Telegram (MTProto) proxy in the normal user form.** An optional block on create/edit with an
  enable switch and an optional custom secret (empty = generated), plus status, copy, rotate and
  disable on the user page. It is the same user row, not a second user list.
- **CI:** the five Sudoku suites read `SUDOKU_BIN` (default `./data/bin/sudoku`) and are skipped —
  and reported as skipped — when the core is not installed, instead of failing on a
  developer-machine path. The real-connectivity script checks `sudoku://` links separately and says
  NOT VERIFIED for their traffic.

## [1.12.12] - 2026-12-11
Network failure handling and invalid JSON guard.

## [1.12.11] - 2026-12-11
Mobile touch interaction checks.

## [1.12.10] - 2026-12-11
Browser E2E and mobile viewport checks.

## [1.12.9] - 2026-12-11
High-load HTTP tests with measured latency, memory, CPU and event loop lag.

## [1.12.8] - 2026-12-11
Usage remaining tests.

## [1.12.7] - 2026-12-11
Sudoku concurrency tests.

## [1.12.6] - 2026-12-11
Service stability tests and health checks.

## [1.12.5] - 2026-12-11
Crash recovery tests and restore safety checks.

## [1.12.4] - 2026-12-11
Expired access tests for Sudoku.

## [1.12.3] - 2026-12-11
Sudoku backup/restore tests and atomic snapshot sidecar for Sudoku users.

## [1.12.2] - 2026-12-11
Patch release: version bump and release packaging. No production code changes.

## [1.12.1] - 2026-12-11
Release v1.2.0: version bump and release packaging. Profiling/capacity diagnostics added under `scripts/diagnostics/` (no production code changes).

## [1.11.0] - 2026-12-10
Faster panel with measured numbers, and a cleaner cache: the expensive work is paid once, nothing is cached blindly.
- **Users list: filtering, sorting and paging moved into SQL.** It used to read every row (with the encrypted tokens) and
  slice it in JS. Same rules as `effectiveStatus()` (pinned by tests), literal `LIKE … ESCAPE` search, `COUNT(*)` beside the
  page. At 599 users: list 41–43 ms → **11–14 ms**, search 32 → **4–7 ms**, page 40 19 → **5–15 ms**.
- **Dashboard config count without N+1.** `configCount()` counts the real entries once, keyed by protocol/scheme/security/
  transport, instead of building every share link per user. Dashboard 25.1 → **5.5 ms** (599 users: 58 → **35–49 ms**).
- **Live connection counts in one pass.** `ConnectionService.summaries()` reads the live sessions once for the whole user
  page (it was two scans plus a user-row read per user); the dashboard reads only the columns it needs (`statRows()`).
- **Compression off the event loop.** Brotli/gzip now run through the libuv thread pool instead of blocking the process on a
  large JSON answer; quality and behaviour are unchanged.
- **Cache review: the preview cache keeps its input key, and the invalidations it was missing were added.** A cheaper
  key (a counter bumped on writes) was tried and dropped: a resilience test showed that a settings row corrupted behind the
  panel's back would then be served from the cache. Comparing the inputs costs microseconds and keeps that guarantee, so it
  stays — and every write path that changes entries now clears the cache too: profile toggles, MTProto settings and server
  create/update/delete (profile state was not in the key, so its entries could stay stale). `summaries()` no longer builds an
  IP set per user: the users list never reads it.
- **Smaller caches where they were duplicated:** `/proc/cpuinfo` is read at most once a minute, the cgroup memory/CPU
  sample is shared for 400 ms inside a request, cores and the cpuset are read once, and the frontend GET cache is bounded
  at 300 entries (oldest entry dropped) instead of growing with the session.
- Benchmark: 20 concurrent clients on the dashboard API went from 42 → **231 req/s**, p50 412 → **74 ms** (`bench:api`).
  Catalogue 5.3 → 2.8 ms, subscription document unchanged. Measured on this host's build; no number here is estimated.
- Tests: 250 passing, typecheck and build green. NOT verified here: real Iranian mobile IP changes and very large load;
  these need a live host and a mobile line.

## [1.10.0] - 2026-12-10
Per-user simultaneous-connection limit, real source IP / ISP / ASN, an Online Connections page and a durable connection history.
- **A connection is a real session, never an IP.** The gateway registers every relayed transport connection with its own
  UUID and start time; MTProto registers every handshake. Xray's `statsUserOnline` only *names* the owner of a tunnel, so
  a mobile IP change (airplane mode on MCI / Irancell / Rightel) cannot add a session: a surviving TCP connection keeps
  its record, a dead one closes and the reconnect is one new record. Two connections from one NAT IP stay two sessions.
- **DISCONNECT policy, enforced in the backend.** Per user `conn_limit_enabled` + `device_limit`; the newest extra
  sessions close, allowed ones are untouched, other users are never affected, and Xray is never restarted (only the one
  relayed socket closes). Ambiguous tunnels (one public IP shared by several users) are shown and counted but are never
  attributed or killed on a guess.
- **Real source IP with a trust chain.** The socket address is used; `X-Forwarded-For` / `CF-Connecting-IP` are read only
  when the TCP peer is loopback, private, or listed in `TRUSTED_PROXIES`. Private/loopback addresses are never presented
  as a user's public IP.
- **ISP / ASN / country** from ipwho.is → ip-api.com → ipapi.co, cached in the local settings store (7 days ok / 1 hour
  fail), never blocking a request, switchable in Settings. `ISP` is only an operator field; an organisation is shown
  separately and an unknown operator stays `Unknown`.
- **Online Connections page** with user/IP/ISP search, ISP/country/protocol filters, sort, 5-second live refresh, session
  details, per-session disconnect and disconnect-all-for-user. Dashboard shows active sessions, unique public IPs,
  rejections in 24 h and unattributed sessions.
- **Durable history** in `connection_sessions` / `connection_rejections` with close reasons (normal, connection_limit,
  user_disabled, expired, server_restart, network, unknown) and configurable retention (default 90 days). Rows left open
  by a previous process are closed as `server_restart` on boot; suspended users lose their sessions at once.
- **MTProto** now limits by live session count instead of distinct IPs.
- Tests: 250 passing (10 new unit tests for the limit/IP-change/NAT/restart/retention paths, 7 integration tests for the
  API and the new Settings defaults). The real end-to-end check (Xray sessions from a real Iranian mobile IP) still needs
  a live host and a mobile line; that is documented as unverified, not claimed.

## [1.9.2] - 2026-12-09
The direct outbound keeps Xray's `AsIs` strategy, so the two integration jobs on `main` pass again.
- **`domainStrategy: 'UseIP'` is gone from the `freedom` outbound.** Xray resolves the name itself and dials **one random
  IP** from the answer (`ips[dice.Roll(len(ips))]`) with no fallback. A name with both A and AAAA records whose IPv6 route
  is dead therefore failed on a share of connections: `localtest.me` resolves to `127.0.0.1` and `::1`, the test server
  listens on IPv4 only, and ~3 % of tunnels died with `HTTP 000 0/76800 bytes`. With the default `AsIs` the OS resolver
  order applies and a dead address falls back to the next one. A comment in `src/adapters/xray/config.ts` records why, and
  the unit test now asserts the strategy is **undefined** (the Xray default) instead of `UseIP`.
- Tests: 233 passing. The `altare-emulation` and `https-edge` integration jobs are green again (run 48401891174: zero
  `FAIL`, 85 + 121 + 61 + 42 + 40 + 40 checks, 34- and 54-tunnel sets, 20-config benchmark).

## [1.9.1] - 2026-12-09
Bug fixes found in a review of the panel: a failing probe no longer marks a config dead, bulk delete cleans up its traffic rows, and the Xray sync runs once per change.
- **A failed health probe is retried before the config is marked dead.** `testVariant` retries a failed probe once, so a
  single timeout no longer turns a working config into a failed one. Errors inside the probe are caught and reported as a
  failed result instead of escaping the request.
- **Bulk delete removes the traffic rows too.** Deleting users in bulk now also deletes their `traffic_logs` rows, so no
  orphan rows stay behind. Lookups on the request body use `Object.hasOwn`, so a key such as `constructor` cannot be read
  from the prototype.
- **Xray start failures are reported, not thrown.** A failed start is caught and returned as an error result, so the
  request answers with a message instead of a 500.
- **One Xray sync per change.** Config writes share a single debounced sync, and `stop()` releases the pending timer, so a
  burst of edits no longer starts several syncs and a shutdown leaves no timer behind.
- **Traffic batches read only the users they touch.** `addTraffic` loads just the users in the batch, not the whole table.
- **`/api/` responses are not cached.** Every `/api/` response now carries `cache-control: no-store`, so a browser or proxy
  cannot serve a stale panel payload.
- **System info shows `pids.max`.** The process limit is read from the cgroup file that exists on both cgroup v1 and v2.
- **Pagination buttons had a stray control character** (U+0002) in their label; removed.
- Tests: 233 passing (2 new, covering the shared Xray sync). The direct-TLS integration test now uses its own EC key
  instead of a file in `/tmp`.

## [1.9.0] - 2026-12-09
Disk semantics fixed, the panel's real latency bottleneck removed, and connection tuning written into the core config.
- **Disk: the figure now says what it is.** `statfs` on the data dir (no `df`/`free` shell-outs) with `bavail` (actually
  writable), `bfree − bavail` (root-reserved), **inode table** usage, and a `scope` derived from the mount type:
  `overlay`/`9p`/`virtiofs` ⇒ `host-shared` ("these numbers are the underlying filesystem's; with no declared quota the
  container has no separate byte limit"), `zfs`/`btrfs`/`tmpfs` ⇒ `container`, ext4/xfs ⇒ `unknown` (a quota may or may
  not exist and is never guessed). Every response carries `notes[]` explaining exactly that. The UI badges the scope and
  hides the "host disk" line when it equals the data dir's size. `diskScope()` is unit-tested.
- **The slowness had one real cause: `/api/admin/ports` blocked requests for 7.5 s** (sequential self-dials at 1.5 s each,
  plus a 6 s external-checker timeout, all awaited inside the request). Now: whole reachability pass bounded to 450 ms,
  report cached (4 s) with **stale-while-revalidate + single-flight**, so a request is answered from the last snapshot and a
  refresh never lands on a user. Measured on the production build (`npm run bench:api`, 8 users × 29 configs): ports p90
  **7510 ms → 454 ms** (1–2 ms on every call after the first, served from the snapshot), dashboard 6.5→5.2 ms, users list
  2.1→1.4 ms, per-user configs 4.6→3.3 ms; the subscription document (29 configs, 6.8 KB) 3.2 ms.
- **Frontend: a shared GET cache** (`useApi`) — a page paints its cached payload instantly on navigation and revalidates in
  the background; identical concurrent GETs share one request; polling only while the tab is visible; every successful
  mutation clears the cache (no stale lists after create/delete/toggle). This removes the blank-screen + refetch on every
  tab switch.
- **Connection tuning in the generated core config** (all asserted by tests): `downlinkOnly: 0` / `uplinkOnly: 0` (the last
  bytes of a request/response were held up to 5 s by the default — the perceived lag on small requests), `handshake: 4`,
  `connIdle: 300`, inbound `sockopt` with `tcpFastOpen` + `tcpKeepAliveIdle/Interval` (NAT state survives idle gaps),
  outbound `freedom` keeps the default `AsIs` strategy (`UseIP` was tried and reverted: it dials one random IP with no
  fallback, so a dual-stack name whose IPv6 route is dead failed on ~3 % of connections).
- Tests: 231 passing (6 new). NOT verifiable on this VM: live throughput/latency of the tuned configs — running a proxy
  here is prohibited, so the tuning is proven at the config level and must be measured end-to-end on the operator's host
  (`node scripts/real-connectivity.mjs`).

## [1.8.1] - 2026-12-09
The Domain-scheme picker now appears only when there is a real choice, and the backend decides it.
- **Automatic decision.** `GET /api/admin/config-catalog` reports `schemeMode`: `direct-only` when the panel has no
  HTTPS name, `https-only` when only the HTTPS name exists, `both` otherwise. The user form renders the scheme section
  **only for `both`** (sections renumber themselves); otherwise the value is fixed to the one scheme that really exists
  and the admin is never asked to pick an unusable one. No "has a dot" heuristic is involved: the value comes from the
  endpoints the panel actually generates.
- **Backend, not just UI.** Create/update run the selection through `previewSelection`, which drops any scheme that
  produces **zero real entries** and refuses the request outright when nothing is left (`HTTPS is not configured on this
  panel …`). Requests that ask for http+https on an IP-only panel are accepted but only http links are ever generated —
  and the stored selection stays a filter, so the same user gains https links the moment an HTTPS name is added.
  A custom configuration with its own https endpoint (CDN/external server) still counts as a real https config.
- **Forwarded headers are trusted only from a trusted proxy.** `peerIsTrustedProxy(peer, TRUST_PROXY)` (default
  `loopback`) decides whether `X-Forwarded-Host/Proto`, `Forwarded`, `CF-*` etc. may be believed; when the peer is not
  trusted they are stripped before the panel can learn an HTTPS name or the Direct address from them.
- Tests: 225 passing (9 new: schemeMode direct-only/both, per-entry narrowing, https-only rejection on create and update,
  no https link ever served on an IP-only panel, trusted-proxy matrix, spoofed-header rejection, learning from a trusted
  loopback proxy).

## [1.8.0] - 2026-12-09
Raw VLESS + TLS: the panel terminates TLS itself with a real certificate (no HTTPS edge in the path).
- **New profile `vless-raw-tls` ("TCP-TLS").** Xray serves a `raw` (TCP) VLESS inbound with `streamSettings.security: "tls"`,
  `tlsSettings.certificates` pointing at the panel's own PEM files, ALPN h2/http/1.1, and the XTLS Vision flow on both the
  inbound user and the client link (`flow=xtls-rprx-vision`). Client links carry `security=tls&sni=<name>&fp=…`.
- **Same single port, routed by SNI.** The gateway already pipes a TLS ClientHello to a loopback inbound; REALITY and raw TLS now
  coexist: an exact SNI match wins, an unknown name goes to a REALITY route (which borrows a real site's handshake) and is
  **never** handed to the raw-TLS inbound — a wrong certificate would fail in the client's face. Pure rule
  `pickSniRoute()` is unit-tested.
- **Certificate lifecycle** (`GET/POST/DELETE /api/admin/system/direct-tls`, owner only; Settings → Security card). Validation is
  real, not a regex: the certificate must parse as X.509, its private key must belong to it (`checkPrivateKey`), the SNI must be
  covered by the certificate (`checkHost`) and the certificate must not be expired — otherwise the save is refused with the
  reason. The key is stored encrypted in panel state and written to `<data>/tls/key.pem` with mode 0600; **the API never returns
  key material** (asserted by a test that greps the response bodies). Saving creates the `vless-tls-raw` inbound; clearing
  removes the inbound, the files and the state.
- **Gating:** the profile is listed as supported but inactive until a certificate exists
  (`requiresDirectTls` + `availability(profile, version, { directTls })`), so no user is ever handed a link that cannot complete
  a handshake. `validateCombo` still rejects plain raw TCP (no TLS) and raw TLS for non-VLESS protocols.
- Tests: 216 passing (8 new: registry gate, generated server config incl. the skipped-without-files case, link round-trip,
  SNI routing rules, API lifecycle, 0600 file modes, no-key-leak). NOT verified here: a live handshake — this VM may not run a
  proxy; the TLS terminator is Xray-core itself and the config/link are asserted as data.

## [1.7.3] - 2026-12-09
Reliability audit: one corrupt row can no longer take down the panel.
- **A corrupt JSON cell broke the whole feature, not just the row.** `listInbounds()`, `adapterUsers()`, the user list, the
  bot config and custom-config overrides all called `JSON.parse` on database text without a guard: a truncated write after a
  crash or a manual edit threw out of the subscription/config path for *every* user. New `src/utils/json.ts`
  (`safeJson`/`jsonArray`/`jsonObject`) is used for every stored-JSON read (inbounds, user lists, servers, overrides, parked
  inbounds, bot config); user protocol lists fall back to "all", never "none".
- **Inbound settings are no longer guessed.** A corrupt `inbounds.settings` row used to fall back to `{}`, which produced a
  link with the wrong transport/security (a config that cannot connect). Such an inbound is now skipped and recorded in
  `core.corruptInbounds` instead of being served.
- **One unreadable credential row stopped adapter sync for everyone.** `adapterUsers()` mapped `creds()` over all users, so a
  single undecryptable `cred_enc` (wrong master key, corrupt row) threw and aborted the sync for the whole panel. Users are now
  isolated: the broken one is skipped and recorded in `users.credentialErrors` (its own config list comes back empty, HTTP 200),
  everyone else keeps working. A corrupt probe account is regenerated instead of throwing.
- **Deleting a user left orphan rows.** `traffic_logs` has no foreign key and older databases may predate `foreign_keys=ON`, so
  traffic history, custom configurations, clients and subscription tokens stayed behind forever (unbounded DB growth). `delete()`
  now removes them in one transaction.
- Tests: 208 passing (new `tests/integration/resilience.test.ts`: corrupt protocol list, corrupt inbound settings, unreadable
  credentials, delete-with-no-orphans, plus unit tests for the JSON helpers).

## [1.7.2] - 2026-12-09
Fix: building from source on a host whose build environment installs production dependencies only.
- **Root cause of `Cannot find name 'Buffer' / 'process' / 'NodeJS'`:** the panel console's build had no TypeScript type
  definitions (`@types/node` was a devDependency, and `npx tsc` fetched only the compiler). Reproduced locally by hiding
  `node_modules/@types/node`: **568** errors, exactly the reported family (the net.ts/stdio.ts lines were the tail of it).
- `typescript` and `@types/node` moved to `dependencies` (the release ZIP is unaffected: `scripts/package.mjs` rewrites the
  packaged `package.json` with `dependencies: {}`), and `tsconfig.json` now declares `"types": ["node"]` — if the toolchain is
  ever missing again the compiler emits one clear `TS2688` instead of hundreds of misleading errors.
- **`prebuild` preflight** (`scripts/check-build-env.mjs`): checks the build toolchain (typescript, @types/node, vite, esbuild,
  tailwind, react plugin) and, unless `ARSHIA_NO_AUTO_INSTALL=1`, installs it once with `npm install --include=dev` before
  compiling; if that fails it prints the exact command to put in the panel console
  (`npm install --include=dev && npm run build`) in Persian and English, then exits 1.
- `scripts/README-INSTALL.md`: new "Building from the Git repo" section and a troubleshooting row for this exact error.
- Verified: `npm run build` passes; with `@types/node` removed and auto-install disabled, the preflight exits 1 with one
  bilingual message and `tsc` alone reports only `TS2688`. 203 tests still passing.

## [1.7.1] - 2026-12-09
Debug pass over the container monitoring (measured, not guessed).
- **First load blocked the event loop for ~900 ms.** The data-dir size walk was synchronous (175k files here). It now runs in
  the background with `setImmediate` yields, a 400k-entry cap and a 5-minute cache; the endpoint waits at most 300 ms on a
  cold start and then serves the last measurement with `breakdownScanning: true` (the UI shows «در حال اندازه‌گیری…»).
  Measured: cold `/api/admin/system/resources` 909 ms → **9 ms**; the scan completes in the background (~1.5 s here).
- **CPU was sampled twice per request.** `resources()` computed the CPU %, then `container()` sampled again a millisecond
  later, overwriting it with a 0 %/noise value. `cpu()` and `memory()` now reuse a 500 ms snapshot; a regression test asserts
  the second call returns the same object instead of re-sampling.
- **`pids.max` leaked a trailing newline** into the limits table (`"9551\n"`); trimmed.
- Port owner resolution is cached (5 s) and bounded; measured `/api/admin/ports` cold **11 ms**, warm **1 ms**.
- Verification against this host's kernel truth: `MemTotal 8,155,548 kB` = reported 8,351,281,152 B; `nproc` 4 = reported
  effective cores 4; `ss` listeners 22 / 5901 / 41185 = reported TCP table (loopback ones marked `uncheckable`).
- Tests: 203 passing (new regression test for the double CPU sample; the async breakdown is exercised by an explicit
  `refreshBreakdown()` in the disk and integration tests).

## [1.7.0] - 2026-12-09
Container-aware monitoring: the dashboard now shows the resources this container really has, and the real socket table.
- **`GET /api/admin/system/resources`** — measured from this process's cgroup, `/proc` and `statfs`, never from `free`/`top`/`df`:
  RAM total/used/free/% with the cgroup limit **and** `limitStatus` (set / unlimited / not readable), reclaimable cache
  (`inactive_file`), working set, swap, host RAM only as a labelled reference; CPU effective cores, instant %, per-core %,
  `cpu.max` quota + period, `cpu.weight`/`cpu.shares`, cpuset list, model and MHz; disk of the **container mount** with
  filesystem/device/mount, a bounded size breakdown of the data dir (data/db/bin/backups/tmp/web/xray, cached 5 min) and an
  honest `quotaStatus` — a container disk allocation is only `set` when the panel environment declares one
  (`SERVER_DISK`/`ARSHIA_DISK_QUOTA_BYTES`), never inferred from the host disk.
- **Container report** — runtime (docker / lxc / pterodactyl / kubernetes / podman / systemd-nspawn / plain `host`), OS, kernel,
  arch, hostname, host and panel uptime, PID-1 start time (≈ container start), visible processes, `pids.current`/`pids.max`,
  open files vs `Max open files`, uid/root, panel-declared RAM/CPU allocation, and a limits table where every row carries its
  cgroup source file. Unreadable values are `null` and render as «نامحدود» / «قابل تشخیص نیست».
- **`GET /api/admin/ports`** — reads `/proc/net/{tcp,tcp6,udp,udp6}` directly (works without `ss`), lists TCP `LISTEN` and bound
  UDP sockets with address, wildcard flag, owning pid/process (from `/proc/<pid>/fd`) and well-known service. Reachability is
  honest: loopback → `uncheckable`; UDP → `uncheckable` (cannot be measured from inside); TCP on a public address →
  `unverified` unless a real external checker answers (`ARSHIA_PORT_CHECK_URL` with `{host}`/`{port}`/`{proto}`). A self-dial is
  labelled a hairpin, **never** "open to the internet". Cached 5 s; at most 8 external checks per report.
- **Dashboard UI** — RAM / CPU / storage cards with meters, per-core chips, container & limits card, and a "Network & server
  ports" card with TCP/UDP tables, status badges and the reason for each status. Auto-refresh: resources 10 s, ports 30 s
  (no extra load: disk sizes 5 min, sockets 5 s).
- Tests: 202 passing (10 new unit tests over cgroup v2/v1 fixtures, allocation helpers, IPv4/IPv6 socket parsing and status
  classification; 4 integration tests asserting measured values and that nothing is claimed confirmed without a checker).
  Verified against this host's kernel truth (MemTotal 8,351,281,152 B = 8,155,548 kB, nproc 4, `ss` listeners 22/41185/5901).

## [1.6.0] - 2026-12-09
Advanced user creation (independent protocol / domain-scheme / security / transport), operator config quotas, and per-config health.
- **Four independent selection sections (schema 5).** A user now stores `allowed_protocols`, `allowed_schemes` (`http`/`https`),
  `allowed_securities` (`none`/`tls`/`reality`) and `allowed_transports` (`raw`/`ws`/`httpupgrade`/`grpc`/`xhttp`); an empty list
  means "all", so users created before 1.6 keep exactly the configs they had. Each section has its own **All**, and the four are
  never mixed: the domain scheme is the link address (`http://IP:port` vs `https://name`), not TLS/REALITY, and not the
  Shadowsocks cipher. Every generated entry is filtered by all four dimensions, so a subscription carries only the selected configs.
- **Catalog, preview and count from the real server.** `GET /api/admin/config-catalog` lists each value with the number of real
  configs behind it; `POST /api/admin/config-preview` returns the exact links, their count, per-dimension breakdown, duplicate
  links (must stay 0) and every selected combination that produced nothing **with a reason** (gRPC/REALITY behind the HTTPS
  edge, REALITY for non-VLESS, MTProto over TLS, SS-over-WS only …). Nothing is generated twice (`buildEntries` de-duplicates).
- **Create-user UI** (`Users`): four checkbox sections with All, live preview (count, combos, incompatibilities, quota) and a
  disabled save button when the selection produces no config, is empty, exceeds the operator quota, or duplicates. Checked at
  390 px and desktop width (no horizontal overflow; sections stack); creating a user from the UI was verified against the API.
- **Operator config quotas.** `admins.config_limit` (-1 = unlimited, set explicitly by an owner; required for an operator) and
  `users.config_count` / `users.created_by`. Usage is the sum of the real config counts of the users an admin created, so deleting
  a user frees exactly what it consumed. Enforced on create, on selection change, and on bulk `set-protocols`; check + write run in
  one synchronous block, so two concurrent creates cannot both pass the last slot (tested). Owners are never limited; operators
  cannot change limits (`admins.manage` is owner-only). `POST /api/admin/config-recount` realigns stored counts after a
  server/network change.
- **Per-config health (PART 6).** `GET /api/admin/config-health` lists every real config (inbound × client variant) with
  `working · timeout · unavailable · invalid_configuration · authentication_failed · server_error · not_tested`, the last real
  test time and error; the link is parsed back and compared with the inbound, so a serializer/inbound drift is reported as
  `invalid_configuration`. `POST /api/admin/config-health/test` runs the real Xray probe (all or one inbound). Protocols page shows
  the table with a per-row retest button. Live check on this host: 20/20 configs `working`.
- **MTProto test seam.** `MtprotoDeps.connectDc` lets a test replace the TCP leg to Telegram; `tests/unit/mtproto-proxy.test.ts`
  runs the real obfuscated2 proxy against a fake DC (`req_pq` → `resPQ`) and proves the proxy path independently of the host's
  egress. Real-DC probing from this sandbox is blocked by the network (raw non-TLS payloads to `149.154.167.51:443` are closed in
  1–3 ms while a TLS ClientHello stays open), not by the panel.
- Verification: `real-connectivity` 43/44 direct (every one of 20 Xray links + 13/13 real sing-box profiles pass real traffic;
  the only failure is the Telegram DC resPQ, blocked by the sandbox) and 59/60 through the emulated HTTPS edge (31/31 links pass
  real traffic, 29/29 links parse with v2rayNG rules, every UA-tailored list checked).
- Works on top of v1.5.0 Connection Profiles: `buildConfigs` keeps its version/enable/profile gates, and per-user selection is a
  further filter, so config counts and previews reflect disabled profiles exactly.
- Tests: 188 passing on the merged tree (new `selection.test.ts` 16, `mtproto-proxy.test.ts` 1). Migration 5 is idempotent
  (ADD COLUMN guarded by `PRAGMA table_info`), so a rollback/re-run cannot fail on an existing column.

## [1.5.0] - 2026-12-09
Connection Profiles architecture.
- **Registry** `src/profiles/registry.ts`: Protocol × Transport × Security (+ client mode) as separate dimensions; every
  valid combination is a profile with a stable id (e.g. `vless-xhttp-stream-one-reality`), fa+en name, required params,
  support status and minimum Xray-core version (cited from the official release notes). Invalid combinations are never
  listed; host-impossible ones are listed as `unsupported_on_host` with the reason.
- **One validation** (`validateCombo`) used by the inbound API; the UI reads `GET /api/admin/profiles`.
- **Version gating**: profiles the installed Xray-core cannot serve are not generated; the reason and upgrade path are shown.
- **Per-profile switch**: `PUT /api/admin/profiles/:id` + "Connection profiles" card on the Protocols page. New table
  `profile_settings` (additive, idempotent migration; empty = previous behaviour, so upgraded installs offer exactly the
  same links; older builds ignore it, so rollback is safe).
- Generated configs carry `profileId` (`/api/admin/users/:id/configs`); config counts honour disabled/gated profiles;
  client variant labels come from the registry. Per-app subscription contents are unchanged.
- Tests: registry/validation/version-gating unit tests, migration/idempotency test, real-connectivity requires a real Xray
  handshake for every offered profile (incl. XHTTP modes that are only selectable), new CI job upgrading the published
  v1.3.1 and v1.4.0 ZIPs to this build and rolling back with subscription links compared.
- Docs: `docs/PROFILES-PLAN.md`.

## [1.4.0] - 2026-12-09
Telegram sponsored channel (MTProxy ad tag).
- **New setting `mtproto.adTag`** (Telegram Proxy page → "Sponsored channel"): 32 hex chars from @MTProxybot (`/newproxy`),
  validated server-side (zod) and in the UI. **Empty = off: the direct-to-DC path is unchanged.**
- **Middle proxy (ME) client** in pure Node (`src/adapters/mtproto/middle.ts`), same wire format as official MTProxy / mtg v1:
  `getProxySecret` + `getProxyConfig` fetched from core.telegram.org, cached in `<data>/mtproto/`, refreshed daily, cache used
  when the fetch fails; ME picked by (signed) DC id from proxy-multi.conf (media DCs, then |dc|, then `default`);
  RPC_NONCE → AES-256-CBC keys (md5/sha1 over nonces, addresses, proxy secret) → RPC_HANDSHAKE; CRC32 frames with seq numbers
  (-2, -1, 0…) and 0x04 padding; each client message sent as RPC_PROXY_REQ (flags HAS_AD_TAG|MAGIC|EXTMODE2 + transport flags,
  extra block with the 0xdb1e26ae proxy-tag field); RPC_PROXY_ANS / RPC_SIMPLE_ACK / RPC_CLOSE_EXT / RPC_PING handled.
- **Fallback:** if no ME exists for the DC, it is unreachable or its handshake fails, the connection goes direct to the DC
  (logged, rate-limited to once a minute). `dd` secrets, the shared single port and Xray routing are unaffected.
- **Status:** `GET /api/admin/mtproto` → `middleProxy` (state off / no_config / connected / fallback_direct / idle, active/total
  ME sessions, fallbacks, last config fetch, last error), shown on the Telegram Proxy page (Persian + English).
- Docs: `docs/MTPROTO-AD-TAG.md` (registering with @MTProxybot; the egress IP must match the registered host).
- Tests: local fake middle proxy (server side of the handshake, CRC/seq checks, decrypts RPC_PROXY_REQ and asserts the ad tag,
  end-to-end relay with a real obfuscated2 client), fallback to direct when the ME is down, cached config, tag validation,
  empty tag = no ME. Not verified against real Telegram middle proxies.
## [1.3.2] - 2026-12-09
Security-hardening release: owner-only data files, updates that cannot install unauthenticated bytes.
- **The database was world-readable (`0644`).** `node:sqlite` creates `arshia-panel.db` (and `-wal`/`-shm`)
  with the process umask, so on a shared host any local account could read the panel's tables — hashed
  credentials, user names, settings, event log — while only the encrypted values inside were protected.
  The process now starts with `umask 077`, and an already-existing database is re-chmodded to `0600` on open
  (`hardenDataFiles`), so upgraded installs are fixed without touching files by hand.
- **Auto-update installed release bytes without an authenticated digest.** `downloadAsset` verified the
  `sha256:` digest only *when GitHub provided one*; a release asset without `digest` was installed as-is, so
  anyone able to serve that URL could have run code on the panel host. The check now fails closed
  (`digest_missing`) and points the admin at the manual ZIP upload path, which keeps version checks and
  automatic rollback.
- Tests: `tests/unit/hardening.test.ts` — fresh and pre-existing databases end up `0600`, `node:sqlite`
  `-wal`/`-shm` too, and `downloadAsset` rejects a missing digest, a mismatching digest, and accepts a
  matching one.

## [1.3.1] - 2026-12-09
Bug-fix release: wrong "Direct" address behind an HTTPS edge, wrong server country, host instead of container resources.
- **"Direct" configs pointed at the HTTPS edge on port 80 (critical).** An admin visit through the HTTPS name (e.g. a hosting
  provider's edge / Cloudflare) whose edge does not send `X-Forwarded-Proto: https` was learned as the panel's *direct* address
  (`http://<edge name>` → port 80, no TLS). A saved domain beats the host's allocated / detected IP, so every "Direct" config
  (TROJAN-HU, TROJAN-WS-0RTT, VLESS-XHTTP … · Direct) and the direct subscription URL used `<edge name>:80` with security none.
  Now only a direct visit can teach the direct address: no proxy / CDN headers (`X-Forwarded-*`, `Forwarded`, `Via`, `X-Real-IP`,
  `CF-*`) and a Host port the panel is really reachable on (listen port, or the configured public link port behind NAT). At start an
  already-saved origin that is the HTTPS name, https, or on another port is forgotten (logged), so an upgraded install goes back to
  the IP:port / `DIRECT_DOMAIN` without any action. `GET /api/admin/system` shows the learned origin (`publicAddress.learned`).
- **Wrong server country (🇺🇸 for a server in the Netherlands).** The flag was looked up for the Direct server's address — which the bug
  above had turned into the edge name, whose IP belongs to the edge (US). The HTTPS name is now never used for GeoIP. The lookup asks
  all providers at once and needs a majority (a 1:1 disagreement is "unknown", never a guess; a single answer while the others fail
  is accepted); the name is derived from the code (flag and name always agree); the cache is per IP (a changed A record is followed
  within 10 min) under a new key, so a wrong country cached by 1.2.x / 1.3.0 is never read again.
- **Memory / CPU / disk showed the host, not the container.** `os.totalmem()` / `os.cpus()` describe the host (e.g. 64 GiB on a 4 GiB
  container). Now read from the process's cgroup (v2: `memory.max`, `memory.current` − `inactive_file`, `cpu.max`,
  `cpuset.cpus.effective`, `cpu.stat`, including limits on a parent cgroup; v1: `memory.limit_in_bytes`, `usage_in_bytes`,
  `cpu.cfs_quota_us`, `cpuacct.usage`), the smaller of cgroup and host wins, used + free = total, each value labelled
  container / host. CPU % is the whole container (panel + Xray) relative to its quota (was the panel process alone, relative to one
  core). Disk is the data directory's file system. Dashboard, Monitoring, Health and `/api/admin/{dashboard,monitor,system}` use it.
- **Units:** sizes were divided by 1024 but labelled KB/MB/GB; now KiB/MiB/GiB/TiB.
- Tests: cgroup v1/v2 fixtures (`ARSHIA_SYS_ROOT`), GeoIP consensus / stale cache / IP change, edge-visit integration test (fails on
  1.3.0: Direct became `<edge>:80`), an authorization matrix (every admin route × owner/admin/operator/viewer, 401 without a session,
  CSRF). `scripts/edge/start-edge.sh` can emulate an edge without `X-Forwarded-Proto` (`EDGE_NO_PROTO=1`); `real-connectivity
  --edge-name` now logs in through the edge and checks the Direct server and learned address afterwards (CI uses `--edge-no-proto`).

## [1.3.0] - 2026-12-08
Real benchmark per config, Smart Connection, a Monitoring page and a measured performance review (docs/PERFORMANCE.md).
- **Benchmark & Smart (new page).** The admin runs a real benchmark through Loopback or any configured server: every enabled config
  (each client variant) is dialled with the probe account through a real local Xray client and measured — warm ping, jitter, cold
  start (TTFB), TLS handshake to the target, download, upload and loss (failed probes). Bounded (≤ 60 probes, ≤ 50 MiB down,
  ≤ 25 MiB up per config), one run at a time, ≥ 20 s apart, stored for 30 days. Missing values show "Not Tested". Target: Settings →
  Network → "Benchmark target" (default `https://speed.cloudflare.com`).
- **Smart Connection.** Score 0-100 from measured values only (latency, jitter, cold start, throughput, × (1 − loss)²); best config and
  a fallback on another transport family. Optional "order subscription configs by benchmark score" (`smartOrder`, **off by default**).
  Labelled honestly: server-side measurements, not the user's network.
- **Monitoring (new page).** Live CPU / load / memory, gateway bandwidth and active connections, per-protocol traffic, Xray / MTProto /
  bot status, error and warning counts (1 h) with the latest ten, per-inbound health from the last real test, benchmark summary.
  `GET /api/admin/monitor`.
- **Performance review (measured, docs/PERFORMANCE.md).** `scripts/proto-bench.mjs` measures every config at 0/40/80 ms emulated
  RTT. The gateway is not the bottleneck for WS / HTTPUpgrade / XHTTP / REALITY (Gbit/s pipes). gRPC is limited by Xray's grpc-go flow
  control (~280 Mbit/s at 40 ms): a direct gRPC splice was built and measured with no gain and +50 ms TTFB, so it was not kept. No
  Xray tuning was kept without a measured gain.
- **Protocols:** feasibility matrix in docs/PERFORMANCE.md. No protocol was added: Hysteria2 / TUIC / QUIC need UDP (unsupported on a
  single TCP port, not implemented), Shadowsocks raw / SS-2022 cannot share the port with MTProto, plaintext SOCKS5 / HTTP CONNECT have
  no value in filtered networks. Every existing protocol is unchanged and still passes real traffic in CI.
- Schema 3 (`benchmarks` table, idempotent). Upgrade 1.2.0 → 1.3.0 → rollback to 1.2.0 keeps users, subscription path and links.
- CI: `real-connectivity --long` now also runs the admin benchmark against a local target, checks Smart Connection ordering and the
  monitor endpoint.

## [1.2.0] - 2026-12-08
XHTTP through the HTTPS name, server country flags, a faster gRPC path and a fix for a log flood that could fill the disk.
- **Log flood fix (critical).** When the terminal / pipe reading the panel's output closed (closed SSH session, restarted host log
  collector), every console write failed with `EPIPE`; the uncaught error was logged, which wrote to the console again, and the loop filled
  the `events` table and the disk. Now stdout/stderr errors are swallowed in the server and in the update supervisor, console writes never
  throw, errors caused by the dead pipe are not logged, the process error handlers cannot recurse, identical events are folded after 5 per
  minute into one "repeated N times" row, and the `events` table is pruned automatically (every 10 minutes: older than Settings →
  event retention days, and at most 50 000 rows). Covered by a test that closes a child process's stdout/stderr while it logs.
- **XHTTP on the HTTPS name, HTTP/2 + packet-up.** TLS XHTTP links now offer `alpn=h2` (one multiplexed TLS connection to the edge) and,
  on the HTTPS name, only `packet-up` (the mode CDNs such as Cloudflare pass; `stream-up` needs a streamed request body). The gateway's
  per-request XHTTP proxy keeps backpressure both ways and no idle timeouts. Settings → Network → "XHTTP on HTTPS domain" is now **on by
  default**; an install upgraded from 1.1.1/1.1.2 (which stored "off" whenever Network was saved) is switched on once, and an admin who turns
  it off afterwards keeps it off. XHTTP stays on the direct IP:port as before.
- **Server country flags.** Servers, Dashboard and the subscription page show the real country of each server (GeoIP of its public IP via ipwho.is / api.country.is / ipapi.co,
  cached; bundled SVG flags from `flag-icons`, also offline / on Windows where emoji flags do not render). Config names get the emoji
  flag in front (new setting Settings → Network → "Server country flag at the start of config names", `remarkFlag`, default on). `ARSHIA_NO_GEOIP=1` never sends the
  server address to a GeoIP provider (flags then show "country unknown").
- **gRPC through the gateway:** larger HTTP/2 flow-control windows (4 MiB per stream, 16 MiB per connection) instead of Node's 64 KiB, which
  had capped a gRPC upload at a few MB/s.
- Servers page: status badges and the built-in servers' descriptions are translated (they showed English in the Persian UI); the
  Fragment fields in Settings have Persian labels.
- **Restart after an unclean stop in a container (sql.js):** the database lock left by a killed process (`docker restart` sends SIGKILL
  after 10 s) named a PID that the fresh container soon reuses — often for a *thread* of the new process or for its supervisor — and
  `kill(pid, 0)` called it alive, so the panel refused to open its database and never came back. On Linux a lock now only counts when its
  PID is a separate Node process (not a thread, not this process or its parent). Unit tests cover threads, the parent, a non-Node PID
  and opening over such a lock.
- Gateway: the h2c client-IP map entry is removed even when the upstream side closes first (hardening; test added).
- `scripts/real-connectivity.mjs --long <secs>`: every Xray link and every sing-box profile keeps one tunnel streaming from a local slow
  server for the whole period at the same time, and one MTProto connection must answer `resPQ` every 15 s. CI runs it for 75 s direct
  and through the HTTP/2 nginx edge.
- `ARSHIA_EGRESS_ALLOW_PRIVATE=1` (test/benchmark-only switch) now lets **both** loopbacks through Xray's freedom final rules
  (`127.0.0.0/8` and `::1/128`). Freedom resolves a name itself and, on a dual-stack host, may pick its IPv6 answer (`localtest.me` has
  `A 127.0.0.1` and `AAAA ::1`); `::1` was still blackholed, so every long-lived tunnel on GitHub's runners stalled with 0 bytes. The default
  (switch unset) is unchanged: private and loopback destinations stay blocked. Unit test added.
- CI: the emulated HTTPS edge (nginx) now speaks HTTP/2 to clients like Cloudflare; edge jobs check XHTTP packet-up over h2 with the setting
  on, and WS/HU only with it off.

## [1.1.2] - 2026-12-08
Hotfix: admin login through an HTTPS edge that rewrites the Host header (Altare `*.go.altare.global`, Cloudflare) failed with
"درخواست از مبدأ نامعتبر" (invalid origin).
- CSRF origin check now also accepts `X-Forwarded-Host`, the configured HTTPS / direct names and the public URL host, and the browser's own
  `Sec-Fetch-Site: same-origin`. The custom `x-arshia-csrf` header is still required; cross-site requests are still rejected.
- The HTTPS name learned from an admin visit now comes from the browser's Origin when the request is same-origin.
- Integration test for a Host-rewriting edge.

## [1.1.1] - 2026-12-08
Amyrax-style subscriptions: each app gets only what it can import, and the HTTPS name carries only WebSocket-family configs by default.
- Per-app subscription tailoring by User-Agent. Xray-core apps (v2rayNG, v2rayN, Streisand, Happ) get every Xray config incl. XHTTP,
  gRPC-multi and REALITY, but not Shadowsocks-over-WS (needs the SIP003 v2ray-plugin). sing-box-core apps (Hiddify, NekoBox, sing-box /
  SFA / SFI / SFM), Clash Meta / FlClash / mihomo and Shadowrocket get no XHTTP and no gRPC-multi. MTProto (`tg://`) is left out of every
  app subscription (it stays on the subscription page). Unknown clients (and `?format=plain`) get the full list; browsers keep the HTML page;
  `?format=` still picks the output format. Hiddify ("… like ClashMeta …") and NekoBox UAs are now recognised before the Clash match.
  The detected client is returned in an `x-subscription-client` header.
- New setting Settings → Network → "XHTTP on HTTPS domain" (`xhttpOnEdge`), default **off**: behind the HTTPS name only WS, WS-0RTT,
  HTTPUpgrade (+ SS-WS) are served; XHTTP stays on the direct IP:port. Turn it on to also serve XHTTP on `<name>:443`.
- Default config counts per user (all protocols, HTTPS name + direct): unknown 31 · v2rayNG / v2rayN / Streisand / Happ 28 ·
  Hiddify / NekoBox / sing-box / Clash / Shadowrocket 24. HTTPS name alone: 10 (9 for v2rayNG-family apps).
- Docs (Altare): HTTPS names are `<name>.go.altare.global`, A names `<name>.go.tryaltare.ai`; set them in Settings → Network (Altare's
  Startup → Variables cannot add env vars); download the release ZIP locally, then Upload + Decompress ("Download from URL" fails on GitHub assets).
- Tests: per-UA unit tests (`tests/unit/clients.test.ts`); `sub-check.mjs` checks each app's list and passes real traffic through the full
  list; `real-connectivity.mjs --edge-xhttp` and a second edge CI step cover the setting on and off.

## [1.1.0] - 2026-12-08
More protocols on the single port, an optional HTTPS name, and a redesigned panel.
- Protocols: gRPC (VLESS / VMess / Trojan, gun + multi), XHTTP (VLESS, packet-up / stream-up), REALITY-Vision and REALITY-XHTTP,
  and WS 0-RTT variants — all on the one panel port (the gateway routes by TLS SNI, HTTP/2 preface and path). 33 links per user
  (32 Xray + MTProto) with an HTTPS name, 21 without; every one passes real traffic in the tests.
- Optional HTTPS name (`PUBLIC_DOMAIN` or Settings → Network) and direct name (`DIRECT_DOMAIN`). Empty by default: with no domain the
  panel behaves exactly like v1.0.1 (READY and every link on the public IP:port, no domain prompts). When set, the panel and first
  subscription URL use `https://<name>/` and WS / HTTPUpgrade / XHTTP configs are added on `<name>:443` with TLS and `alpn=http/1.1`.
  Generic fallbacks: `ALTARE_URL`, or the https host an admin opened the panel with.
- Fixed: XHTTP requests arriving on a reverse proxy's shared keep-alive connection returned 502 (the per-request upstream ignored its
  PROXY-header connection). sing-box / Clash VMess over TLS now use `aes-128-gcm` (sing-box's "auto" sends no body encryption over TLS, which Xray rejects).
- Subscriptions: `profile-web-page-url`, optional `support-url`, inline `content-disposition` file name for Hiddify / Clash profile names;
  per-config Xray / Fragment / sing-box exports on the subscription page.
- Updater: rolling back to a version older than 1.1.0 parks the inbounds it cannot serve and 1.1.0 re-enables them on the next update.
  The supervisor now stops a child that has not exited 20 s after an install was recorded (v1.0.1 can hang in its graceful shutdown)
  and restarts into the installed version. Updating *from* v1.0.1 still runs v1.0.1's own supervisor, which may exit about 16 s after
  the install — press Start once on the host (see DEPLOY.md).
- Redesigned UI (Persian RTL + English), server specs on the dashboard, faster pages (pre-compressed assets).
- Tests: `scripts/sub-check.mjs` (imports a subscription like v2rayNG / Hiddify / Clash / sing-box and passes real traffic through every
  link), an nginx HTTPS-edge emulation (`scripts/edge/start-edge.sh`) and a no-domain startup check in `real-connectivity.mjs`; CI job `https-edge`.

## [1.0.1] - 2026-12-08
Direct public IP:port only — the Cloudflare quick tunnel is gone.
- Removed: Cloudflare quick tunnel (tunnel service, cloudflared download/checksum code, `tunnelEnabled`/`tunnelProtocol` settings,
  `POST /api/admin/tunnel`, the seeded "Cloudflare Tunnel" server, Servers/Dashboard/Health/Settings UI in Persian and English,
  `CLOUDFLARED_BIN`, docs). A leftover `data/bin/cloudflared` from v1.0.0 is deleted on start.
- Migration 2: existing tunnel server rows are deleted; custom configurations that used them are re-pointed to the Direct server (nothing lost).
- Panel, subscription links, every Xray config and the MTProto proxy all use `http://<public-ip>:<allocated port>`, resolved in the
  Amyrax order: FORCE_HOST → PUBLIC_BASE_URL → DOMAIN → platform domain → saved domain → SERVER_IP / P_SERVER_IP (public only)
  → saved IP → raced public-IP discovery (ipify / ifconfig.me / 1.1.1.1). New `LINK_PORT` / `LINK_TLS` env overrides (as in Amyrax).
- `0.0.0.0` / `::` never reach a link (not even from FORCE_HOST); loopback/private addresses are used only when given explicitly in
  FORCE_HOST. Without a detectable public IP the READY block warns and no config links are generated instead of 127.0.0.1 links.
  Admin-visit learning ignores private/loopback/dotless hosts. Subscription URLs keep the PUBLIC_BASE_URL path.
- Tests: address-resolution/link-endpoint/READY unit tests, no-tunnel + migration integration tests; `real-connectivity.mjs` asserts
  every link and the subscription URL use the expected direct IP:port; CI runs the Altare-like container on the runner's interface IP
  and a second container with pure auto-detection.

## [1.0.0] - 2026-12-08
First release (pre-release).
- Single-port Node panel (Fastify + React): users, quotas, expiry (incl. start-on-first-use), periodic resets, bulk ops, RBAC admins, 2FA, audit log.
- Xray-core adapter: VLESS / VMess / Trojan over WebSocket and HTTPUpgrade, Shadowsocks over WebSocket — all on the panel port; live user sync via the Xray API; real per-user traffic and online status.
- Telegram MTProto proxy (Node, `dd` secrets) on the same port, per-user secrets, tg:// and t.me links.
- Smart subscriptions (Base64, Clash Meta, sing-box, Xray JSON, TLS Fragment, HTML page) with subscription-userinfo.
- Real connection tests per inbound driving the status labels; CI runs real clients against the release in an Altare-like container.
- Servers (direct / Cloudflare quick tunnel [removed in 1.0.1] / custom CDN addresses) with real health checks; Telegram admin bot; backups; in-panel update.