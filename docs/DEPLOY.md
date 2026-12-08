# Deploy (Altare / any Pterodactyl-style Node.js host)

1. Download `Arshia-Panel-vX.Y.Z.zip` from https://github.com/arshia8058/Arshia-Panel/releases **to your own computer**. (Altare's File Manager
   "Download from URL" silently fails on GitHub release assets because they redirect — use Upload instead.)
2. In the host's File Manager **Upload** it to the server root and **Decompress** (extract) it. `index.js`, `package.json`, `public/` and `sql-wasm.wasm`
   must be in the root folder (move them up if the archive created a sub-folder).
3. Startup: main file `index.js` (startup command `node index.js`). No `npm install` is needed. Node 20 or newer.
4. Start the server. The first start downloads Xray-core (~15 MB, checksum-verified) into `data/bin`. The console prints:
   ```
   ✅ Arshia-Panel آماده است / READY
   Panel URL: http://<public-ip>:<port>/
   Setup token: …
   ```
5. Open the panel URL, paste the setup token, create the owner account (or set `ADMIN_USERNAME` + `ADMIN_PASSWORD` variables beforehand).
6. Protocols page → **Test all**. Labels turn "Fully Operational" only when a real client passes traffic.
7. Users → New user → open the user → copy the subscription link into the client app (v2rayNG, Hiddify, FlClash, sing-box, …).

### Direct public IP:port (no tunnel)
Everything — panel, subscription links, every Xray config (VLESS / VMess / Trojan / Shadowsocks) and the MTProto proxy — runs
directly on the server's public IP and the port the host allocated (`SERVER_PORT` / `PORT`), the same model as Amyrax Panel.
There is no Cloudflare tunnel. The address in links is chosen in this order:
`FORCE_HOST` → `PUBLIC_BASE_URL` → `DOMAIN` → platform domain → domain saved from an earlier admin visit → `SERVER_IP` / `P_SERVER_IP`
(when public) → IP saved from an earlier admin visit → auto-detected public IP (ipify / ifconfig.me / 1.1.1.1, raced).
`0.0.0.0`, `::`, loopback and private addresses are never put into links; if no public IP can be found the READY block shows a
warning and links stay disabled until you set `FORCE_HOST=<server public IP>`. `LINK_PORT` / `LINK_TLS` (or Settings → Network)
override the port / TLS in links, e.g. behind your own HTTPS reverse proxy.

### Optional: a domain (HTTPS name and/or direct name)
Not needed — without one everything works on `http://<public-ip>:<port>/` exactly as before. A domain is used *in addition*:
an HTTPS name gives the panel and subscription a `https://` address and adds WS / HTTPUpgrade configs and XHTTP (packet-up over HTTP/2) on port 443 (turn XHTTP there off with Settings → Network → "XHTTP on HTTPS domain")
(useful where plain-HTTP IP:port is filtered); gRPC, REALITY and MTProto always stay on the direct IP:port.

On Altare (other hosts with a managed HTTPS edge work the same way):
1. Server → **Network → Domains** → add a name of kind **HTTPS** (it gets the `<name>.go.altare.global` suffix) and point it at the app's allocated port.
2. Optional: add a name of kind **A** (it gets the `<name>.go.tryaltare.ai` suffix) — a stable name for the server IP, used for direct configs and the Telegram proxy.
3. Tell the panel in **Settings → Network**: "HTTPS name" = the HTTPS name, "Direct name" = the A name (applies immediately). Altare's
   Startup → Variables has no way to add custom variables, so use Settings rather than `PUBLIC_DOMAIN` / `DIRECT_DOMAIN` there (on hosts that
   allow env vars, those still work and win over Settings). Leave both empty to stay on IP:port only.
4. Users → open a user → the subscription list now starts with the `https://<name>/sub/…` link; existing client apps just refresh.

Updating from v1.0.1 to v1.1.0 with Settings → Update: the old version's supervisor sometimes stops instead of restarting the new
one. If the console shows the server stopped (about 16 s after pressing Update), press **Start** once; v1.1.0 then comes up with all data.

### Environment variables
See `.env.example`. Most used: `FORCE_HOST` (public IP/host in links), `PUBLIC_DOMAIN` / `DIRECT_DOMAIN` (optional, see above), `LINK_PORT` / `LINK_TLS`, `BASE_PATH`, `DATA_DIR`, `ADMIN_USERNAME`/`ADMIN_PASSWORD`,
`XRAY_BIN`/`XRAY_VERSION`, `ARSHIA_SECRET_KEY`, `ARSHIA_NO_GEOIP=1` (never look up the server's country; no flags).

### Server flags
Servers, Dashboard and the subscription page show each server's country flag, looked up from its public IP (cached; ipwho.is, then
api.country.is, then ipapi.co) and drawn from bundled SVGs. Config names start with the emoji flag unless Settings → Network → "Server country flag at the start of config names" is off.
Set `ARSHIA_NO_GEOIP=1` to never send the server address to a GeoIP service.

### Logs
System events are stored in the database and pruned automatically (older than Settings → event retention days, at most 50 000 rows);
repeated identical events are folded into one "repeated N times" row. A closed console / log pipe no longer affects the server.

### Update / backup
Settings → Update installs new GitHub releases in place (automatic rollback if the new version does not start). Keep `data/` (database,
`secret.key`, `bin/`) when replacing files manually. Settings → Backup: users JSON export/import with merge preview, full DB snapshots.

### Troubleshooting
| Symptom | Fix |
|---|---|
| `Cannot find module /home/container/index.js` | Files are in a sub-folder — move them to the root |
| Panel opens but configs do not connect | Protocols → Test all; Servers → Public connectivity check (DNS / reaches panel / WebSocket). Check `FORCE_HOST` / Settings → Network if the detected public address is wrong |
| Xray "service offline" | System Health → "Exec binaries in data dir" must be yes; see Protocols → Xray output; set `XRAY_BIN` to a binary you uploaded |
| MTProto link does not connect | It needs the direct public IP:port (not an HTTP-only reverse proxy). Check "Telegram DC reachable" |
| Forgot the password | Stop the app and run `node index.js --reset-password <username> <new password>` (also disables 2FA), then start again |
