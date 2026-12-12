# Phase 2 — Altare host capabilities

Facts below come from an earlier real probe on Altare (sibling project ArshiaTerminal, 2026-12-08, app on node sg-sgp02) and from the
Pterodactyl egg Altare uses. The Altare account was NOT used for this project (owner's request); instead CI emulates it.

| Capability | Altare (measured earlier) | How Arshia-Panel uses it |
|---|---|---|
| Node.js | 20.20.2 (Debian 12, glibc 2.36, x64) | Node ≥ 20; sql.js WASM DB on Node 20, node:sqlite on 22.13+ |
| User | UID 988, no passwd entry, not root | No root needed anywhere |
| Ports | one allocated TCP port (`SERVER_PORT`) | Everything (panel, subscriptions, Xray WS/HTTPUpgrade, MTProto) multiplexed on that one port |
| UDP | outbound QUIC to Cloudflare failed → UDP likely blocked; inbound UDP unknown | No UDP protocols offered; everything runs over TCP on the single allocated port |
| TUN / CAP_NET_ADMIN | not available | No TUN-based servers (WireGuard/OpenVPN removed) |
| Exec of downloaded binaries | allowed in /home/container and /tmp | Xray-core is downloaded into `data/bin` and checksum-verified |
| Outbound internet | HTTPS 443 and 7844 OK; GitHub API sometimes rate-limited | Downloads use release redirects + `.dgst` files, pinned fallback |
| Persistence | /home/container persists; /tmp is a 100 MB tmpfs | All state in `data/` next to index.js |
| Process model | one start command, restart from the panel | Built-in supervisor; Xray child is restarted on crash |

Runtime detection: the panel measures these itself at start (System Health page → Host capabilities): UID, container type, memory,
disk, exec permission, `/dev/net/tun`, `CAP_NET_ADMIN`, outbound HTTPS, Telegram DC reachability.

## Emulation used for verification
CI job `altare-emulation` runs the release ZIP in `ghcr.io/pelican-eggs/yolks:nodejs_20` (the Pterodactyl Node image) with
`--user 988:988 --cap-drop ALL --security-opt no-new-privileges`, only one TCP port published, no `/dev/net/tun`, and then runs
`scripts/real-connectivity.mjs` from the host through that single port with real Xray and sing-box clients.
