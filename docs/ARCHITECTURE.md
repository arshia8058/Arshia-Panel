# Architecture

```
            one public TCP port (PORT / SERVER_PORT)
                         │
                  ┌──────▼──────┐  first bytes = HTTP?  ──► Fastify (panel, REST API, /sub, /healthz)
                  │  Gateway    │  HTTP Upgrade on an inbound path ──► raw pipe to loopback Xray inbound
                  │ (net.Server)│  not HTTP (64-byte obfuscated2 header) ──► MTProto adapter ──► Telegram DC :443
                  └─────────────┘
Everything is served directly on the server's public IP and this one port — no tunnel. Fastify's own listener is
internal (127.0.0.1:<random>); clients only ever see <public-ip>:<port> (src/services/publicurl.ts → linkEndpoint).
```

* **Backend**: Node + TypeScript + Fastify (`src/`). Bundled into one `index.js` with esbuild for releases.
* **Frontend**: React + TypeScript + Tailwind + Recharts (`frontend/`), built to `public/`.
* **Database**: SQLite via `node:sqlite` (Node ≥ 22.13) or sql.js WASM (Node 20) — `src/db/driver.ts`, same file format.
  Schema in `src/db/database.ts` (versioned migrations via `PRAGMA user_version`).
  Tables: admins, sessions, login_history, settings, users, subscriptions, servers, protocols, inbounds, clients, configurations,
  traffic_logs (30-min buckets), activity_logs, events, notifications, telegram_integrations, system_health, backups.
* **Prisma — deviation**: the spec asked for Prisma. Prisma needs native query-engine binaries (or its newer driver adapters plus
  a native SQLite driver), which is exactly what fails on Pterodactyl-style hosts without build tools; the project's distribution rule
  is "no native modules". The SQL is kept PostgreSQL-compatible (INTEGER/TEXT/REAL, explicit FKs, no SQLite-only features in queries
  except `ON CONFLICT`, which PostgreSQL also has), so a Postgres driver can be added behind `src/db/driver.ts`.
* **Security**: Argon2id (hash-wasm, pure WASM) for admin passwords; AES-256-GCM (`SecretBox`) for user credentials, subscription
  tokens, the bot token and TOTP secrets, key in `data/secret.key` or `ARSHIA_SECRET_KEY`; session cookies (HttpOnly, SameSite=Strict,
  hashed in DB); CSRF header + Origin check; per-IP rate limits; login lockout; RBAC on every route; strict zod validation;
  CSP/X-Frame-Options/nosniff headers; secrets redacted from logs; Xray blocks proxied connections to loopback/private ranges.

## Protocol adapters (`src/adapters`)
Common interface `ProtocolAdapter` (`types.ts`): `detectCapability`, `health`, `status`, `sync(users)`, `buildConfigs(user, endpoints)`,
`start`, `stop`.
* `xray/` — downloads the official Xray-core release (`binary.ts`, SHA-256 from the release `.dgst` / pinned), writes the server config
  (`config.ts`; inbounds on 127.0.0.1, StatsService/HandlerService API), runs and supervises the process (`service.ts`). User changes are
  applied live with `xray api adu/rmu` (no restart, no dropped connections); structural changes validate with `xray run -test` first.
  Traffic: `statsquery -reset` every 30 s per client email `u<id>.<inbound>`; online users: `statsgetallonlineusers`.
* `mtproto/` — Node implementation of the MTProto proxy obfuscated2 transport with "dd" (padded intermediate) secrets; per-user secrets,
  replay protection, device limit, byte counting; `client.ts` is a real probe (req_pq_multi → resPQ from Telegram).
* `singbox/` — sing-box profile/outbound serializer (sing-box ≥ 1.11 schema).
* Adding a protocol: implement `ProtocolAdapter`, register it in `services/core.ts` (start/sync/configsFor/protocolStatus).

## Status labels
`fully_operational` only after a real connection test passed through the generated link; `partially_supported` when some inbounds pass or
for Shadowsocks (verified with an Xray client only); `not_tested` before the first test; `service_offline` when the process is down or the
test failed; `configuration_only` when no inbound is enabled. Tests run at start, every 6 h and on demand (Protocols page).
