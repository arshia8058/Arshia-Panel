# Development checklist

Status: ✅ done & verified · 🟡 done with documented limitation · ⏳ waiting on the owner · ❌ not done

## Phase 1 — Amyrax inventory
- ✅ Site + public repo inspected; parity table in `docs/AMYRAX-PARITY.md` (36 items; gaps documented with reasons)

## Phase 2 — Altare capabilities
- ✅ Facts from the earlier real Altare probe recorded (`docs/CAPABILITIES.md`); runtime capability detection in the panel (System Health)
- ✅ Altare emulation in CI (Pterodactyl Node image, UID 988, cap-drop ALL, single TCP port, no TUN)
- ⏳ Live Altare probe of this build (owner asked not to use his Altare account)

## Phase 3 — Database / architecture
- ✅ SQLite schema with all spec entities + migrations (node:sqlite / sql.js WASM, same file)
- 🟡 Prisma replaced by a portable SQL layer (native engines are not allowed on the target host) — see ARCHITECTURE.md
- ✅ Adapter interface (`ProtocolAdapter`) shared by Xray and MTProto

## Phase 4 — Auth / backend
- ✅ Fastify REST API, Argon2id (WASM), sessions (hashed, HttpOnly, SameSite=Strict), CSRF, rate limits, login lockout
- ✅ RBAC (owner/admin/operator/viewer), multiple admins, login history, session management, password change, TOTP 2FA, audit log
- ✅ Encryption at rest (AES-256-GCM) for credentials, sub tokens, bot token, TOTP secrets; secret redaction in logs
- ✅ Offline recovery: `node index.js --reset-password <user> <pass>`

## Phase 5 — Frontend
- ✅ React + TS + Tailwind + Recharts, dark/neon-green, collapsible sidebar, mobile bottom nav, Persian RTL / English LTR
- ✅ Pages: Dashboard, Users, Configurations, Subscriptions, Protocols, Telegram Proxy, Servers, Traffic Analytics, Activity Logs, Telegram Bot, Settings, System Health
- 🟡 Update panel (reused from ArshiaRouter) is Persian-only text

## Phase 6 — Amyrax equivalents
- ✅ Users/quota/expiry/first-use/periodic reset/protocols/note, smart subscription + user page, formats, custom configs, outbound export, egress, backup/restore merge, in-panel update, connectivity check, live stats
- 🟡 gRPC / XHTTP / 0-RTT / clean-IP scanner / ISP profiles not reproduced (reasons in parity doc)

## Phase 7 — Xray
- ✅ Official Xray-core download, SHA-256 verified (latest via release redirect + `.dgst`, pinned 26.11.9 fallback)
- ✅ VLESS/VMess/Trojan × WS/HTTPUpgrade + Shadowsocks/WS on the panel port (gateway → loopback inbounds)
- ✅ Live user add/remove via `xray api adu/rmu`; crash auto-restart; `xray run -test` before applying structural changes
- ✅ Real per-user traffic (StatsService), online users, quota/expiry/suspension enforcement (verified: connections refused)
- ✅ Real connection test per inbound (real Xray client + HTTP through SOCKS) drives the status labels

## Phase 8 — MTProto
- ✅ Node MTProto proxy (obfuscated2, `dd` secrets) on the same port as HTTP (first-bytes sniffing), per-user secrets, replay protection, device limit, byte counting
- ✅ Real test: req_pq_multi → resPQ from a real Telegram DC through the proxy; expired user's secret rejected
- 🟡 Fake-TLS (`ee`) secrets and promoted-channel ad tags not implemented

## Phase 9 — WireGuard / OpenVPN
- ✅ Removed by owner decision (2026-12-08); sanity check recorded (Xray userspace WG works without root/TUN but needs inbound UDP; OpenVPN needs TUN)

## Phase 10 — Subscriptions / analytics / bot
- ✅ All formats tested (base64/plain/clash/singbox/xray/fragment/html/json), filters, userinfo headers, revoke/regenerate
- ✅ Analytics: daily/monthly/per-user/per-protocol/remaining from real counters
- 🟡 Telegram bot: alerts + commands, token validated with getMe, admin-chat allow-list — tested against a local Bot API stand-in; not yet run with a real bot token (needs the owner's token)

## Phase 11 — Integration / security / real connectivity
- ✅ 48 vitest tests (unit + integration) on node:sqlite and sql.js
- ✅ `scripts/real-connectivity.mjs`: real Xray clients through every generated link, MTProto resPQ, traffic accounting, Xray-JSON format with real Xray, sing-box format with real sing-box (CI), suspension/expiry enforcement
- ✅ CI on Node 20 + 22; release workflow on `v*` tags (tests → ZIP → smoke on Node 20/22 both drivers → publish)

## Phase 12 — Deploy to Altare
- ✅ Release ZIP + deploy guide (`docs/DEPLOY.md`, `README-INSTALL.md` inside the ZIP)
- ⏳ Live Altare deployment + restart-persistence check on Altare — waiting for the owner's go-ahead (restart persistence verified in the CI container: 19/19 after `docker restart`)

## v1.0.1 — direct IP:port only
- ✅ Cloudflare quick tunnel removed (code, settings, routes, UI fa/en, docs, tests); migration 2 removes old tunnel server rows safely
- ✅ All links / subscriptions / MTProto use the detected public IP:allocated port (Amyrax order); FORCE_HOST / LINK_PORT / LINK_TLS overrides; 0.0.0.0 / 127.0.0.1 never in links
- ✅ READY block prints `http://<public-ip>:<port>/`
