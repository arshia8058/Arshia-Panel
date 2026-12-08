<div align="center">

<img src="frontend/public/favicon.svg" width="72" alt="Arshia-Panel" />

# Arshia-Panel

**One Panel. Multiple Protocols. Real Connectivity.**

پنل مدیریت چندپروتکلی (Xray و پروکسی تلگرام) با رابط فارسی و انگلیسی — یک فایل، یک پورت، بدون root

</div>

## What it is
A self-hosted management panel that runs on a plain Node.js host (Altare, Pterodactyl, Bot-Hosting, a VPS) from a single ZIP with
`node index.js` — no Docker, no root, no `npm install`. Everything (panel, API, subscriptions, Xray transports and the Telegram
proxy) shares the one TCP port the host gives you.

| Protocol | Transport on the panel port | Status label source |
|---|---|---|
| VLESS | WebSocket, HTTPUpgrade (+ TLS via your own domain / CDN) | real client test |
| VMess | WebSocket, HTTPUpgrade | real client test |
| Trojan | WebSocket, HTTPUpgrade | real client test |
| Shadowsocks | WebSocket (v2ray-plugin framing) | real client test (Xray client) |
| Telegram MTProto | raw TCP, `dd` secrets | real Telegram resPQ test |

WireGuard and OpenVPN are intentionally not included — see [docs/AMYRAX-PARITY.md](docs/AMYRAX-PARITY.md#wireguard-and-openvpn--removed-by-decision-2026-12-08).

## Features
Users with quota / expiry / start-on-first-use / periodic reset / protocol permissions / device limit · bulk actions with confirmation ·
smart subscription (Base64, Clash Meta, sing-box, Xray JSON, TLS Fragment, HTML user page with QR and usage chart) · custom configs with
CDN/SNI/Host overrides and Xray/sing-box outbound export · multiple servers (direct public IP:port, custom CDN/domain addresses) with real health checks ·
traffic analytics from real counters · live speed · multiple admins with roles, 2FA, sessions, login history, audit log · Telegram admin bot ·
backups (users JSON with merge preview, full DB snapshots) · in-panel update with rollback · Persian RTL + English LTR, dark neon UI, mobile-first.

## Install (Altare / Pterodactyl)
1. Download `Arshia-Panel-vX.Y.Z.zip` from [Releases](https://github.com/arshia8058/Arshia-Panel/releases) to your computer, then Upload it to the server root and extract (Altare's "Download from URL" fails on GitHub release assets).
2. Startup file: `index.js` (command `node index.js`), Node ≥ 20.
3. Start → open the **Panel URL** from the READY block → paste the setup token → create the owner account.
4. Protocols → **Test all**, then create users and share their subscription links.

Full guide and troubleshooting: [docs/DEPLOY.md](docs/DEPLOY.md). Environment variables: [.env.example](.env.example).

## نصب سریع (فارسی)
۱) فایل ZIP را از بخش Releases بگیرید، در File Manager هاست آپلود و Extract کنید (فایل `index.js` باید در پوشهٔ اصلی باشد).
۲) فایل اجرا را `index.js` بگذارید (Node نسخهٔ ۲۰ به بالا). نیازی به `npm install` نیست.
۳) سرور را روشن کنید؛ آدرس پنل و توکن راه‌اندازی در کنسول چاپ می‌شود. حساب مالک را بسازید.
۴) در صفحهٔ «پروتکل‌ها» دکمهٔ «آزمون همه» را بزنید؛ وضعیت فقط بعد از عبور ترافیک واقعی «کاملاً عملیاتی» می‌شود.

## Development
```bash
npm ci
npm run build          # server (tsc → dist/server) + panel (vite → dist/web)
npm start              # node dist/server/index.js
npm test               # unit + integration (vitest); DB_DRIVER=sqljs npm test for the WASM driver
npx tsc -p tsconfig.json && node scripts/real-connectivity.mjs --entry dist/server/index.js   # REAL traffic tests
npm run package        # release/Arshia-Panel-v<version>.zip
```

Docs: [Architecture](docs/ARCHITECTURE.md) · [Altare capabilities](docs/CAPABILITIES.md) · [Amyrax parity](docs/AMYRAX-PARITY.md) · [Checklist](docs/CHECKLIST.md) · [Verification](docs/VERIFICATION.md)

License: MIT. Xray-core (MPL-2.0) is downloaded from their official releases at runtime — see [NOTICE.md](NOTICE.md).
