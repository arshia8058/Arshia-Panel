# Sponsored channel (Telegram ad tag) — setup and troubleshooting

A sponsored channel makes Telegram show a promo row ("sponsored") for your channel to every user who
connects **through this MTProto proxy** and is not already a member. It is a Telegram feature of the
MTProto proxy protocol, not something the panel invents: the proxy stops talking to the DC directly and
asks a Telegram **middle proxy (ME)** to relay the connection, carrying a 16-byte tag in the request.

## What you need

| item | where it comes from | what it is |
|---|---|---|
| proxy secret + port | `@MTProxybot` → `/newproxy` | the `dd…` secret your users already have in their `tg://proxy` link. **Never paste it into the ad-tag field.** |
| ad tag | `@MTProxybot` → the channel/promotion step for **that** proxy | 32 hex characters = 16 bytes. It is bound to the proxy secret and changes when you change the promoted channel |
| matching egress IP | your server | the IP the bot registered must be the IP your server really uses to reach Telegram (see NAT below) |
| outbound access | your server | `core.telegram.org` (secret + `proxy-multi.conf`) and the ME addresses in `proxy-multi.conf` |

## Steps

1. **Register the proxy.** In `@MTProxybot`: `/newproxy` → send the server IP, a port (the panel's port) and
   a random secret. Keep the secret for the users' links.
2. **Promote the channel.** In the bot, choose the proxy → the promotion/channel option → send the channel
   (`@name` or `https://t.me/…`). The bot answers with a **tag** (32 hex). This is the only value the panel needs.
3. **Save it in the panel.** MTProto page → *Telegram Sponsored Channel* → **Add tag** → paste the tag (and the
   channel name, which is only a label in the panel) → **Save**.
4. **Verify for real.** Press **Check sponsored channel**. The panel runs the whole path and prints each stage:
   - `tag` — the stored value is 16 bytes;
   - `cache` / `fetch` — the proxy secret and `proxy-multi.conf` were read/fetched;
   - `pick` — the middle proxy chosen for DC 2;
   - `handshake` — a real nonce + handshake with that middle proxy.
   `ok: true` with a green `handshake` means the middle proxy accepted this server. The panel does **not**
   report "working" from the stored setting alone.
5. **Test with a fresh account.** Open Telegram on an account that is **not** a member of the channel, connect
   through the proxy only (disable other proxies/VPNs), open any chat. The promo row appears above the chat
   list. Membership, a previously cached promo state, or another active proxy can hide it for a few hours.

Users do **not** need new links: the tag is server-side. Changing the tag does not invalidate the secret.

## Reading the panel state (`middleProxy.state`)

| state | meaning | what to do |
|---|---|---|
| `off` | no valid 32-hex tag stored | save the tag |
| `no_config` | the proxy secret / `proxy-multi.conf` could not be fetched or read | allow the server to reach `core.telegram.org` (DNS + 443); check the `fetch` stage |
| `fallback_direct` | a middle proxy was reached but the handshake failed; traffic goes direct to the DC (works, no promo) | compare the egress IP with the one registered in the bot; re-register the proxy if the server's IP changed |
| `connected` | at least one session was accepted by a middle proxy | nothing — the promo path is live |
| `idle` | tag is stored and the config is ready, but no connection has used the ME yet | connect a client |

Counters on the same card: `active` middle-proxy sessions, `total` sessions that used the ME, `fallbacks`
connections that had to go direct, `proxies` middle proxies known from `proxy-multi.conf`.

## Troubleshooting

- **`fetch` fails.** The server cannot reach `core.telegram.org` (blocked, no DNS, or a firewall). The panel
  keeps using a cached copy if one exists; a first run without cache cannot work.
- **`handshake` fails with "key selector mismatch".** The cached proxy secret is stale: the panel refreshes it
  daily and on the check; if it persists, the server's clock is off by more than the nonce window (30 s).
- **`handshake` fails with "rejected handshake".** Telegram computes the keys from the address it sees. If the
  server is behind NAT / a container bridge / another MASQ, that is not the IP registered in the bot. Either
  register the real egress IP or fix the NAT so the registered IP is the one used.
- **Handshake is green but no channel appears.** The account is already a member, another proxy/VPN is active,
  or Telegram cached the promo state — try a fresh account and wait a few hours. Also confirm the bot still
  lists this channel for this proxy (a channel change issues a new tag).
- **Traffic stops when the tag is enabled.** The ME is unreachable and the panel falls back to the direct DC
  after `connectTimeoutMs`; sessions that were mid-handshake are the ones that notice. The `fallback_direct`
  state and the log line `[mtproto] middle proxy unavailable, falling back to direct DC: …` show the reason.

## What the panel does on the wire

- Fetches `https://core.telegram.org/getProxySecret` and `…/getProxyConfig`, caches both in
  `<data>/mtproto/`, refreshes daily and on failure keeps the last good copy.
- Picks a middle proxy for the client's DC from `proxy-multi.conf`, then performs the nonce exchange and
  AES-256-CBC handshake (keys derived from both nonces, both addresses, the timestamp and the proxy secret).
- Wraps every client message in `RPC_PROXY_REQ` with `FLAG_HAS_AD_TAG` and the TL `proxy_tag` block, and unwraps
  `RPC_PROXY_ANS` / `RPC_SIMPLE_ACK` / `RPC_CLOSE_EXT` back to the client. Quick-ack and padding follow the
  client's transport (abridged / intermediate / padded).
- Falls back to a direct DC connection when no middle proxy is reachable, so a Telegram outage of the ME never
  takes the proxy down; the panel reports that fallback instead of hiding it.

---

## فارسی — خلاصهٔ راه‌اندازی

۱. در `@MTProxybot` دستور `/newproxy` را بزنید و **IP و پورت همین سرور** را ثبت کنید؛ ربات یک secret می‌دهد.
آن secret برای لینک کاربران است و **نباید** در قسمت «تگ تبلیغاتی» وارد شود.

۲. همان پروکسی را در ربات برای کانال تبلیغاتی ثبت کنید. ربات یک **تگ ۳۲ کاراکتری هگز** می‌دهد؛ با هر بار
تغییر کانال، تگ عوض می‌شود.

۳. در پنل → صفحهٔ MTProto → کارت «کانال اسپانسر تلگرام» → **افزودن تگ** → تگ را بچسبانید و ذخیره کنید.

۴. دکمهٔ **«بررسی کانال اسپانسری»** را بزنید. پنل کل مسیر را واقعاً اجرا می‌کند: تگ → دریافت پیکربندی
میدل‌پروکسی → انتخاب سرور → دست‌دادن (handshake) با میدل‌پروکسی تلگرام. اگر همهٔ مراحل سبز شد، مسیر سالم است.

۵. با یک اکانت تلگرام که **عضو کانال نیست** و فقط از همین پروکسی وصل می‌شود تست کنید. کانال فقط به
غیرعضوها نشان داده می‌شود و ممکن است چند ساعت کش شود.

نکته‌ها: لینک کاربران تغییر نمی‌کند (تگ سمت سرور است). اگر مرحلهٔ `fetch` شکست خورد یعنی سرور به
`core.telegram.org` دسترسی ندارد؛ اگر `handshake` شکست خورد یعنی IP خروجی با IP ثبت‌شده در ربات یکی نیست
( NAT/کانتینر) یا secret کهنه است. در این حالت ترافیک به‌صورت خودکار مستقیم به دیتاسنتر تلگرام می‌رود و
فقط تبلیغ نمایش داده نمی‌شود؛ وضعیت `fallback_direct` همین را نشان می‌دهد.