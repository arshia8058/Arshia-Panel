# Addressing: HTTPS name vs direct IP, per transport

Arshia-Panel has two ways to reach the same server:

- **Direct** — the server's public IP (or `DIRECT_DOMAIN`) and the panel port, no TLS of its own
  (`servers.kind = 'auto'`).
- **HTTPS name** — a domain in front of the panel that terminates TLS on :443
  (`servers.kind = 'https'`, resolved from `PUBLIC_DOMAIN` → Settings → Network → learned https admin visit).

Both exist at the same time, but they are **not interchangeable**: the HTTPS edge only accepts WebSocket,
HTTPUpgrade and (when `xhttpOnEdge` is on) XHTTP. It does not carry raw TCP, gRPC or REALITY. That is a
protocol limit, not a panel setting.

## Which address can carry which transport

| transport | HTTPS name :443 | direct IP:port | remarks |
|---|---|---|---|
| `ws` (WS, WS-0RTT) | ✅ | ✅ | the only transports the edge forwards |
| `httpupgrade` | ✅ | ✅ | |
| `xhttp` | ✅ only if `xhttpOnEdge` | ✅ | edge uses HTTP/2 + packet-up |
| `grpc` | ❌ | ✅ | gRPC never goes through the edge |
| `raw` (TCP) | ❌ | ✅ | only with REALITY or a certificate (panel TLS / `security=tls`); plain TCP without TLS is refused by the link builder |
| REALITY (any transport) | ❌ | ✅ | REALITY terminates TLS itself on the panel port |

So: **HTTPS alone is not enough.** If the plain HTTP address stops working, WS/HTTPUpgrade/XHTTP can move to
the HTTPS name, but raw TCP, gRPC and REALITY need a reachable direct IP (a different port, or
`DIRECT_DOMAIN`/A record pointing at the same server).

Subscription and MTProto are separate: the subscription URL is served by the panel itself (use the HTTPS
name when the HTTP address is blocked), MTProto listens on its own port and is advertised with the direct
address.

## Two independent knobs

1. **Server transport scope** — `servers.transports` (JSON array, empty = all). Per server, not per inbound.
   Example: create a custom server `Direct TCP` (`198.51.100.5:8443`, tls off, transports `raw,grpc`) and a
   `HTTPS` server scoped to `ws,httpupgrade,xhttp`. Configs are then generated against the address that can
   actually carry them.
2. **Network transport policy** — Settings → Network → *Address per transport* (`settings.network.transportRoutes`):
   `both` · `edge` (only the HTTPS name) · `direct` (only the direct server). It steers the two built-in servers
   by transport; custom servers always keep their own explicit scope.

With an HTTPS name configured, the default is **edge** for the transports the edge can carry (`ws`,
`httpupgrade`, `xhttp` when `xhttpOnEdge`): those configs come as `https://<name>:443` only, no dead plain
duplicate. Without an HTTPS name — and for the transports the edge cannot carry (`raw`, `gRPC`, `REALITY`) — the
default stays `both`, as before. REALITY inbounds are never steered by the policy (REALITY+raw and REALITY+XHTTP
keep their direct address). Choose `both` explicitly to get direct + HTTPS duplicates again. Changing either knob
changes the links generated from then on — configs are built per request, nothing is stored per user, so **no
migration is needed** and no user record is touched. A `configurations` row that pins `overrides.address` keeps
its own address.

## What the panel refuses to do

- Never emits a config for a transport an address cannot carry: an `edge` route for `raw`/`grpc`, or for
  `xhttp` with `xhttpOnEdge` off, produces **no** configs and a warning in `/api/admin/config-catalog`,
  `/api/admin/config-preview` and the addressing report — no "looks valid, cannot connect" link.
- `edge` means edge: it never silently falls back to the direct address (use `both` for that).
- An HTTPS name that is unset (`httpsName() === null`) yields no https configs, as before.
- A pinned configuration (Configurations page) that points at a server follows that server's transport scope and
  the transport policy, like any generated config. The one exception is an explicit `address` override: that
  configuration is its own endpoint (the admin pinned the address, not the server), so the server's scope does
  not gate it — existing overrides keep working.
- When an HTTPS name exists but the HTTPS server is disabled while a transport is routed to `edge`, the catalog
  and the addressing report say so instead of only showing zero configs.

## Inspecting it

`GET /api/admin/addressing` (permission `dashboard.read`) returns, per transport:

```json
{
  "httpsName": "panel.example.com",
  "directAddress": "203.0.113.10:24567",
  "xhttpOnEdge": true,
  "routes": { "ws": "edge" },
  "transports": [
    { "transport": "ws", "policy": "edge", "inbounds": 1, "edgeCapable": true,
      "httpsConfigs": 4, "directConfigs": 0,
      "servers": [{ "id": 2, "name": "HTTPS", "kind": "https", "address": "panel.example.com", "port": 443, "tls": true }] }
  ],
  "warnings": []
}
```

`httpsConfigs` / `directConfigs` are counted from the configs the panel really generates, not from the
settings — the same source the catalog and the subscription use — and they are grouped by the side of the
routing that produced them (the HTTPS server vs the direct/custom servers), not by the endpoint's TLS flag: a
direct server with `linkTls` answers on TLS but is still the direct side. The Settings → Network page renders
the same report next to the per-transport selects.

## Typical recovery when one address is blocked

1. Keep the HTTPS name reachable (that is what the panel URL and subscription use).
2. Settings → Network → Address per transport: `ws`, `httpupgrade`, `xhttp` → **HTTPS name only**.
3. `raw`, `grpc` → **direct IP only**; add `DIRECT_DOMAIN` or a custom server if the panel port is blocked
   and another port works.
4. Press Check on each server (real `/healthz` request through that address) and confirm the report shows
   non-zero configs for both sides.
5. Users refresh their subscription; old links keep working as long as the old address still answers.
