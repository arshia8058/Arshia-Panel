# Amyrax Panel → Arshia-Panel feature parity

Source of the inventory (Phase 1, 2026-12-08): the public site https://amyraxvpn-main.github.io/Amyrax-Panel and the public repository
https://github.com/AmyraxVPN-Main/Amyrax-Panel (v1.12.1: README, CONFIGS.md, RAILWAY.md, UPDATES.md, panel HTML/JS route names).
Arshia-Panel is an independent implementation (no Amyrax code, assets or branding).

Legend: ✅ implemented and tested · 🟡 implemented with a documented difference · ❌ not reproduced (reason given)

| # | Amyrax feature | Arshia-Panel | Status |
|---|---|---|---|
| 1 | Single release ZIP, `node index.js`, Node host (Pterodactyl / Bot-Hosting style), PORT / SERVER_PORT | Same pattern; no `npm install` needed at all (Amyrax needs it) | ✅ |
| 2 | READY message with the real panel URL | READY block with public URL, data dir, DB driver, setup token | ✅ |
| 3 | First-run password setup / `PANEL_PASSWORD` / `SETUP_KEY` | Setup token (console + `data/setup-token.txt`) or `ADMIN_USERNAME`/`ADMIN_PASSWORD` | ✅ |
| 4 | Panel path (`PANEL_PATH`, default `/amyrax`) | `BASE_PATH` (default `/`) | ✅ |
| 5 | Persistent data dir (`AMYRAX_DATA_DIR`, `/data` on Railway) | `DATA_DIR` (default `./data`), SQLite DB | ✅ |
| 6 | `FORCE_HOST`, `PUBLIC_BASE_URL`, `DOMAIN`, `LINK_PORT`, `LINK_TLS` | `FORCE_HOST`, `PUBLIC_BASE_URL`, `DOMAIN`, `LINK_PORT`, `LINK_TLS` + Settings → Network (link host / port / TLS). Same resolution order as Amyrax `resolvePublicHost` (FORCE_HOST → base URL → DOMAIN → saved domain → SERVER_IP/P_SERVER_IP → saved IP → ipify/ifconfig.me/1.1.1.1); like Amyrax there is no tunnel — all links are the direct public IP:allocated port, and 0.0.0.0/127.0.0.1 never reach a link | ✅ |
| 7 | Users: create, edit, disable, renew, delete, change sub link | Same + suspend/reactivate, reset usage, regenerate credentials, bulk ops with confirmation | ✅ |
| 8 | Quota + validity, `0 = unlimited` | Same | ✅ |
| 9 | Validity starts on first connection | `startOnFirstUse`: activated by the first real traffic measured by Xray/MTProto (opening the sub page does not count) | ✅ |
| 10 | Periodic quota reset | none / daily / weekly (Saturday) / monthly, Tehran time | ✅ |
| 11 | Per-user protocols and note | Same | ✅ |
| 12 | Device limit "not enforced" | Enforced for MTProto (distinct client IPs); monitored for Xray (online IP list) | 🟡 |
| 13 | One smart subscription link per user, client detection by UA | Same (Clash/FlClash → YAML, sing-box → JSON, v2rayNG/V2rayN/Hiddify/Shadowrocket/Streisand → Base64, browser → HTML page) | ✅ |
| 14 | Subscription page: status, usage, expiry, usage chart (Tehran time), copy config, QR, app guide | Same (server-rendered, 14-day chart, per-config QR, per-app format links) | ✅ |
| 15 | `subscription-userinfo` header (usage/expiry in apps) | Same + `profile-update-interval`, `profile-title` | ✅ |
| 16 | Formats: Base64, Clash/FlClash, sing-box, V2rayNG, Fragment | Base64, plain, Clash Meta, sing-box, Xray JSON, Xray JSON + TLS Fragment, JSON info | ✅ |
| 17 | Sub filters `?isp=…`, `?proto=`, `?limit=`, `?format=fragment` | `?proto=`, `?limit=`, `?format=`; ISP profiles ❌ (they depend on the clean-IP scanner, see #27) | 🟡 |
| 18 | VLESS: HTTPUpgrade, gRPC, XHTTP | VLESS WS + HTTPUpgrade. gRPC/XHTTP ❌: gRPC needs HTTP/2 end-to-end and XHTTP needs request-level proxying; not offered rather than offered untested | 🟡 |
| 19 | VMess: WS, HTTPUpgrade, gRPC | VMess WS + HTTPUpgrade (gRPC ❌ as above) | 🟡 |
| 20 | Trojan: WS, HTTPUpgrade, gRPC | Trojan WS + HTTPUpgrade (gRPC ❌ as above) | 🟡 |
| 21 | Shadowsocks over WS (v2ray-plugin, AES-256-GCM) | Same framing, method selectable (aes-256-gcm / aes-128-gcm / chacha20-ietf-poly1305); verified with an Xray client | 🟡 |
| 22 | Config names: user + flag/country + number | `prefix · user · PROTO-transport · server` (no GeoIP flag: no geo database is shipped) | 🟡 |
| 23 | Custom configs ("Studio"): address/port/path/Host/SNI/fingerprint overrides, preview, save to sub | Configurations page: same overrides except a custom path (paths are inbounds; add one on the Protocols page) | 🟡 |
| 24 | Export a config as Xray outbound / sing-box outbounds | Same | ✅ |
| 25 | Panel egress through another server (link or Xray outbound JSON), validate with Xray core, apply + restart | Same (`xray -test` validation, no silent fallback to direct) | ✅ |
| 26 | Live stats: send/receive, live speed, traffic, host resources | Dashboard + Analytics + System Health; all measured (gateway byte counters, Xray StatsService, MTProto counters, process/OS metrics) | ✅ |
| 27 | Iran smart optimisation: Cloudflare clean-IP scanner, jitter, ISP profiles, low-jitter groups | ❌ The scanner runs in the visitor's browser against Cloudflare edges; it is out of scope for this build. TLS Fragment output and Clash `url-test` / sing-box `urltest` "Auto Select" groups ARE implemented | 🟡 |
| 28 | 0-RTT WebSocket early data | ❌ not offered (would need `?ed=` handling end-to-end; untested combos are not shipped) | ❌ |
| 29 | Backup/restore users with merge preview, no silent overwrite | Same (merge or explicit overwrite), plus full DB snapshots with restore-on-restart | ✅ |
| 30 | In-panel update from GitHub releases with automatic rollback | Same mechanism (supervisor, health-checked restart, rollback, upload ZIP) | ✅ |
| 31 | Public connectivity check (DNS, reaches panel, HTTPS, WebSocket) | Same, per server | ✅ |
| 32 | Persian, responsive, keeps last data on network errors | Persian RTL + English LTR, responsive, offline banner keeps last data | ✅ |
| 33 | No global request queue for sub/user creation | Same (direct handlers); a generous per-IP limit protects `/sub` from abuse (120/min) | 🟡 |
| 34 | Railway fork deploy, `/healthz` | `/healthz` + `/health`; Railway works with `node index.js` (not separately tested) | 🟡 |
| 35 | MTU / CLIENT_MTU setting | ❌ only meaningful for TUN clients; not applicable to the generated proxy configs | ❌ |
| 36 | Telegram channel / support links | Not copied (branding) | — |

## Additions beyond Amyrax (spec)
Multiple admins with RBAC (owner/admin/operator/viewer), login history, session management, optional TOTP 2FA, audit log of every admin/bot action,
Telegram MTProto proxy (per-user `dd` secrets, tg:// + t.me links, QR, real resPQ test), Telegram admin bot, multiple logical servers with
real health checks, Argon2id, AES-256-GCM encryption at rest for credentials/tokens, real connection tests per inbound,
status labels driven by those tests, DB maintenance, capability detection.

## WireGuard and OpenVPN — removed by decision (2026-12-08)
The owner asked to drop both from the panel (no modules, pages or adapters) because the target host (Altare: non-root UID 988, no
`/dev/net/tun`, no `CAP_NET_ADMIN`, one allocated TCP port, UDP likely blocked) cannot run their servers.

Sanity check performed before removal (sandbox, as a non-root user):
- **WireGuard**: a userspace server path that needs neither root nor a TUN device DOES exist — Xray-core's own `wireguard` inbound
  (gVisor netstack). Verified: Xray WG inbound + Xray WG outbound as client passed real traffic (HTTP 204) as UID 1000. **However
  WireGuard is UDP-only**: it would need inbound UDP on the allocated port, which Altare probably does not forward (unverified — inbound
  UDP cannot be measured from inside the container). There is no TCP transport for standard WireGuard clients.
- **OpenVPN**: every server implementation needs a TUN/TAP device (root or `CAP_NET_ADMIN`); no mainstream userspace OpenVPN server exists.

The adapter interface (`src/adapters/types.ts`) is unchanged, so a WireGuard adapter (e.g. Xray's userspace WG inbound) can be added for a
host with inbound UDP, and an OpenVPN adapter for a VPS with TUN.

## Cloudflare quick tunnel — removed by decision (v1.0.1, 2026-12-08)
The owner wants everything on the server's public IP and allocated port, like Amyrax. v1.0.1 removes the tunnel completely
(service, cloudflared download, settings, admin routes, UI, the seeded "Cloudflare Tunnel" server). Migration 2 deletes existing
tunnel server rows and re-points custom configurations that used them to the Direct server, so no configuration is lost.
