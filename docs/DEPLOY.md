# Deploy (Altare / any Pterodactyl-style Node.js host)

1. Download `Arshia-Panel-vX.Y.Z.zip` from https://github.com/arshia8058/Arshia-Panel/releases
2. In the host's File Manager upload it to the server root and **extract** it. `index.js`, `package.json`, `public/` and `sql-wasm.wasm`
   must be in the root folder (move them up if the archive created a sub-folder).
3. Startup: main file `index.js` (startup command `node index.js`). No `npm install` is needed. Node 20 or newer.
4. Start the server. The first start downloads Xray-core (~15 MB, checksum-verified) into `data/bin`. The console prints:
   ```
   ✅ Arshia-Panel آماده است / READY
   Panel URL: http://<ip>:<port>/
   Setup token: …
   ```
5. Open the panel URL, paste the setup token, create the owner account (or set `ADMIN_USERNAME` + `ADMIN_PASSWORD` variables beforehand).
6. Protocols page → **Test all**. Labels turn "Fully Operational" only when a real client passes traffic.
7. Users → New user → open the user → copy the subscription link into the client app (v2rayNG, Hiddify, FlClash, sing-box, …).

### HTTPS without a domain
Servers → Cloudflare quick tunnel → enable. cloudflared is downloaded (checksum-verified) and connects with `--protocol http2`.
Configs on the tunnel use TLS on port 443. The hostname changes on each restart — clients just refresh their subscription.
MTProto cannot use the tunnel (it needs raw TCP on the panel port).

### Environment variables
See `.env.example`. Most used: `FORCE_HOST` (public address in links), `BASE_PATH`, `DATA_DIR`, `ADMIN_USERNAME`/`ADMIN_PASSWORD`,
`XRAY_BIN`/`XRAY_VERSION`, `ARSHIA_SECRET_KEY`.

### Update / backup
Settings → Update installs new GitHub releases in place (automatic rollback if the new version does not start). Keep `data/` (database,
`secret.key`, `bin/`) when replacing files manually. Settings → Backup: users JSON export/import with merge preview, full DB snapshots.

### Troubleshooting
| Symptom | Fix |
|---|---|
| `Cannot find module /home/container/index.js` | Files are in a sub-folder — move them to the root |
| Panel opens but configs do not connect | Protocols → Test all; Servers → Public connectivity check (DNS / reaches panel / WebSocket). Check `FORCE_HOST` / Settings → Network if the detected public address is wrong |
| Xray "service offline" | System Health → "Exec binaries in data dir" must be yes; see Protocols → Xray output; set `XRAY_BIN` to a binary you uploaded |
| MTProto link does not connect | It needs the direct IP:port (not the tunnel, not an HTTP-only reverse proxy). Check "Telegram DC reachable" |
| Forgot the password | Stop the app and run `node index.js --reset-password <username> <new password>` (also disables 2FA), then start again |
