# Performance, protocol feasibility, benchmark and Smart Connection (v1.3.0)

Everything here was measured with real Xray clients and real traffic; nothing is estimated.

## How it was measured
`node scripts/proto-bench.mjs --rtt 0,40,80 --down 32 --up 16` — starts the built panel (`ARSHIA_EGRESS_ALLOW_PRIVATE=1`,
benchmark-only), takes every config of a test user's subscription (v2rayNG user agent), dials each one through a real Xray 26.11.9
client and measures with the panel's own benchmark code (`src/services/benchmark.ts`):

- **ping** — median of 15 warm HTTP round trips on one kept-alive tunnel connection; **jitter** — mean |Δ| of consecutive pings
- **TTFB** — median of 3 cold starts: new tunnel connection → first response byte (includes the transport's own handshakes)
- **down / up** — 32 MiB GET / 16 MiB POST through the tunnel (Mbit/s); **loss** — failed probes / all probes
- **RTT emulation** — a user-space delay proxy in front of the panel port adds the RTT (half each way). `tc netem` is not available in
  the build sandbox (no root, no `tc`), so packet **loss could not be emulated**; the loss column is the probe failure ratio only.
- Host: 2 vCPU sandbox, Node 22, target = local HTTP server reached by name. Absolute Mbit/s are loopback numbers (CPU-bound); compare
  rows with each other, not with an internet link.

## Results (v1.3.0 data path = v1.2.0 data path; all 19 Xray configs, 0 % loss everywhere)
| Transport (VLESS unless noted) | ping ms @0/40/80 | TTFB ms @0/40/80 | down Mbit/s @0/40/80 | up Mbit/s @0/40/80 |
|---|---|---|---|---|
| WS | 0.9 / 41.0 / 82.9 | 21 / 98 / 185 | 2008 / 2025 / 995 | 2193 / 1819 / 849 |
| WS-0RTT | 0.5 / 41.1 / 84.0 | 16 / 56 / 103 | 4430 / 5415 / 1498 | 2824 / 1945 / 461 |
| HTTPUpgrade | 0.4 / 41.0 / 82.7 | 16 / 97 / 183 | 2720 / 2797 / 1991 | 4725 / 2071 / 1252 |
| gRPC (gun) | 15.3 / 41.5 / 82.7 | 62 / 56 / 106 | 1873 / 280 / 163 | 1047 / 383 / 283 |
| gRPC-multi | 0.6 / 41.7 / 81.3 | 61 / 83 / 138 | 1454 / 307 / 149 | 1270 / 413 / 273 |
| XHTTP packet-up | 30.2 / 41.2 / 81.6 | 20 / 57 / 96 | 3492 / 4055 / 7168 | 242 / 250 / 209 |
| XHTTP stream-up | 0.3 / 40.9 / 81.1 | 16 / 56 / 104 | 3430 / 4228 / 2440 | 3669 / 1731 / 1124 |
| REALITY-Vision (raw TCP) | 0.2 / 40.7 / 81.5 | 540* / 204 / 283 | 4298 / 4029 / 4166 | 4946 / 2370 / 1081 |
| REALITY-XHTTP stream-one | 0.4 / 40.7 / 81.1 | 125 / 202 / 288 | 1234 / 816 / 409 | 1594 / 191 / 96 |

VMess and Trojan over the same transports behave the same (full table: run the script). *one slow REALITY cold start; REALITY's server
contacts its camouflage target on every handshake, so its TTFB includes that extra round trip (inherent to REALITY).

## What the measurements say (and what was changed)
- **The gateway is not the bottleneck** for WS / HTTPUpgrade / XHTTP / REALITY: these are whole-connection byte pipes and run at
  Gbit/s on loopback at every RTT.
- **gRPC** falls to ~280 Mbit/s at 40 ms and ~160 Mbit/s at 80 ms. Experiment: splice direct gRPC connections straight to the Xray
  gRPC inbound (no HTTP/2 termination in Node; the first request's `:path` read by a throw-away HTTP/2 session, empty SETTINGS preface,
  client ACK filtered). Result at 40 ms: 244-292 Mbit/s down (unchanged) and TTFB +50 ms → **not kept**. The limit is grpc-go flow
  control in Xray itself, not the panel. Prefer WS-0RTT / XHTTP / REALITY when speed matters.
- **REALITY-XHTTP** drops with RTT (≈ 400 / 95 Mbit/s at 80 ms) — Xray's own HTTP/2 window inside the REALITY tunnel; the gateway only
  pipes bytes there. REALITY-Vision (raw) has no such limit.
- **XHTTP packet-up** warm ping ≈ 30 ms at 0 RTT and upload ≈ 240 Mbit/s: Xray's client paces POSTs (`scMinPostsIntervalMs` = 30 ms,
  CDN-friendly default). Hidden by any real RTT ≥ 30 ms; not changed (lowering it multiplies requests through CDNs).
