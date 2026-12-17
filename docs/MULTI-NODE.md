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
| GET | `/api/admin/nodes` | public shape; `password_enc` is never returned |
| POST | `/api/admin/nodes/test` | draft test before saving (URL policy → login → `/api/auth/status`) |
| POST | `/api/admin/nodes` | create (password required) |
| PUT | `/api/admin/nodes/:id` | update; a new password re-arms the status |
| DELETE | `/api/admin/nodes/:id` | removes the node and its assignments; local users stay |
| POST | `/api/admin/nodes/:id/test` | real connectivity test, stores `status`, `version`, `last_error` |
| POST/DELETE | `/api/admin/nodes/:id/locations`, `/api/admin/nodes/locations/:lid` | location management |
| GET | `/api/admin/users/:id/nodes` | assignments with node/location/remote id |
| PUT | `/api/admin/users/:id/nodes` | replace the set; `sync:false` stores without contacting nodes |
| POST | `/api/admin/users/:id/nodes/sync` | create/update the mirrored account on each node |
| DELETE | `/api/admin/users/:id/nodes/:nodeId` | unassign (best-effort remote delete) |
| GET | `/api/admin/users/:id/node-configs` | real configs per node, straight from that node |
| GET | `/api/admin/users?nodeId=|nodeMode=multi|none` | users-list source filter |

`POST /api/admin/users` accepts an optional `nodes: [{ nodeId, locationId? }]` and returns a per-node
verdict (`ok`, `detail`, `remoteUserId`, `configs`) next to the created user.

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

- `GET /sub/<token>` → local **and** node configs.
- `GET /sub/<token>?node=ID` → only that node; it never falls back to the local panel.
- `GET /sub/<token>?source=local|nodes` → one side only.
- A node that is disabled, failing or has no account contributes nothing; the other entries are untouched.
- The same link from two assignments is emitted once (dedupe by link).

## Identity and errors

`POST /api/admin/nodes/:id/test` stores what the remote says about itself (`instanceName`, `version`) and the
failure kind (`auth`, `network`, `api`, `timeout`) — the UI shows both, so a wrong password is not reported as
"unreachable". Migration 18 adds those two columns (additive).

## Remote users

`GET /api/admin/nodes/:id/users?search=` proxies the node's own user list and marks each row: `linked` (the
username exists locally) or remote-only. This is how an account created directly on a node is visible here.

## Explicitly not supported

- Panel kinds other than `arshia-panel`. The admin API shape is the contract; a different product would
  need its own client adapter.
- Cross-node traffic accounting: each node counts its own users; the central panel does not merge their
  byte counters into the local quota.
- Geographic truth: a node's country comes from the location code an operator assigns, not from an IP
  geolocation check of the node itself.

## Local test recipe (no proxy)

```bash
E2E_PORT=8798 E2E_DATA=/tmp/node-panel ARSHIA_NODES_ALLOW_PRIVATE=1 XRAY_BIN=/bin/false \
  ADMIN_USERNAME=nodeadmin ADMIN_PASSWORD=… node .e2e-server.mjs
```

Register `http://127.0.0.1:8798` as a node from the main instance. `tests/integration/nodes.test.ts`
does exactly this programmatically: two real panels on loopback, create user on the node, verify the
remote's own user list, retry for idempotency, kill the node and check isolation.
