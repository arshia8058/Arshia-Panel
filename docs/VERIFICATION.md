# What was verified, where

| Check | Where | Result |
|---|---|---|
| 7 Xray inbounds (VLESS/VMess/Trojan × WS/HTTPUpgrade, SS/WS) pass real HTTP through a real Xray client using the generated share link | Sandbox (Linux arm64, Node 22, Xray 26.11.9), panel built-in test | ✅ HTTP 204 each |
| Same, through a real user's subscription (links parsed by an independent parser), incl. a 2 MB download per link | Sandbox, `scripts/real-connectivity.mjs` | ✅ 19/19 checks |
| MTProto user link: Telegram DC answers `resPQ` through the proxy | Sandbox → real Telegram DC2 | ✅ ~300 ms |
| Traffic accounted to the user (Xray stats + MTProto counters), per-day series | Sandbox | ✅ 12–14 MB counted |
| Suspended / expired users: connections refused, empty subscription, MTProto secret rejected; reactivation works again | Sandbox | ✅ |
| `format=xray` full client config works with a real Xray client | Sandbox | ✅ |
| Xray userspace WireGuard inbound without root/TUN (sanity check for the removal decision) | Sandbox, UID 1000 | ✅ works (but UDP-only) |
| Release ZIP runs without node_modules (node:sqlite and sql.js), READY block, login, user, subscription | Sandbox | ✅ |
| Xray crash → automatic restart | Sandbox (process killed) | ✅ |
| Release ZIP in Pterodactyl Node image as UID 988, cap-drop ALL, single TCP port: Xray download, real clients through the one port, sing-box client, restart recovery | GitHub Actions run 48058605332 (`altare-emulation` job): container reported uid=988, no /dev/net/tun, CapEff 0, Node v20.20.2, sql.js | ✅ 21/21 (incl. real sing-box client), 19/19 again after `docker restart` |
| Telegram bot commands / alerts / allow-list | vitest against a local Bot API stand-in | ✅ (real bot token not used) |
| v1.0.1 direct IP:port (no tunnel): every link + subscription URL on the runner interface IP:port, real traffic VLESS/VMess/Trojan × WS/HU + SS + MTProto + sing-box | GitHub Actions run 48064441187 (`altare-emulation`, UID 988, cap-drop ALL, FORCE_HOST=10.1.1.10, port 25565) | ✅ 23/23, 21/21 after `docker restart` |
| v1.0.1 pure auto-detection (no FORCE_HOST / SERVER_IP): READY printed `http://20.120.222.171:25566/` (runner public IP), all 8 links + sub URL on that IP:port, real traffic dialled via the published port | Same run, second container | ✅ 21/21 |
| v1.0.1 sandbox: links on the interface IP (172.16.0.5:<port>) and on the auto-detected public IP (35.86.241.219:24567) | Sandbox (arm64, Node 22) | ✅ 21/21 each |
| Migration 2 on a real v1.0.0 database: "Cloudflare Tunnel" server row removed, Direct kept, schema 1 → 2 | Sandbox | ✅ |
| Live Altare | — | ⏳ not run (owner's request) |
