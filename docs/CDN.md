# CDN management

The panel can manage domains that sit behind a CDN provider. It does this through the provider's own
API — every record, proxy flag and nameserver shown in the UI comes from a real call, never from a
local mirror.

## What it does

| Area | Backed by | Notes |
|---|---|---|
| Accounts | provider API | A token is verified before it is stored. Stored with AES-256-GCM (`SecretBox`), never returned by the API. |
| Zones / domains | `GET zones` | Imported into `cdn_domains` with their real nameservers and SSL mode. |
| DNS records | provider API, read live | The panel does not cache records: the provider is the single source of truth. |
| Proxy toggle | `PATCH …/records/:id` | Only for A / AAAA / CNAME, and only when the provider supports it. |
| SSL status | zone setting | Cloudflare: `/settings/ssl`; ArvanCloud: the zone's `ssl` field. |
| Nameservers | provider + real DNS | Expected NS come from the provider; actual NS are resolved from the panel host and from 1.1.1.1 / 8.8.8.8. |

## Architecture

```
src/modules/cdn/
  providers/types.ts      CdnProvider contract + ProviderError + capabilities
  providers/http.ts       JSON call with hard timeout, normalised errors
  providers/cloudflare.ts Cloudflare API v4
  providers/arvancloud.ts ArvanCloud API (napi.arvancloud.ir/cdn/4.0)
  providers/index.ts      registry + public catalog for the UI
  ns.ts                   nameserver resolution and propagation verdict
  routes.ts               /api/admin/cdn/* (perm: servers.manage)
src/services/cdn.ts       accounts, domains, origins, summary; token decryption
frontend/src/pages/Cdn.tsx  the page
```

Adding a provider is one file implementing `CdnProvider` plus one line in `providers/index.ts`.
Nothing else knows the provider's URL, auth header or payload shape.

### Capability, not assumption

`CdnProvider.capabilities` declares what the provider's API can actually do (`proxyToggle`,
`sslStatus`, `nameservers`, `priority`, `recordTypes`). The UI reads it: a proxy switch is only
rendered for a record type the provider can proxy, and the supported record types come from the
adapter rather than a hardcoded list.

## Nameservers

A CDN panel **cannot** change a domain's nameservers — that happens at the registrar (or the parent
DNS provider). The panel therefore does the part it can do honestly:

1. shows the nameservers the provider requires (with copy buttons),
2. resolves the domain's current nameservers from three viewpoints,
3. compares them set-wise (case and trailing dot normalised) and reports
   `match` / `partial` / `mismatch` / `unknown`,
4. shows the per-resolver view so a half-propagated change is visible,
5. prints the registrar steps.

`partial` means some resolvers already see the new NS and others still see the old ones — the normal
state during propagation.

## Security

- Tokens are encrypted at rest (`v1:<iv>:<tag>:<data>`, AES-256-GCM) using the panel master key.
- No API response contains the token, not even a suffix; the UI only ever sees `tokenSet: true`.
- Provider errors are surfaced with the provider's own message and status, and never include the
  request headers, so a failed call cannot leak the token into a log or a response.
- Every state-changing route requires a session **and** `servers.manage`; operators are refused (403).
- Every provider call has a hard timeout (`AbortSignal.timeout`) and is mapped to
  `auth` / `rate_limit` / `not_found` / `timeout` / `network` / `provider`.
- Input is validated with zod: hostnames, IPv4/IPv6, ports, TTL, record types, enum provider ids.

## What this does **not** do

A CDN proxies HTTP/HTTPS for a domain. It is not a reverse proxy or a general TCP/UDP tunnel.
Enabling a CDN for the panel domain does **not** route VLESS / VMess / Trojan / Shadowsocks /
WireGuard / OpenVPN traffic through the CDN: that depends on the provider, the transport and the
ports it allows, and the panel makes no claim about it. Existing configs, subscriptions and server
connections are untouched.

## Testing

The suite is hermetic: the provider HTTP API is faked, so no token and no network are needed.

```bash
npx vitest run tests/unit/cdn-providers.test.ts tests/unit/cdn-ns.test.ts tests/integration/cdn.test.ts
```

A separate, opt-in file talks to the real APIs:

```bash
# reachability only — proves the endpoint and auth header are right (no token needed)
CDN_LIVE=1 npx vitest run tests/integration/cdn-live.test.ts

# full authenticated check
CLOUDFLARE_API_TOKEN=… ARVAN_API_KEY=… CDN_LIVE=1 npx vitest run tests/integration/cdn-live.test.ts
```

Without `CDN_LIVE=1` that file is skipped, so `npx vitest run` never touches the network.