- **0-RTT** saves exactly one RTT of cold start (WS 98 → 56 ms at 40 ms RTT; 185 → 103 at 80 ms).
- Xray policy / sockopt: no buffer or sockopt change was kept, because none was measured better on this data path (inbounds listen on
  loopback behind the Node gateway; TCP Fast Open / keepalive on loopback listeners cannot affect the public leg).

## Protocol feasibility matrix
| Protocol | Altare (1 TCP port, no UDP/TUN/caps) | Normal host | Status in v1.3.0 |
|---|---|---|---|
| VLESS / VMess / Trojan over WS, WS-0RTT, HTTPUpgrade | yes | yes | Fully Operational (CI real traffic) |
| VLESS / VMess / Trojan over gRPC (+ VLESS gRPC-multi) | yes (direct IP:port) | yes | Fully Operational (slower at high RTT, see above) |
| VLESS XHTTP (packet-up / stream-up; packet-up on HTTPS name) | yes | yes | Fully Operational |
| VLESS REALITY (Vision, XHTTP) | yes (direct IP:port) | yes | Fully Operational |
| Shadowsocks over WS | yes | yes | Fully Operational (clients need the SIP003 v2ray-plugin; left out of Xray-core app subscriptions) |
| MTProto (Telegram) | yes | yes | Fully Operational |
| HTTP/2 | yes (gRPC, XHTTP h2) | yes | Fully Operational as a transport |
| Shadowsocks raw TCP (incl. 2022) | no: random first bytes cannot be told apart from MTProto obfuscated2 on one port | needs its own port | Unsupported (not added) |
| VLESS raw TCP + TLS (own certificate) | TLS on the port is taken by REALITY SNI routing | possible with a 2nd port + cert | Not added |
| SOCKS5 / HTTP CONNECT | sniffable, but plaintext proxies are trivially detected and blocked by DPI | same | Not added by design (no real-network value) |
| Hysteria2 / TUIC / HTTP/3 (QUIC) | no UDP | needs a UDP port + sing-box | Unsupported in this release (not implemented, not claimed) |
| WireGuard / OpenVPN | no UDP/TUN | — | Dropped by the owner earlier; not added |

## Benchmark (admin) and Smart Connection
- Panel → **Benchmark & Smart**: run a benchmark through Loopback (this host only: panel + Xray + the host's route to the target) or
  through a configured server endpoint (dialled as a client app would). Every enabled config (each client variant) is measured with
  the probe account through a real local Xray client. Defaults: 3 cold + 10 warm probes, 10 MiB down, 5 MiB up per config
  (caps: 60 probes, 50 MiB, 25 MiB), one run at a time, ≥ 20 s between runs. Results are stored (`benchmarks` table, 30 days).
- Target: Settings → Network → "Benchmark target" (speed.cloudflare.com protocol: `/__down?bytes=N`, `/__up`), default
  `https://speed.cloudflare.com`. Absent results show **Not Tested**.
- Score 0-100 = (35 % latency + 15 % jitter + 10 % cold start + 25 % down + 15 % up) × (1 − loss)². Best = top score of the last
  24 h; fallback = best config of a different transport family.
- Settings → Network → "Smart Connection: order subscription configs by benchmark score" — **off by default**. When on, measured
  configs come first by score (a server's own result, else the loopback result for that config); unmeasured ones keep their order.
- Honest label: these are server-side measurements. They show how each config performs on this server, **not** on a user's network.

## Monitoring
Panel → **Monitoring** (`GET /api/admin/monitor`, refreshed every 5 s): CPU (last minute sample), load, RSS, host memory, live gateway
bandwidth (socket byte counters), active connections, per-protocol traffic since start, Xray / MTProto / bot status, error and warning
counts of the last hour with the latest ten, per-inbound health from the last real connection test, benchmark summary.
