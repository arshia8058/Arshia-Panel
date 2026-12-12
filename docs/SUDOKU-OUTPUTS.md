# Sudoku outputs

Arshia-Panel gives a user exactly two official Sudoku outputs. The panel never converts Sudoku into VLESS, VMess, Trojan or Shadowsocks.

## 1. Native link (`sudoku://`)

- Built by the real Sudoku core for that one user: `SudokuService.exportUserLink` writes a temporary client config with the user's own split private key and runs `sudoku -export-link`.
- The short link is `sudoku://` + base64 JSON with the real host, port and key (`h`, `p`, `k`).
- Blocked, expired or deleted users get no entry: the link is added in `CoreService.configsFor` only when the user can connect and the Sudoku user is not blocked or expired.
- The link is the per-user value; two users never share a key.
- Consumers: the subscription link formats (`plain`, `base64`, the web page and the admin config list), and the official Sudoku clients (Sudoku Desktop, Sudodroid) and other clients that accept raw links.

## 2. YAML (`?format=yaml`, mihomo / Clash Meta)

- The only mainstream core that speaks this protocol is mihomo (Clash Meta, CMFA). Its outbound is `type: sudoku`.
- Field reference: <https://wiki.metacubex.one/en/config/proxies/sudoku>
- The writer is `src/adapters/sudoku/yaml.ts`. It emits `name`, `type: sudoku`, `server`, `port`, `key`, `aead-method`, `padding-min`, `padding-max`, `table-type`, `multiplex`, `httpmask` (`disable`, `mode`, `tls`, `host`, `path-root`) and `enable-pure-downlink`.
- Every value comes from the config the core really runs with (`SudokuService.clientProfile` reads the written `config.json`) and from that user's stored key. Nothing is guessed.
- The output is a normal mihomo profile: `mixed-port`, `proxies`, a `Proxy` selector, a `Fastest` url-test group and rules.
- Endpoints:
  - `GET /sub/:token?format=yaml` (also accepted: `?format=sudoku-yaml`, `?format=mihomo`).
  - `GET /api/admin/users/:id/sudoku-yaml` (download, `text/yaml`).
  - `POST /api/admin/sudoku/users/:id/export-yaml` (JSON `{ yaml }`, used by the Sudoku page).
- A Clash client (User-Agent) with a Sudoku-only account is served this YAML automatically. An explicit `?format=clash` never returns Sudoku.

## Account identity

- The link between a panel user and a Sudoku account is `panelUserId` = the panel `users.id`. The alias is only a display name and can change with the panel username.
- A standalone account (created on the Sudoku page) has `origin: standalone` and is never linked by routine sync. A panel account whose username collides with a standalone alias is created as `name-u<id>`, so the two never share an account or a key.
- The one-time migration `CoreService.migrateSudokuIdentity` links a legacy alias-based account only on a unique match with a panel user that has the Sudoku protocol and the same expiry. Everything else stays standalone; ambiguous, duplicate-owner, orphan and non-Sudoku collisions are counted in the report and logged once.
- Deleting a panel user removes only its linked account. Renaming keeps the account and key.

## Formats that drop Sudoku

| Format | Sudoku | Reason |
|---|---|---|
| `clash` (mixed Clash profile) | removed | The panel's Clash profile is a mixed proxy list; Sudoku is provided only by the dedicated `yaml` profile. |
| `singbox` | removed | The stable sing-box schema has no Sudoku outbound. |
| `xray`, `fragment` | removed | Xray JSON has no Sudoku outbound; converting it would produce a fake Trojan config. |
| `base64`, `plain`, `html`, `json`, `yaml` | kept | These carry the native link or the real Sudoku YAML. |

If the chosen format cannot carry the account's only configs, the subscription answers `409` with a clear message that points to `?format=yaml` or the native link. It never answers `200` with an empty or broken body.

## Limitations (not fixed here)

- Native links cannot be imported by Xray-core or sing-box apps. Those apps get a clear `409` instead of a broken list.
- A panel-linked account cannot be renamed on the Sudoku page; the panel username is the owner of that alias.
- Sudoku is still attached to a panel user by alias (`username`), not by a foreign key.

## Tests

- `tests/unit/sudoku-output.test.ts` — YAML structure and syntax (parsed with the `yaml` package), per-user values, format filtering, client tailoring.
- `tests/integration/sudoku-output.test.ts` — real core in a temporary data directory: native link, YAML, `409` for Clash/sing-box/Xray, blocked/expired users, admin list and downloads.
- Existing: `tests/integration/sudoku-subscription.test.ts`, `tests/integration/sudoku-expired-access.test.ts`, `tests/services/sudoku.test.ts`, backup/restore and concurrency suites.
