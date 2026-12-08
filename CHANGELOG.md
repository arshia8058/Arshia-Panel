# Changelog

## [1.0.0] - 2026-12-08
First release (pre-release).
- Single-port Node panel (Fastify + React): users, quotas, expiry (incl. start-on-first-use), periodic resets, bulk ops, RBAC admins, 2FA, audit log.
- Xray-core adapter: VLESS / VMess / Trojan over WebSocket and HTTPUpgrade, Shadowsocks over WebSocket — all on the panel port; live user sync via the Xray API; real per-user traffic and online status.
- Telegram MTProto proxy (Node, `dd` secrets) on the same port, per-user secrets, tg:// and t.me links.
- Smart subscriptions (Base64, Clash Meta, sing-box, Xray JSON, TLS Fragment, HTML page) with subscription-userinfo.
- Real connection tests per inbound driving the status labels; CI runs real clients against the release in an Altare-like container.
- Servers (direct / Cloudflare quick tunnel / custom CDN addresses) with real health checks; Telegram admin bot; backups; in-panel update.
