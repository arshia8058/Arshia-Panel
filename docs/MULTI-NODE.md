# Multi-node (Node Management)

A **node** is another Arshia-Panel this instance drives through its real admin API. Nodes represent
locations (Netherlands, Sweden, …); a node may carry several locations, and a user may be assigned to
several nodes at once. Nothing here fabricates a config: a node's configs are whatever that node
answered.

## Data model (migration 17, additive only)

| table | meaning |
|---|---|
| `nodes` | one remote panel: `url`, `username`, `password_enc` (SecretBox), kind, enabled, cached `status`/`version`, `last_checked_at` |
| `node_locations` | `node_id` → ISO country `code` (+ display name, enabled). Many per node |
| `user_nodes` | many-to-many user ↔ node, plus `location_id`, `remote_user_id`, `remote_username`, `secret_enc`, per-row `status`/`last_error` |
| `node_ops` | audit trail: create/test/sync/assign/unassign, actor, ip, timestamp, never a secret |

No existing table is altered; local users, traffic, quota and expiry are untouched by any node action.

## API

| method | route | notes |
|---|---|---|
| GET | `/api/admin/nodes` | public shape; `password_enc` is never returned. Carries the detected `country { code, name, flag }`, `ip`, `geoState`, `publicUrl` and, per declared location, `matchesCountry` |
| GET | `/api/admin/node-info` | **on the destination panel**: instance name, version, public origin, its own detected country, hosts, user count. Consumed by a parent when it links this panel |
| POST | `/api/admin/nodes/test` | draft test before saving (URL policy → login → `/api/auth/status` → node-info → country) |
| POST | `/api/admin/nodes` | create (password required); discovery runs inside the call, so the row already has identity + country |
| PUT | `/api/admin/nodes/:id` | update; new address/credentials clear the cached country and re-run discovery |
| DELETE | `/api/admin/nodes/:id` | removes the node and its assignments; local users stay |
| POST | `/api/admin/nodes/:id/test` | real discovery: identity, version, country, error kind |
| POST/DELETE | `/api/admin/nodes/:id/locations`, `/api/admin/nodes/locations/:lid` | location management |
| GET | `/api/admin/users/:id/nodes` | assignments with node/location/remote id |
| PUT | `/api/admin/users/:id/nodes` | replace the set; `sync:false` stores without contacting nodes |
| POST | `/api/admin/users/:id/nodes/sync` | create/update the mirrored account on each node |
| DELETE | `/api/admin/users/:id/nodes/:nodeId` | unassign (best-effort remote delete) |
| GET | `/api/admin/users/:id/node-configs` | real configs per node, straight from that node |
| GET | `/api/admin/users?nodeId=|nodeMode=multi|none` | users-list source filter |

`POST /api/admin/users` accepts `configSource: 'local' | 'nodes' | 'both'` (default `both`) and an optional
`nodes: [{ nodeId, locationId? }]`, and returns a per-node verdict (`ok`, `detail`, `remoteUserId`, `configs`)
next to the created user.

## Config source: a user can live on nodes only

`users.config_source` (migration 19, default `both`) decides which side may serve a user:

| value | delivered |
|---|---|
| `local` | this panel's own entries; node assignments are ignored (but kept) |
| `nodes` | **only** the assigned nodes; no local entry, no Sudoku link, no fallback when a node is down |
| `both` | local + nodes (the behaviour of every user created before this field existed) |

`core.configsFor()` is the single place that enforces it, so subscriptions, the admin config list, QR and the
preview all agree. Guard rails: `nodes` without an assignment is a 400, a node-only user whose nodes all fail
is rolled back instead of being stored empty, the last assignment of a node-only user cannot be removed, and
`config-recount` skips node-only users (their `config_count` is what the nodes actually returned).

## Node country and identity

The country of a node is the country of **that destination**, resolved in this order:

1. `GET /api/admin/node-info` on the node — what it detected for its own public address (best answer);
2. GeoIP of the origin the node serves configs with (`publicUrl`);
3. GeoIP of the address this panel dials.

