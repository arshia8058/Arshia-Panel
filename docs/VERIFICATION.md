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
| Release ZIP in Pterodactyl Node image as UID 988, cap-drop ALL, single TCP port: Xray download, real clients through the one port, sing-box client, restart recovery | GitHub Actions (`altare-emulation` job) | see the CI run linked in the release notes / report artifact |
| Live Altare | — | ⏳ not run (owner's request) |