A lookup that cannot decide stores `geo_state = 'unknown'` and `country_code = NULL`; the UI shows
«کشور نامشخص» and no flag. The two-letter codes an operator assigns as *locations* are labels: they are kept
(used for remarks when no country is known) and each one is flagged `matchesCountry` against the detected
country, so a wrong label is visible instead of silently becoming the node's country. `ARSHIA_NO_GEOIP=1`
turns the providers off entirely (both for this panel's own servers and for nodes).

Remote sessions are cached per node for five minutes and re-established once when the destination rejects
them; logging in on every config fetch hit the remote's own login limiter and made one node of a three-node
subscription disappear.

## Semantics that matter

- **Isolation:** a node call is wrapped per assignment. One unreachable node records `status=error` and
  never undoes the local user, never blocks the other nodes and never deletes a successful assignment.
- **Idempotency:** `remote_user_id` is stored after the first create. A retry PUTs the same account; a
  remote 404 recreates it once with the same stored secret. A second sync cannot create a duplicate.
- **Local data is never moved:** assigning, syncing or unassigning a node does not touch `quota_bytes`,
  `expire_at`, `used_up/used_down` or the subscription token.
- **Rollback:** the local user is created and flushed before any node is contacted. If the node fan-out
  fails entirely, the user still exists and the failure is reported per node (the admin can retry the
  exact failing node). The alternative — deleting a user because a remote panel is down — was rejected.

## Security

- URL policy: HTTPS required; `http` only when every resolved address is private **and**
  `ARSHIA_NODES_ALLOW_PRIVATE=1` (tests / explicit LAN setup). Credentials in the URL, fragments and
  redirects are refused; **every** DNS answer is checked (no single-answer rebinding hole).
- 12 s timeout, 1 MiB response cap, `redirect: 'manual'`, bounded error text.
- Node passwords and per-user remote secrets are encrypted with the panel's `SecretBox`; they are absent
  from list responses, logs and `node_ops`.
- A panel with TOTP enabled cannot be linked (the login answers `totpRequired`): the node needs a
  dedicated admin without 2FA. This is reported, never worked around.


## Config generation (the path that matters)

`core.configsFor(userId, { nodeId?, localOnly? })` is the single source of every config: the panel's own
entries, then one entry per config of every assigned node, fetched from that node's admin API
(`NodeService.configEntriesFor`). A remote link is parsed with `parseShareLink`, so Clash, sing-box and
Xray-JSON output work exactly as for a local entry; the entry keeps `source = { nodeId, nodeName, location }`
and its `remark` starts with `NL · Panel NL · …`.

- Config generation: `GET /sub/<token>` → local **and** node configs according to the user's `config_source`;
  `?node=ID` → only that node, never a fallback to the local panel; `?source=local|nodes` selects one side.
- A node that is disabled, failing or has no account contributes nothing; the other entries are untouched.
- The same link from two assignments is emitted once (dedupe by link).

## Identity and errors

`POST /api/admin/nodes/:id/test` stores what the remote says about itself (`instanceName`, `version`) and the
failure kind (`auth`, `network`, `api`, `timeout`) — the UI shows both, so a wrong password is not reported as
"unreachable". Migration 18 adds those two columns (additive).

## Remote users

`GET /api/admin/nodes/:id/users?search=` proxies the node's own user list and marks each row: `linked` (with
`linkedBy: remote-id | username`), `localUserId`, `localUsername`, plus the node's own `quotaBytes`, `used`,
`expireAt` and `effectiveStatus`. Mapping prefers the `remote_user_id` recorded in `user_nodes`; the username
is a labelled fallback only. A sync that meets an account created directly on the node adopts it (409 →
lookup by exact username → PUT) instead of failing forever.

## Explicitly not supported

- Panel kinds other than `arshia-panel`. The admin API shape is the contract; a different product would
  need its own client adapter.
- Cross-node traffic accounting: each node counts its own users; the central panel does not merge their
  byte counters into the local quota (each node's usage is readable through its own user list).
- A "declared location" is not a country: when the lookup fails the node reports `unknown`, never a guess.

## Local test recipe (no proxy)

```bash
E2E_PORT=8798 E2E_DATA=/tmp/node-panel ARSHIA_NODES_ALLOW_PRIVATE=1 XRAY_BIN=/bin/false \
  ADMIN_USERNAME=nodeadmin ADMIN_PASSWORD=… node .e2e-server.mjs
```

Register `http://127.0.0.1:8798` as a node from the main instance. `tests/integration/multi-node-e2e.test.ts`
is the reference scenario: three real panels on loopback (NL/SE/DE) with distinct public addresses, a dead
node and an unresolvable one, 23 assertions from discovery to delete, with the country resolver injected so
the suite is deterministic and offline. `nodes.test.ts` and `nodes-three.test.ts` cover the older
registry/idempotency paths.
