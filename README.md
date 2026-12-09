<div align="center">

<img src="frontend/public/favicon.svg" width="72" alt="Arshia-Panel" />

# Arshia-Panel

**One Panel. Multiple Protocols. Real Connectivity.**

پنل مدیریت خودمیزبان (self-hosted) برای Xray-core و پروکسی MTProto تلگرام — یک فایل، یک پورت TCP، بدون نیاز به root

[![CI](https://github.com/arshia8058/Arshia-Panel/actions/workflows/ci.yml/badge.svg)](https://github.com/arshia8058/Arshia-Panel/actions/workflows/ci.yml)
![version](https://img.shields.io/badge/version-1.3.1-blue)
![node](https://img.shields.io/badge/node-%3E%3D20-green)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

</div>

> این سند برای نسخهٔ **v1.3.1** نوشته شده و همهٔ ادعاهای آن با کد مخزن تطبیق داده شده است. هر چیزی که پیاده‌سازی نشده، صریحاً با برچسب «پشتیبانی نمی‌شود» یا «جزئی» مشخص شده است.

## فهرست مطالب

- [معرفی](#معرفی)
- [امکانات](#امکانات)
- [پروتکل‌های پشتیبانی‌شده](#پروتکلهای-پشتیبانیشده)
- [پیش‌نیازها](#پیشنیازها)
- [نصب گام‌به‌گام روی Ubuntu](#نصب-گامبهگام-روی-ubuntu)
- [اجرای اول](#اجرای-اول)
- [راهنمای صفحات پنل](#راهنمای-صفحات-پنل)
- [مرجع کامل تنظیمات](#مرجع-کامل-تنظیمات)
- [امنیت](#امنیت)
- [پشتیبان‌گیری، بازیابی و به‌روزرسانی](#پشتیبانگیری-بازیابی-و-بهروزرسانی)
- [عیب‌یابی](#عیبیابی)
- [معماری](#معماری)
- [توسعه](#توسعه)
- [وابستگی‌ها و سرویس‌های خارجی](#وابستگیها-و-سرویسهای-خارجی)
- [پرسش‌های متداول](#پرسشهای-متداول)
- [مجوز و مشارکت](#مجوز-و-مشارکت)

---

## معرفی

**Arshia-Panel** یک پنل مدیریت کاربر و کانفیگ برای پروکسی است که روی یک میزبان معمولی Node.js اجرا می‌شود؛ از یک VPS تا هاست‌های بازی/بات به سبک **Pterodactyl** (مثل Altare یا Bot-Hosting) که فقط یک پورت TCP و یک کاربر غیر root در اختیار می‌گذارند.

**هدف پروژه:** اینکه روی محدودترین میزبان‌ها هم بشود با یک فایل ZIP و دستور `node index.js`، پنل، API، لینک اشتراک، همهٔ ترنسپورت‌های Xray و پروکسی تلگرام را **روی همان یک پورت** بالا آورد.

### ویژگی‌های اصلی

- 📦 **نسخهٔ انتشار تک‌فایلی:** فایل ZIP شامل `index.js` (باندل‌شده با esbuild)، پوشهٔ `public/` و `sql-wasm.wasm` است؛ **نیازی به `npm install`، Docker یا root نیست.**
- 🔌 **همه‌چیز روی یک پورت TCP:** یک Gateway در ابتدای اتصال تشخیص می‌دهد ترافیک HTTP است (پنل/API/اشتراک)، درخواست Upgrade یک inbound است (به Xray روی loopback پایپ می‌شود)، یا هدر obfuscated2 تلگرام (به آداپتور MTProto می‌رود).
- ✅ **برچسب وضعیت واقعی:** وضعیت هر پروتکل فقط وقتی «Fully Operational» می‌شود که یک کلاینت واقعی از طریق لینک تولیدشده ترافیک واقعی عبور دهد (هنگام شروع، هر ۶ ساعت و به‌صورت دستی).
- 👥 **مدیریت کامل کاربر:** حجم، تاریخ انقضا، شروع از اولین اتصال، ریست دوره‌ای، مجوز پروتکل، محدودیت دستگاه، عملیات گروهی.
- 🔗 **اشتراک هوشمند:** تشخیص اپ از روی User-Agent و خروجی Base64، Clash Meta، sing-box، Xray JSON، TLS Fragment و صفحهٔ HTML کاربر با QR و نمودار مصرف.
- 🌐 **رابط دوزبانه:** فارسی (RTL) و انگلیسی (LTR)، واکنش‌گرا و مناسب موبایل.

### تفاوت با رویکردهای مشابه (فقط موارد قابل‌اثبات در کد)

| موضوع | Arshia-Panel |
|---|---|
| نصب روی هاست بدون root و بدون ابزار build | بله؛ هیچ ماژول native ندارد (SQLite با `node:sqlite` یا sql.js WASM، Argon2id با hash-wasm WASM) |
| تعداد پورت لازم | یک پورت TCP برای همه‌چیز |
| منبع برچسب وضعیت پروتکل | تست اتصال واقعی، نه اعلام دستی |
| پروکسی تلگرام داخلی | بله (MTProto با secret نوع `dd` برای هر کاربر) |
| کانال اسپانسر تلگرام (ad tag) | بله، اختیاری (v1.4.0) — راهنما: [`docs/MTPROTO-AD-TAG.md`](docs/MTPROTO-AD-TAG.md) |
| چند مدیر با نقش، 2FA، لاگ ممیزی | بله |
| به‌روزرسانی درون‌پنلی با rollback خودکار | بله (فقط در نسخهٔ انتشار/باندل) |

> این پروژه ادعای سرعت بیشتر نسبت به پنل‌های دیگر ندارد. اندازه‌گیری‌های داخلی ترنسپورت‌ها (روی loopback) در [docs/PERFORMANCE.md](docs/PERFORMANCE.md) آمده و فقط برای مقایسهٔ ترنسپورت‌ها با هم معتبر است.

---

## امکانات

### وضعیت سرور
- داشبورد با تعداد کاربران، ترافیک، سرعت لحظه‌ای، وضعیت سرویس‌ها و پرچم سرور.
- بلوک **READY** در کنسول هنگام شروع: آدرس پنل، منبع آدرس، پوشهٔ داده، درایور دیتابیس و (در اجرای اول) توکن راه‌اندازی.
- `GET /healthz` و `GET /health` بدون احراز هویت، مثلاً:
  ```json
  {"ok":true,"instance":"…","version":"1.3.1","xray":"running","uptimeSec":6}
  ```

### مدیریت پروتکل
- صفحهٔ **پروتکل‌ها**: فعال/غیرفعال کردن پروتکل‌ها و inboundها، اجرای تست واقعی برای هر inbound یا «آزمون همه»، مشاهدهٔ خروجی Xray.
- تغییرات کاربر با `xray api adu/rmu` به‌صورت زنده اعمال می‌شود (بدون ری‌استارت و قطع اتصال‌ها)؛ تغییرات ساختاری قبل از اعمال با `xray run -test` اعتبارسنجی می‌شوند.
- اگر پروسهٔ Xray از کار بیفتد، به‌طور خودکار دوباره اجرا می‌شود.

### کانفیگ‌ها
- کانفیگ سفارشی با override برای آدرس، پورت، Host، SNI و fingerprint (مسیر سفارشی پشتیبانی نمی‌شود؛ مسیرها همان inboundها هستند).
- خروجی گرفتن به‌صورت Xray outbound و sing-box outbound.
- **Egress:** خروج ترافیک پنل از طریق یک سرور دیگر (لینک یا JSON خروجی Xray)، با اعتبارسنجی توسط Xray و بدون بازگشت بی‌صدا به حالت direct.
- نام کانفیگ: `پیشوند · کاربر · PROTO-transport · سرور`، با پرچم کشور در ابتدا (قابل خاموش‌کردن).

### کاربران و اتصال‌ها
- حجم (۰ = نامحدود)، اعتبار زمانی، **شروع از اولین اتصال** (با اولین ترافیک واقعی اندازه‌گیری‌شده توسط Xray/MTProto؛ باز کردن صفحهٔ اشتراک حساب نمی‌شود).
- ریست دوره‌ای حجم: هیچ / روزانه / هفتگی (شنبه) / ماهانه، به وقت `TZ_OFFSET_MINUTES` (پیش‌فرض تهران).
- تعلیق/فعال‌سازی، تمدید، ریست مصرف، بازتولید اعتبارنامه، یادداشت، عملیات گروهی با تأیید.
- **محدودیت دستگاه:** برای MTProto اعمال می‌شود (IPهای متمایز)؛ برای Xray فقط **پایش** می‌شود (لیست IPهای آنلاین)، نه اعمال.
- کاربر معلق/منقضی: اتصال رد می‌شود، اشتراک خالی برمی‌گردد و secret تلگرام رد می‌شود.

> ℹ️ برچسب «GB» در فرم حجم کاربر در واقع **GiB** است (۱۰۲۴³ بایت).

### پایش منابع (آگاه از کانتینر)
- از v1.3.1 حافظه، CPU و دیسک از **cgroup** پروسه خوانده می‌شود (v2: `memory.max`، `memory.current` منهای `inactive_file`، `cpu.max`، `cpuset.cpus.effective`، `cpu.stat`، شامل محدودیت cgroup والد؛ v1: `memory.limit_in_bytes`، `usage_in_bytes`، `cpu.cfs_quota_us`، `cpuacct.usage`).
- مقدار کوچک‌تر بین cgroup و میزبان انتخاب می‌شود و هر مقدار با برچسب container یا host نمایش داده می‌شود.
- درصد CPU برای کل کانتینر (پنل + Xray) نسبت به سهمیهٔ آن است. دیسک، فایل‌سیستم پوشهٔ داده است.
- صفحهٔ **مانیتورینگ** (`GET /api/admin/monitor`، هر ۵ ثانیه): CPU، load، RSS، حافظه، پهنای باند لحظه‌ای Gateway، اتصال‌های فعال، ترافیک هر پروتکل، وضعیت Xray/MTProto/بات، خطاها و هشدارهای یک ساعت اخیر.

### موقعیت جغرافیایی و پرچم سرور
- کشور سرور از IP عمومی آن با پرسش هم‌زمان از `ipwho.is`، `api.country.is` و `ipapi.co` تعیین می‌شود و **رأی اکثریت** لازم است (اختلاف ۱:۱ = «نامشخص»؛ یک پاسخ وقتی بقیه خطا داده‌اند پذیرفته می‌شود).
- کش به ازای هر IP است (تغییر رکورد A حداکثر ظرف ۱۰ دقیقه دنبال می‌شود). نام HTTPS هرگز برای GeoIP استفاده نمی‌شود.
- پرچم‌ها SVGهای همراه پنل هستند (flag-icons). با `ARSHIA_NO_GEOIP=1` آدرس سرور هرگز به هیچ سرویس GeoIP ارسال نمی‌شود (و پرچمی نمایش داده نمی‌شود).

### وضعیت سرویس‌ها
- صفحهٔ **سلامت سیستم**: قابلیت‌های میزبان که هنگام شروع اندازه‌گیری می‌شوند (UID، نوع کانتینر، حافظه، دیسک، اجازهٔ اجرای باینری در پوشهٔ داده، وجود `/dev/net/tun`، `CAP_NET_ADMIN`، دسترسی HTTPS خروجی، دسترسی به دیتاسنترهای تلگرام) و نگهداری دیتابیس.
- صفحهٔ **سرورها**: بررسی اتصال عمومی هر سرور (DNS / رسیدن به پنل / WebSocket).

### بنچمارک و اتصال هوشمند (Smart Connection)
- اجرای بنچمارک از مسیر Loopback (فقط همین میزبان) یا از طریق endpoint یک سرور، با کلاینت واقعی Xray برای هر کانفیگ فعال.
- پیش‌فرض: ۳ پروب سرد + ۱۰ پروب گرم، ۱۰ MiB دانلود و ۵ MiB آپلود برای هر کانفیگ؛ یک اجرا در هر زمان و حداقل ۲۰ ثانیه فاصله؛ نتایج ۳۰ روز نگهداری می‌شوند.
- هدف پیش‌فرض: `https://speed.cloudflare.com` (قابل تغییر در Settings → Network یا `ARSHIA_BENCH_TARGET`).
- امتیاز ۰ تا ۱۰۰ = (۳۵٪ تأخیر + ۱۵٪ jitter + ۱۰٪ شروع سرد + ۲۵٪ دانلود + ۱۵٪ آپلود) × (۱ − loss)².
- گزینهٔ «Smart Connection: مرتب‌سازی کانفیگ‌های اشتراک بر اساس امتیاز» **به‌طور پیش‌فرض خاموش** است.
- ⚠️ این اندازه‌گیری‌ها سمت سرور هستند و عملکرد روی شبکهٔ کاربر را نشان نمی‌دهند.

### مدیریت و امنیت
- چند مدیر با نقش‌های `owner` / `admin` / `operator` / `viewer`، تأیید دومرحله‌ای TOTP، مدیریت نشست‌ها، تاریخچهٔ ورود و لاگ ممیزی همهٔ اقدامات مدیر و بات.
- بات تلگرام مدیریتی با دستورهای `/status`، `/users`، `/user <name>`، `/suspend <name>`، `/activate <name>`، `/renew <name> <days>`، `/resetusage <name>`، `/report` و لیست مجاز chat id.
- جزئیات در بخش [امنیت](#امنیت).

---

## پروتکل‌های پشتیبانی‌شده

راهنمای برچسب‌ها: ✅ **Fully Operational** (با ترافیک واقعی در CI تست شده) · 🟡 **Partially Supported** · ❌ **Unsupported** · ⛔ **Not included** (عمداً حذف شده)

| پروتکل | ترنسپورت روی پورت پنل | وضعیت | توضیح |
|---|---|---|---|
| VLESS | WS، WS-0RTT، HTTPUpgrade | ✅ Fully Operational | روی IP:پورت مستقیم و روی نام HTTPS (پورت 443) |
| VLESS | gRPC (gun و multi) | ✅ Fully Operational | فقط IP:پورت مستقیم؛ در RTT بالا کندتر (محدودیت flow control خود Xray) |
| VLESS | XHTTP (packet-up / stream-up) | ✅ Fully Operational | packet-up روی نام HTTPS هم ارائه می‌شود (قابل خاموش‌کردن) |
| VLESS | REALITY-Vision، REALITY-XHTTP | ✅ Fully Operational | فقط IP:پورت مستقیم |
| VMess | WS، WS-0RTT، HTTPUpgrade، gRPC | ✅ Fully Operational | |
| Trojan | WS، WS-0RTT، HTTPUpgrade، gRPC | ✅ Fully Operational | |
| Shadowsocks | WebSocket (قاب‌بندی v2ray-plugin) | 🟡 Partially Supported | با کلاینت Xray تست شده؛ کلاینت باید پلاگین SIP003 v2ray-plugin داشته باشد؛ از اشتراک اپ‌های مبتنی بر Xray-core حذف می‌شود |
| Telegram MTProto | TCP خام، secret نوع `dd` | 🟡 Partially Supported | خود پروکسی کار می‌کند (تست واقعی resPQ با تلگرام). از v1.4.0 **کانال اسپانسر (ad tag) از طریق میدل‌پروکسی تلگرام** پشتیبانی می‌شود (فقط با میدل‌پروکسی جعلی محلی تست شده). **Fake-TLS (`ee`) پیاده نشده** |
| HTTP/2 | به‌عنوان ترنسپورت (gRPC، XHTTP h2) | ✅ Fully Operational | پروتکل پروکسی مستقلی نیست |
| Shadowsocks خام (شامل SS-2022) | — | ❌ Unsupported | بایت‌های تصادفی اول اتصال روی یک پورت از MTProto قابل تفکیک نیستند |
| VLESS خام + TLS با گواهی خود | — | ❌ Unsupported | TLS روی این پورت در اختیار مسیریابی SNI برای REALITY است |
| SOCKS5 / HTTP CONNECT | — | ❌ Unsupported | عمداً اضافه نشده |
| Hysteria2 / TUIC / HTTP/3 (QUIC) | — | ❌ Unsupported | به UDP نیاز دارند؛ روی میزبان تک‌پورت TCP ممکن نیست و پیاده‌سازی هم نشده |
| WireGuard / OpenVPN | — | ⛔ Not included | به تصمیم مالک حذف شده‌اند (نیاز به UDP یا TUN) |

> برچسبی که **داخل پنل** می‌بینید از نتیجهٔ تست روی همان سرور می‌آید: قبل از اولین تست `Not Tested`، وقتی فقط بخشی از inboundها قبول شوند `Partially Supported`، وقتی سرویس خاموش باشد یا تست شکست بخورد `Service Offline` و وقتی هیچ inboundی فعال نباشد `Configuration Only`. جدول بالا سطح پشتیبانی پروژه را نشان می‌دهد.

### پروفایل‌های اتصال (از v1.5.0)
هر کانفیگ یک **پروفایل اتصال** است: ترکیبی معتبر از سه بُعد جدا — **پروتکل** (VLESS، VMess، Trojan، Shadowsocks)، **ترنسپورت** (TCP خام، WebSocket و WS-0RTT، HTTPUpgrade، gRPC، XHTTP با حالت‌های packet-up / stream-up / stream-one) و **امنیت** (بدون رمز روی IP:پورت، TLS روی نام HTTPS، REALITY). همهٔ پروفایل‌ها در یک رجیستری مرکزی (`src/profiles/registry.ts`) با شناسهٔ ثابت تعریف شده‌اند و قبل از ساخت هر کانفیگ اعتبارسنجی می‌شوند (همان قواعد در API و پنل). ترکیب‌های نامعتبر (مثلاً REALITY روی WebSocket) اصلاً نمایش داده نمی‌شوند؛ ترکیب‌هایی که روی این نوع میزبان ممکن نیستند (مثلاً gRPC پشت نام HTTPS یا TCP خام بدون REALITY) با دلیل «روی این میزبان پشتیبانی نمی‌شود» نشان داده می‌شوند. نسخهٔ Xray نصب‌شده هم بررسی می‌شود و پروفایلی که به نسخهٔ جدیدتر نیاز دارد با دلیل و راه ارتقا غیرفعال می‌ماند. در صفحهٔ «پروتکل‌ها» بخش «پروفایل‌های اتصال» فهرست کامل و کلید روشن/خاموش هر پروفایل را دارد. ارتقا از نسخه‌های قبلی لینک‌های اشتراک را تغییر نمی‌دهد.

### کانفیگ‌ها روی نام HTTPS
اگر نام HTTPS تنظیم شود، علاوه بر کانفیگ‌های مستقیم، کانفیگ‌های WS / WS-0RTT / HTTPUpgrade و XHTTP packet-up (با `alpn=h2`) روی `<name>:443` با TLS ارائه می‌شوند. gRPC، REALITY و MTProto همیشه روی IP:پورت مستقیم می‌مانند.

### اشتراک بر اساس اپ
| اپ (User-Agent) | خروجی |
|---|---|
| v2rayNG، v2rayN، Streisand، Happ | Base64؛ بدون Shadowsocks-plugin و `tg://` |
| Hiddify، NekoBox، Shadowrocket | Base64؛ بدون XHTTP و gRPC-multi |
| Clash Meta / FlClash / mihomo | YAML؛ بدون XHTTP و gRPC-multi |
| sing-box | JSON؛ بدون XHTTP و gRPC-multi |
| مرورگر | صفحهٔ HTML کاربر (وضعیت، مصرف، نمودار ۱۴ روزه، QR هر کانفیگ) |
| ناشناخته | لیست کامل |

پارامترهای آدرس اشتراک `/sub/<token>`: `?format=plain|base64|clash|singbox|xray|fragment|json`، `?proto=…`، `?limit=…`. هدرهای `subscription-userinfo`، `profile-update-interval` و `profile-title` هم ارسال می‌شوند.

---

## پیش‌نیازها

| مورد | مقدار | منبع |
|---|---|---|
| سیستم‌عامل | **Linux** روی x64 یا arm64 | دانلود خودکار Xray فقط برای `Xray-linux-64` و `Xray-linux-arm64-v8a` تعریف شده؛ روی سیستم‌عامل‌های دیگر باید `XRAY_BIN` بدهید (تست نشده) |
| Node.js | **۲۰ یا بالاتر** (`engines: >=20`) | CI روی Node 20 و 22 تست می‌کند |
| درایور دیتابیس | Node **22.13+** (یا 23.4+) → `node:sqlite` داخلی؛ Node 20 → `sql.js` (WASM) | `src/db/driver.ts` |
| حافظه و دیسک | حداقلی در کد اعمال نمی‌شود. ZIP نسخهٔ انتشار حدود ۲٫۴ MB و Xray حدود ۱۵ MB است؛ بقیه به حجم دیتابیس بستگی دارد | — |
| پورت | **یک پورت TCP ورودی** (`PORT` → `SERVER_PORT` → پیش‌فرض `3000`) | `src/config.ts` |
| اینترنت خروجی | HTTPS به GitHub (دانلود Xray و به‌روزرسانی)، سرویس‌های GeoIP، هدف بنچمارک؛ TCP 443 به دیتاسنترهای تلگرام برای MTProto | |
| مجوزها | **root لازم نیست.** پوشهٔ داده باید قابل نوشتن باشد و اجرای باینری در آن مجاز باشد | |
| UDP / TUN / CAP_NET_ADMIN | لازم نیست | |

> ساخت از سورس به `npm` و دسترسی به رجیستری npm نیاز دارد؛ اجرای نسخهٔ انتشار به هیچ‌کدام نیاز ندارد.

---

## نصب گام‌به‌گام روی Ubuntu

دو روش وجود دارد: **نسخهٔ انتشار (پیشنهادی)** یا **ساخت از سورس**.

### روش ۱: نسخهٔ انتشار (پیشنهادی)

**۱. نصب ابزارها و Node.js 22** (از مخزن NodeSource):

```bash
sudo apt-get update
sudo apt-get install -y curl unzip ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # باید v22.x یا حداقل v20 باشد
```

**۲. دانلود و استخراج نسخهٔ انتشار:**

```bash
mkdir -p ~/arshia-panel && cd ~/arshia-panel
VER=1.3.1
curl -fsSL -o panel.zip "https://github.com/arshia8058/Arshia-Panel/releases/download/v$VER/Arshia-Panel-v$VER.zip"
unzip -q panel.zip && rm panel.zip
ls   # index.js  package.json  public/  sql-wasm.wasm  LICENSE  NOTICE.md  README-INSTALL.md
```

**۳. باز کردن پورت در فایروال** (اگر `ufw` فعال است؛ پورت دلخواه):

```bash
sudo ufw allow 8080/tcp
```

**۴. اجرا:**

```bash
PORT=8080 node index.js
```

در اجرای اول Xray-core (حدود ۱۵ MB) از GitHub دانلود و با checksum بررسی می‌شود و در `data/bin` قرار می‌گیرد. سپس بلوک READY چاپ می‌شود (ادامه در [اجرای اول](#اجرای-اول)).

**۵. (اختیاری) اجرای دائمی با systemd** — نمونهٔ زیر را با مسیر و نام کاربری خودتان در `/etc/systemd/system/arshia-panel.service` بگذارید:

```ini
[Unit]
Description=Arshia-Panel
After=network-online.target
Wants=network-online.target

[Service]
User=<your-user>
WorkingDirectory=/home/<your-user>/arshia-panel
Environment=PORT=8080
ExecStart=/usr/bin/node index.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now arshia-panel
journalctl -u arshia-panel -f   # بلوک READY و توکن راه‌اندازی اینجا دیده می‌شود
```

> ⚠️ این فایل systemd یک نمونه است و در CI این مخزن آزمایش نشده است.

### روش ۲: ساخت از سورس

```bash
sudo apt-get install -y git
git clone https://github.com/arshia8058/Arshia-Panel.git
cd Arshia-Panel
npm ci
npm run build      # سرور (tsc → dist/server) + پنل (vite → dist/web)
PORT=8080 npm start   # node dist/server/index.js
```

تفاوت‌ها با نسخهٔ انتشار: در اجرای از سورس، supervisor فعال نیست و **به‌روزرسانی درون‌پنلی غیرفعال است** (مگر با `ARSHIA_SELF_UPDATE=1`). برای ساخت ZIP انتشار: `npm run package` (خروجی در `release/Arshia-Panel-v<version>.zip`).

### نصب روی هاست‌های به سبک Pterodactyl (مثل Altare)
1. فایل `Arshia-Panel-vX.Y.Z.zip` را از [Releases](https://github.com/arshia8058/Arshia-Panel/releases) **روی کامپیوتر خودتان** دانلود کنید (گزینهٔ «Download from URL» در File Manager برخی هاست‌ها روی فایل‌های انتشار GitHub به دلیل redirect کار نمی‌کند).
2. در File Manager آن را **Upload** و **Extract** کنید. `index.js`، `package.json`، `public/` و `sql-wasm.wasm` باید در پوشهٔ اصلی باشند.
3. فایل اجرا را `index.js` (دستور `node index.js`) و نسخهٔ Node را ۲۰ یا بالاتر بگذارید. پورت از `SERVER_PORT` خوانده می‌شود.
4. سرور را Start کنید و ادامهٔ مراحل [اجرای اول](#اجرای-اول) را انجام دهید.

---

## اجرای اول

### ساخت حساب مدیر اول
دو راه، دقیقاً مطابق کد (`src/services/auth.ts`):

1. **توکن راه‌اندازی (پیش‌فرض):** وقتی هیچ مدیری وجود ندارد، یک توکن یک‌بارمصرف ساخته می‌شود، در بلوک READY چاپ و در `data/setup-token.txt` (با مجوز 600) ذخیره می‌شود. آدرس پنل را باز کنید، توکن را وارد کنید و حساب **owner** را بسازید. پس از ساخته شدن اولین مدیر، توکن پاک می‌شود.
2. **متغیرهای محیطی:** اگر قبل از اولین اجرا `ADMIN_USERNAME` و `ADMIN_PASSWORD` تنظیم شوند، حساب owner مستقیماً ساخته می‌شود و توکنی تولید نمی‌شود. اگر رمز با سیاست رمز سازگار نباشد، برنامه با خطای `ADMIN_PASSWORD rejected` متوقف می‌شود.

سیاست رمز: حداقل ۱۰ و حداکثر ۲۵۶ نویسه، ترکیبی از حداقل دو نوع (حروف کوچک، بزرگ، رقم، نماد).

نمونهٔ بلوک READY:

```text
  ✅ Arshia-Panel آماده است / READY

  Panel URL:             http://<public-ip>:<port>/
  منبع آدرس / Source:    auto-detected public IP
  پوشهٔ داده / DATA:     /path/to/data
  دیتابیس / DB:          node:sqlite

  🔑 راه‌اندازی اولیه / First-run setup
     Setup token: <token>
```

### پس از ورود
1. صفحهٔ **پروتکل‌ها** → «آزمون همه». برچسب فقط پس از عبور ترافیک واقعی «Fully Operational» می‌شود.
2. **کاربران** → کاربر جدید → باز کردن کاربر → کپی لینک اشتراک در اپ کلاینت (v2rayNG، Hiddify، FlClash، sing-box و…).

### آدرس عمومی در لینک‌ها
همه‌چیز مستقیماً روی IP عمومی سرور و پورت اختصاص‌یافته سرو می‌شود (بدون تونل). ترتیب انتخاب آدرس در لینک‌ها:

`FORCE_HOST` → `PUBLIC_BASE_URL` → `DOMAIN` → دامنهٔ پلتفرم (Railway / Render / Replit) → دامنهٔ ذخیره‌شده از بازدید مستقیم مدیر → `SERVER_IP` / `P_SERVER_IP` (فقط اگر عمومی باشد) → IP ذخیره‌شده از بازدید مدیر → تشخیص خودکار IP عمومی (ipify / ifconfig.me / 1.1.1.1، هم‌زمان)

- `0.0.0.0`، `::`، loopback و آدرس‌های خصوصی هرگز در لینک قرار نمی‌گیرند (فقط `FORCE_HOST` صریح می‌تواند loopback/خصوصی باشد). اگر IP عمومی پیدا نشود، READY هشدار می‌دهد و لینک‌ها تا تنظیم `FORCE_HOST` غیرفعال می‌مانند.
- از v1.3.1 فقط **بازدید مستقیم** (بدون هدرهای پروکسی/CDN مثل `X-Forwarded-*`، `Forwarded`، `Via`، `X-Real-IP`، `CF-*` و روی پورتی که پنل واقعاً در دسترس است) می‌تواند آدرس مستقیم را «یاد بدهد». آدرس یادگرفته‌شده در `GET /api/admin/system` (`publicAddress.learned`) دیده می‌شود.
- `LINK_PORT` / `LINK_TLS` یا Settings → Network پورت و TLS لینک‌ها را override می‌کنند (مثلاً پشت reverse proxy خودتان).

### نام HTTPS و نام مستقیم (Settings → Network)
هر دو اختیاری و به‌طور پیش‌فرض خالی‌اند؛ بدون آن‌ها همه‌چیز روی `http://<public-ip>:<port>/` کار می‌کند.

| فیلد در Settings → Network | متغیر محیطی معادل | کاربرد |
|---|---|---|
| HTTPS name | `PUBLIC_DOMAIN` | نامی که لبهٔ HTTPS آن به پورت پنل فوروارد می‌کند؛ پنل و اولین لینک اشتراک `https://<name>/` می‌شوند و کانفیگ‌های WS/HU/XHTTP روی 443 اضافه می‌شوند |
| Direct name | `DIRECT_DOMAIN` | رکورد A که به IP سرور اشاره می‌کند؛ به جای IP خام در کانفیگ‌های مستقیم و لینک تلگرام |
| XHTTP on HTTPS domain | — | پیش‌فرض روشن |

متغیر محیطی (اگر میزبان اجازه دهد) بر تنظیمات پنل اولویت دارد.

**نکتهٔ هاست‌های دارای لبهٔ HTTPS مدیریت‌شده (مثل Altare):** در پنل میزبان یک دامنه از نوع **HTTPS** بسازید و به پورت اختصاص‌یافته وصل کنید؛ در صورت تمایل یک دامنه از نوع **A** هم برای IP سرور بسازید. سپس نام‌ها را در **Settings → Network** وارد کنید (روی Altare بخش Startup → Variables امکان افزودن متغیر سفارشی ندارد). کاربران فقط کافی است اشتراک را در اپ refresh کنند.

---

## راهنمای صفحات پنل

| صفحه (فارسی / English) | کاربرد | مجوز لازم |
|---|---|---|
| داشبورد / Dashboard | خلاصهٔ کاربران، ترافیک، سرعت لحظه‌ای، وضعیت سرویس‌ها، پرچم سرور | `dashboard.read` |
| کاربران / Users | ساخت، ویرایش، تعلیق، تمدید، ریست مصرف، حذف، عملیات گروهی، لینک اشتراک و QR | `users.read` / `users.write` / `users.bulk` |
| کانفیگ‌ها / Configurations | کانفیگ سفارشی با override آدرس/پورت/Host/SNI/fingerprint، خروجی Xray و sing-box | `configs.write` |
| اشتراک‌ها / Subscriptions | فهرست و مدیریت لینک‌های اشتراک | مشاهده `users.read`، تغییر `subscriptions.manage` |
| پروتکل‌ها / Protocols | فعال‌سازی پروتکل/inbound، تست واقعی، خروجی Xray | `protocols.manage` |
| پروکسی تلگرام / Telegram Proxy | وضعیت و تنظیمات MTProto، لینک‌های `tg://` و `t.me`، دیتاسنترها | مشاهده `dashboard.read`، تنظیمات `protocols.manage` |
| سرورها / Servers | سرورهای منطقی (Direct، HTTPS، Custom) و بررسی اتصال عمومی | `servers.manage` |
| بنچمارک و اتصال هوشمند / Benchmark & Smart | اجرای بنچمارک و مشاهدهٔ امتیازها | مشاهده `dashboard.read`، اجرا `servers.manage` |
| آمار ترافیک / Traffic Analytics | نمودارهای ترافیک از شمارنده‌های واقعی (بازه‌های ۳۰ دقیقه‌ای) | `analytics.read` |
| گزارش فعالیت / Activity Logs | لاگ ممیزی اقدامات مدیر/بات و رخدادهای سیستم | `logs.read` |
| ربات تلگرام / Telegram Bot | توکن بات، chat idهای مجاز، هشدارها | `bot.manage` |
| تنظیمات / Settings | عمومی، شبکه و لینک‌ها، امنیت حساب، مدیران، پشتیبان، نگهداری، به‌روزرسانی، سیستم | `settings.write` و… |
| مانیتورینگ / Monitoring | منابع و پهنای باند لحظه‌ای | `dashboard.read` |
| سلامت سیستم / System Health | قابلیت‌های میزبان، نگهداری دیتابیس | مشاهده `dashboard.read`، عملیات `system.manage` |

**بخش‌های Settings:**

| بخش | گزینه‌های مهم (پیش‌فرض) |
|---|---|
| عمومی / General | نام پنل (`Arshia-Panel`)، زبان پیش‌فرض (`fa`)، مدت نشست (۱۶۸ ساعت)، سقف درخواست API مدیر در دقیقه برای هر IP (۶۰۰)، نگهداری رخدادها (۳۰ روز)، نگهداری آمار ترافیک (۴۰۰ روز) |
| شبکه و لینک‌ها / Network & links | آدرس/پورت/TLS عمومی لینک‌ها، HTTPS name، Direct name، XHTTP روی دامنهٔ HTTPS (روشن)، پیشوند نام کانفیگ (`Arshia`)، پرچم کشور (روشن)، Smart Connection (خاموش)، هدف بنچمارک، بازهٔ به‌روزرسانی اشتراک در اپ (۱۲ ساعت)، Fragment (`tlshello` / `100-200` / `10-20`)، لینک پشتیبانی، Egress |
| امنیت حساب / Account security | تغییر رمز (بستن نشست‌های دیگر)، TOTP، نشست‌ها، تاریخچهٔ ورود |
| مدیران / Admins | ساخت و مدیریت مدیران (فقط owner) |
| پشتیبان / Backup | خروجی/ورودی JSON کاربران، اسنپ‌شات کامل دیتابیس |
| به‌روزرسانی / Update | بررسی و نصب نسخه از GitHub Releases یا آپلود ZIP، rollback |

---

## مرجع کامل تنظیمات

متغیرها را می‌توان در محیط میزبان یا در فایل `.env` کنار `index.js` گذاشت (نمونه: [.env.example](.env.example)). **مقداری که در محیط میزبان تنظیم شده بر `.env` اولویت دارد.**

### شبکه و پورت

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `PORT` | — | پورت گوش‌دادن؛ مقدار غیرعددی به‌عنوان مسیر unix socket / named pipe تفسیر می‌شود (Passenger / iisnode) |
| `SERVER_PORT` | — | پورت Pterodactyl/Altare؛ اگر `PORT` نباشد استفاده می‌شود. اگر هر دو باشند و متفاوت، `PORT` برنده است (مگر `PORT` فقط از `.env` آمده باشد) |
| (هیچ‌کدام) | `3000` | |
| `HOST` | `0.0.0.0` | آدرس bind |
| `BASE_PATH` | `` (ریشه) | سرو پنل زیر یک زیرمسیر، مثل `/panel` |
| `TRUST_PROXY` | `loopback` | فرستندگان مورد اعتماد `X-Forwarded-*`: `true`/`false`، `hops:N` یا لیست آدرس/CIDR |

### آدرس عمومی و لینک‌ها

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `FORCE_HOST` | — | آدرس عمومی اجباری در لینک‌ها (IP یا دامنه، با scheme/پورت اختیاری) |
| `PUBLIC_BASE_URL` | — | آدرس پایهٔ عمومی، مثل `https://panel.example.com` |
| `DOMAIN` | — | دامنهٔ عمومی |
| `SERVER_IP` / `P_SERVER_IP` | — | IP اختصاص‌یافتهٔ میزبان (فقط اگر عمومی باشد) |
| `PUBLIC_IP_DISCOVERY` | روشن | با `0`/`false`/`off`/`no`/`disable` تشخیص خودکار IP عمومی خاموش می‌شود |
| `LINK_PORT` | پورت اختصاصی | پورت نوشته‌شده در لینک‌ها |
| `LINK_TLS` | `false` | TLS در لینک‌ها (`1`/`true`/`yes`/`on`) |
| `PUBLIC_DOMAIN` | — | نام HTTPS (معادل Settings → Network → HTTPS name) |
| `DIRECT_DOMAIN` | — | نام مستقیم/رکورد A (معادل Direct name) |
| `ALTARE_URL` | — | جایگزین عمومی نام HTTPS وقتی `PUBLIC_DOMAIN` و تنظیمات خالی‌اند |

### داده، دیتابیس و رمزنگاری

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `DATA_DIR` | `./data` کنار `index.js` | دیتابیس، کلیدها، باینری Xray |
| `DB_DRIVER` | `auto` | `auto` (اگر `node:sqlite` باشد آن، وگرنه sql.js) / `node` / `sqljs` |
| `SQLJS_WASM` | — | مسیر جایگزین فایل `sql-wasm.wasm` |
| `ARSHIA_SECRET_KEY` | فایل `data/secret.key` | کلید اصلی رمزنگاری (حداقل ۳۲ نویسه)؛ اگر نباشد کلید تصادفی در `data/secret.key` ساخته می‌شود — **از آن پشتیبان بگیرید** |
| `WEB_DIR` | `public` (باندل) یا `dist/web` (سورس) | پوشهٔ فایل‌های پنل |

### حساب مدیر

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | — | ساخت owner در اولین اجرا بدون توکن راه‌اندازی (وقتی هنوز مدیری نیست) |

### Xray و تست اتصال

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `XRAY_BIN` | — | استفاده از باینری Xray موجود به جای دانلود |
| `XRAY_VERSION` | آخرین نسخهٔ رسمی (fallback پین‌شده `26.11.9`) | پین کردن نسخهٔ Xray-core |
| `CONNTEST_URL` | `http://www.gstatic.com/generate_204` | آدرسی که تست‌های اتصال واقعی از طریق هر کانفیگ می‌گیرند |
| `ARSHIA_EGRESS_ALLOW_PRIVATE` | خاموش | با `1` اتصال پروکسی‌شده به loopback/شبکهٔ خصوصی مجاز می‌شود — **فقط برای بنچمارک/تست؛ در تولید روشن نکنید** |
| `ARSHIA_TRAFFIC_INTERVAL_MS` | `30000` | بازهٔ جمع‌آوری آمار ترافیک |

### زمان، GeoIP، بنچمارک و بات

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `TZ_OFFSET_MINUTES` | `210` (تهران) | آفست زمانی ریست‌های روزانه/هفتگی/ماهانه و نمودارها |
| `ARSHIA_NO_GEOIP` | خاموش | با `1` هیچ پرس‌وجوی GeoIP انجام نمی‌شود |
| `ARSHIA_BENCH_TARGET` | `https://speed.cloudflare.com` | هدف بنچمارک (تنظیم پنل اولویت دارد) |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | آدرس Bot API |

### به‌روزرسانی و supervisor

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `ARSHIA_SELF_UPDATE` | فقط در باندل فعال | با `1` به‌روزرسانی درون‌پنلی در اجرای از سورس هم فعال می‌شود |
| `ARSHIA_SUPERVISOR` | خودکار | `0`/`false` supervisor را خاموش و `1`/`true` اجباری می‌کند (معادل فلگ `--no-supervisor` برای خاموش‌کردن) |
| `ARSHIA_UPDATE_TRIAL_MS` | `120000` | مهلت سالم‌ماندن نسخهٔ جدید قبل از rollback خودکار |
| `UPDATE_REPO` | `arshia8058/Arshia-Panel` | مخزن منبع به‌روزرسانی |
| `UPDATE_API_BASE` | `https://api.github.com` | آدرس API |
| `UPDATE_GITHUB_TOKEN` | — | توکن GitHub برای دور زدن rate limit |

> نسخهٔ جدید فقط وقتی از GitHub نصب می‌شود که دارایی ریلیز هش `sha256:` داشته باشد. اگر ریلیزی بدون هش باشد، پنل نصب را رد می‌کند و پیام می‌دهد؛ در آن صورت فایل ZIP را از صفحهٔ Releases دانلود و با «بارگذاری بسته» نصب کنید (همان مسیر، با بررسی نسخه و rollback خودکار).

### متغیرهای داخلی و تشخیص میزبان (معمولاً دست نزنید)

| متغیر | کاربرد |
|---|---|
| `ARSHIA_SUPERVISED` | داخلی؛ supervisor برای پروسهٔ فرزند تنظیم می‌کند |
| `ARSHIA_SYS_ROOT` | ریشهٔ جایگزین برای خواندن cgroup/proc (برای تست) |
| `LOG_LEVEL` | سطح لاگ (پیش‌فرض `info`) |
| `NODE_ENV` | مقدار `test` فاصلهٔ ۲۰ ثانیه‌ای بین بنچمارک‌ها را برمی‌دارد |
| `P_SERVER_UUID`، `P_SERVER_LOCATION`، `P_SERVER_ALLOCATION_LIMIT` | تشخیص Pterodactyl |
| `RAILWAY_ENVIRONMENT`، `RAILWAY_ENVIRONMENT_NAME`، `RAILWAY_PROJECT_ID`، `RAILWAY_PUBLIC_DOMAIN`، `RENDER`، `RENDER_EXTERNAL_URL`، `REPLIT_DEV_DOMAIN`، `REPL_ID`، `REPL_SLUG` | تشخیص پلتفرم و دامنهٔ آن |
| `PASSENGER_APP_ENV`، `IN_PASSENGER`، `PM2_HOME`، `INVOCATION_ID` | تشخیص Passenger / PM2 / systemd |

### فایل‌ها و دستورهای خط فرمان

| مسیر / دستور | توضیح |
|---|---|
| `.env` | تنظیمات اختیاری کنار `index.js` |
| `data/arshia-panel.db` | دیتابیس SQLite |
| `data/secret.key` | کلید رمزنگاری (اگر `ARSHIA_SECRET_KEY` نباشد) |
| `data/setup-token.txt` | توکن راه‌اندازی تا ساخته شدن اولین مدیر |
| `data/bin/` | باینری Xray دانلودشده |
| `data/arshia-panel.db.lock` | فایل PID پروسهٔ استفاده‌کننده از دیتابیس |
| `node index.js --reset-password <username> <new password>` | بازنشانی رمز آفلاین (2FA را هم غیرفعال و نشست‌ها را باطل می‌کند) |
| `node index.js --rollback [backup-id] [--with-data] [--list]` | بازگشت به نسخهٔ قبلی پس از به‌روزرسانی |
| `node index.js --no-supervisor` | اجرای بدون supervisor |

---

## امنیت

| بخش | پیاده‌سازی |
|---|---|
| رمز مدیران | **Argon2id** (hash-wasm، WASM خالص؛ memory 19 MiB، iterations 2، parallelism 1) |
| رمزنگاری در حالت سکون | **AES-256-GCM** برای اعتبارنامهٔ کاربران، توکن اشتراک، توکن بات و secret TOTP؛ کلید در `data/secret.key` یا `ARSHIA_SECRET_KEY` |
| 2FA | **TOTP** اختیاری برای هر مدیر |
| نشست | کوکی HttpOnly و `SameSite=Strict`، هش‌شده در دیتابیس؛ مدت پیش‌فرض ۷ روز |
| CSRF | هدر `x-arshia-csrf` به‌علاوهٔ بررسی Origin (درخواست بدون هدر با 403 رد می‌شود) |
| محدودیت نرخ | محدودیت هر IP برای API مدیر و `/sub`؛ قفل ورود پس از ۵ تلاش ناموفق (از ۶۰ ثانیه تا حداکثر ۱ ساعت) |
| نقش‌ها (RBAC) | روی همهٔ مسیرها اعمال می‌شود (جدول زیر) |
| اعتبارسنجی | zod سخت‌گیرانه برای همهٔ ورودی‌ها |
| هدرها | CSP، X-Frame-Options، nosniff |
| لاگ | secretها و توکن‌ها در لاگ پوشانده می‌شوند (مثل `/sub/***`) |
| مجوز فایل‌ها | پروسه با `umask 077` اجرا می‌شود و دیتابیس، `-wal`/`-shm`، `secret.key` و بکاپ‌ها فقط برای مالک قابل خواندن‌اند (`0600`) |
| به‌روزرسانی | بستهٔ دانلودی فقط وقتی نصب می‌شود که GitHub برایش هش `sha256:` اعلام کرده باشد؛ نبودِ هش = رد نصب (fail closed) |
| Egress | Xray اتصال پروکسی‌شده به loopback و شبکه‌های خصوصی را مسدود می‌کند |

### نقش‌ها

| مجوز | owner | admin | operator | viewer |
|---|:-:|:-:|:-:|:-:|
| `dashboard.read`، `users.read`، `analytics.read`، `logs.read` | ✅ | ✅ | ✅ | ✅ |
| `users.write`، `users.bulk`، `subscriptions.manage`، `configs.write` | ✅ | ✅ | ✅ | ❌ |
| `protocols.manage`، `servers.manage`، `bot.manage`، `settings.write`، `backup.manage`، `system.manage` | ✅ | ✅ | ❌ | ❌ |
| `admins.manage` | ✅ | ❌ | ❌ | ❌ |

> ⚠️ نقش **viewer** با مجوز `users.read` **لینک‌های اشتراک کاربران را می‌بیند**؛ هر کسی لینک اشتراک داشته باشد می‌تواند از کانفیگ‌ها استفاده کند. این نقش را فقط به افراد مورد اعتماد بدهید.

### توصیه‌های استقرار
- پنل را با کاربر غیر root اجرا کنید (نیازی به root نیست).
- در صورت امکان از نام HTTPS برای پنل استفاده کنید؛ روی `http://IP:port` رمز و کوکی بدون رمزنگاری منتقل می‌شوند.
- `data/secret.key` و `ARSHIA_SECRET_KEY` را محرمانه نگه دارید و از آن‌ها پشتیبان بگیرید؛ بدون این کلید، داده‌های رمزنگاری‌شده قابل بازیابی نیستند.
- TOTP را برای همهٔ مدیران فعال کنید و `TRUST_PROXY` را فقط در صورتی گسترده کنید که پشت reverse proxy مطمئن هستید.
- `ARSHIA_EGRESS_ALLOW_PRIVATE=1` را در تولید فعال نکنید.

---

## پشتیبان‌گیری، بازیابی و به‌روزرسانی

| امکان | محل | توضیح |
|---|---|---|
| خروجی JSON کاربران | Settings → Backup | `GET /api/admin/backup/users` |
| ورود JSON کاربران | Settings → Backup | با پیش‌نمایش ادغام؛ ادغام یا بازنویسی صریح، بدون بازنویسی بی‌صدا |
| اسنپ‌شات کامل دیتابیس | Settings → Backup | ساخت، دانلود، حذف و بازیابی (اعمال در ری‌استارت بعدی) |
| پشتیبان دستی | فایل‌سیستم | کل پوشهٔ `data/` (دیتابیس، `secret.key`، `bin/`) را نگه دارید |
| به‌روزرسانی درون‌پنلی | Settings → Update | نصب نسخهٔ جدید از GitHub Releases یا آپلود ZIP؛ ری‌استارت با بررسی سلامت و **rollback خودکار** اگر نسخهٔ جدید بالا نیاید |
| rollback دستی | خط فرمان | `node index.js --rollback --list` و `node index.js --rollback [backup-id] [--with-data]` |

> به‌روزرسانی درون‌پنلی فقط در نسخهٔ انتشار (باندل) و وقتی supervisor فعال است کار می‌کند. هنگام جایگزینی دستی فایل‌ها، پوشهٔ `data/` را حذف نکنید.

---

## عیب‌یابی

| مشکل | علت محتمل و راه‌حل |
|---|---|
| پنل اجرا نمی‌شود: `Cannot find module …/index.js` | فایل‌ها داخل زیرپوشه استخراج شده‌اند؛ آن‌ها را به پوشهٔ اصلی منتقل کنید |
| `listen EADDRINUSE: address already in use` | پورت در حال استفاده است؛ پروسهٔ دیگر را متوقف کنید یا `PORT` دیگری بدهید (`ss -ltnp \| grep <port>`) |
| `ADMIN_PASSWORD rejected` | رمز با سیاست رمز سازگار نیست (حداقل ۱۰ نویسه و دو نوع نویسه) |
| نسخهٔ Node قدیمی / خطای syntax | Node 20 یا بالاتر نصب کنید (`node -v`) |
| خطای نصب وابستگی در ساخت از سورس | از `npm ci` با `package-lock.json` استفاده کنید؛ Node ≥ 20 و دسترسی به رجیستری npm لازم است. نسخهٔ انتشار اصلاً به `npm install` نیاز ندارد |
| پنل باز می‌شود اما کانفیگ‌ها وصل نمی‌شوند | پروتکل‌ها → «آزمون همه»؛ سرورها → بررسی اتصال عمومی؛ اگر آدرس عمومی اشتباه است `FORCE_HOST` یا Settings → Network را تنظیم کنید |
| Xray «Service Offline» | در سلامت سیستم باید «Exec binaries in data dir» بله باشد؛ خروجی Xray را در صفحهٔ پروتکل‌ها ببینید؛ اگر دانلود از GitHub ممکن نیست، باینری را آپلود و `XRAY_BIN` را تنظیم کنید |
| پروتکل‌های خاص کار نمی‌کنند | gRPC، REALITY و MTProto فقط روی IP:پورت مستقیم کار می‌کنند، نه پشت لبهٔ HTTPS. Hysteria2/TUIC/WireGuard/SS خام اصلاً پشتیبانی نمی‌شوند ([جدول پروتکل‌ها](#پروتکلهای-پشتیبانیشده)) |
| لینک MTProto وصل نمی‌شود | به IP:پورت مستقیم نیاز دارد (نه reverse proxy فقط-HTTP)؛ «Telegram DC reachable» را در سلامت سیستم بررسی کنید |
| کانفیگ‌های Direct به `<edge-name>:80` اشاره می‌کنند | در نسخه‌های قبل از v1.3.1 رخ می‌داد؛ به v1.3.1 به‌روزرسانی کنید (آدرس اشتباه ذخیره‌شده هنگام شروع خودبه‌خود فراموش می‌شود) |
| اطلاعات منابع (RAM/CPU) اشتباه است | v1.3.1 مقادیر را از cgroup می‌خواند و برچسب container/host نشان می‌دهد؛ نسخه‌های قدیمی‌تر منابع میزبان را نشان می‌دادند |
| کشور سرور «نامشخص» است | سرویس‌های GeoIP با هم اختلاف دارند یا از سرور در دسترس نیستند، یا `ARSHIA_NO_GEOIP=1` تنظیم شده؛ کش هر IP پس از ۱۰ دقیقه تازه می‌شود |
| خطای «پایگاه داده در حال استفاده توسط پروسهٔ دیگری است (PID …)» | در حالت sql.js فقط یک نمونه می‌تواند اجرا شود. قفل پروسهٔ مرده به‌طور خودکار نادیده گرفته می‌شود؛ اگر مطمئنید نمونهٔ دیگری اجرا نیست، `data/arshia-panel.db.lock` را حذف کنید |
| سرویس‌ها قطع می‌شوند | Xray پس از crash خودکار ری‌استارت می‌شود و در نسخهٔ انتشار supervisor پروسهٔ اصلی را نگه می‌دارد؛ گزارش فعالیت و سلامت سیستم را بررسی کنید. بسته شدن کنسول/لاگ میزبان روی سرور اثری ندارد |
| رمز فراموش شده | برنامه را متوقف کنید، `node index.js --reset-password <username> <new password>` را اجرا و دوباره شروع کنید |
| به‌روزرسانی از v1.0.1 به v1.1.0 سرور را متوقف کرد | یک‌بار دکمهٔ Start میزبان را بزنید؛ داده‌ها حفظ می‌شوند |

---

## معماری

```text
            یک پورت TCP عمومی (PORT / SERVER_PORT)
                         │
                  ┌──────▼──────┐  HTTP?            ──► Fastify (پنل، REST API، /sub، /healthz)
                  │   Gateway   │  Upgrade/inbound   ──► پایپ خام به inbound Xray روی loopback
                  │ (net.Server)│  هدر obfuscated2   ──► آداپتور MTProto ──► دیتاسنتر تلگرام :443
                  └─────────────┘
```

listener داخلی Fastify روی `127.0.0.1:<random>` است و کلاینت‌ها فقط `<public-ip>:<port>` را می‌بینند.

```text
Arshia-Panel/
├── src/                     # بک‌اند: Node + TypeScript + Fastify
│   ├── index.ts             # نقطهٔ ورود (CLI: --reset-password، --rollback، supervisor)
│   ├── main.ts / app.ts     # راه‌اندازی، بلوک READY، مسیرها، /healthz
│   ├── config.ts            # خواندن متغیرهای محیطی
│   ├── adapters/            # xray/ (دانلود، کانفیگ، سرویس)، mtproto/، singbox/، types.ts
│   ├── admin/               # مسیرهای احراز هویت و API مدیر و به‌روزرسانی
│   ├── db/                  # driver.ts (node:sqlite / sql.js)، database.ts (اسکیما و migration)
│   ├── modules/             # users، subscriptions، protocols، servers، analytics، telegram، administration
│   ├── security/            # password (Argon2id)، crypto (AES-GCM)، totp، rbac، ratelimit، ssrf
│   ├── services/            # core، gateway، publicurl، geo، sysres (cgroup)، benchmark، backup، auth، settings…
│   └── update/              # supervisor، به‌روزرسانی از GitHub، rollback
├── frontend/                # React + TypeScript + Tailwind + Recharts (Vite)
├── scripts/                 # package، تست‌های اتصال واقعی، بنچمارک، copy-flags، precompress
├── tests/                   # vitest: unit/ و integration/
├── docs/                    # مستندات فنی تکمیلی
└── .github/workflows/       # ci.yml، release.yml
```

- **دیتابیس:** SQLite (فرمت فایل یکسان در هر دو درایور)، migrationهای نسخه‌دار با `PRAGMA user_version`.
- **Prisma استفاده نشده** چون به باینری native نیاز دارد که روی هاست‌های بدون ابزار build شکست می‌خورد.
- **افزودن پروتکل:** پیاده‌سازی `ProtocolAdapter` در `src/adapters/types.ts` و ثبت آن در `src/services/core.ts`.

مستندات تکمیلی (انگلیسی): [ARCHITECTURE](docs/ARCHITECTURE.md) · [DEPLOY](docs/DEPLOY.md) · [CAPABILITIES](docs/CAPABILITIES.md) · [PERFORMANCE](docs/PERFORMANCE.md) · [VERIFICATION](docs/VERIFICATION.md) · [AMYRAX-PARITY](docs/AMYRAX-PARITY.md) · [CHECKLIST](docs/CHECKLIST.md) · [CHANGELOG](CHANGELOG.md)

---

## توسعه

```bash
npm ci
npm run build          # سرور + پنل
npm start              # node dist/server/index.js
npm run dev:web        # سرور توسعهٔ Vite برای frontend
npm run typecheck      # بررسی نوع سرور و frontend
npm test               # تست‌های unit و integration با vitest
DB_DRIVER=sqljs npm test   # یا: npm run test:sqljs — اجبار درایور sql.js
npm run package        # ساخت release/Arshia-Panel-v<version>.zip
```

**تست اتصال واقعی** (کلاینت‌های واقعی Xray/sing-box از طریق لینک‌های تولیدشده):

```bash
npx tsc -p tsconfig.json
npm run test:real -- --entry dist/server/index.js
```

اسکریپت `scripts/real-connectivity.mjs` گزینه‌هایی مثل `--url`، `--admin`، `--password`، `--xray`، `--singbox` و `--report` دارد (نمونهٔ استفاده در `.github/workflows/ci.yml`).

**CI** (`.github/workflows/ci.yml`) روی هر push به `main`:
- تست روی Node 20 (sql.js) و Node 22 (node:sqlite) + اجرای اجباری sql.js + ساخت پنل
- اجرای ZIP انتشار در ایمیج Node پتروداکتیل با UID 988، `--cap-drop ALL`، یک پورت TCP و بدون TUN، با ترافیک واقعی و تست ری‌استارت
- تست نام HTTPS پشت لبهٔ nginx و تست اتصال‌های طولانی

**مشارکت:** فایل CONTRIBUTING در مخزن وجود ندارد. برای پیشنهاد تغییر، Issue یا Pull Request باز کنید و مطمئن شوید `npm run typecheck` و `npm test` سبز هستند.

---

## وابستگی‌ها و سرویس‌های خارجی

| سرویس | کاربرد | قابل غیرفعال‌سازی |
|---|---|---|
| `github.com/XTLS/Xray-core` (Releases) | دانلود Xray-core در اجرای اول، بررسی SHA-256 از فایل `.dgst` یا مقدار پین‌شده | با `XRAY_BIN` |
| GitHub Releases / `api.github.com` | بررسی دوره‌ای نسخهٔ جدید (پیش‌فرض روشن؛ فقط بررسی، نصب با دستور مدیر) و به‌روزرسانی درون‌پنلی | خاموش کردن بررسی خودکار در Settings → Update |
| `ipwho.is`، `api.country.is`، `ipapi.co` | تشخیص کشور سرور | `ARSHIA_NO_GEOIP=1` |
| `api.ipify.org`، `ifconfig.me`، `1.1.1.1` | تشخیص IP عمومی | `FORCE_HOST` یا `PUBLIC_IP_DISCOVERY=off` |
| `speed.cloudflare.com` | هدف پیش‌فرض بنچمارک (فقط وقتی اجرا شود) | Settings یا `ARSHIA_BENCH_TARGET` |
| `www.gstatic.com/generate_204` | تست اتصال واقعی | `CONNTEST_URL` |
| `api.telegram.org` | بات مدیریتی (اگر فعال باشد) | `TELEGRAM_API_BASE` |
| دیتاسنترهای تلگرام (TCP 443) | پروکسی MTProto | — |

کتابخانه‌های باندل‌شده و مجوزهایشان در [NOTICE.md](NOTICE.md) آمده است. Xray-core (MPL-2.0) همراه پروژه توزیع نمی‌شود.

---

## پرسش‌های متداول

**آیا می‌توانم چند سرور (multi-node) را به این پنل وصل کنم؟**
خیر. Arshia-Panel از اتصال سرورهای دیگر، نود یا agent راه دور پشتیبانی **نمی‌کند**. صفحهٔ «سرورها» فقط آدرس‌های منطقی همین پنل را مدیریت می‌کند (Direct روی IP:پورت، نام HTTPS، یا آدرس سفارشی مثل CDN/دامنه) که همگی به همین سرور می‌رسند.

**آیا Docker لازم است؟**
خیر. Dockerfile یا ایمیج رسمی هم در مخزن وجود ندارد؛ CI فقط برای شبیه‌سازی هاست از ایمیج Node پتروداکتیل استفاده می‌کند.

**WireGuard، OpenVPN، Hysteria2 یا TUIC دارد؟**
خیر. WireGuard/OpenVPN عمداً حذف شده‌اند و پروتکل‌های مبتنی بر UDP/QUIC پیاده‌سازی نشده‌اند.

**Fake-TLS برای پروکسی تلگرام (secret نوع `ee`) یا ad tag؟**
پیاده‌سازی نشده است؛ فقط secret نوع `dd`.

**آیا محدودیت دستگاه اعمال می‌شود؟**
برای MTProto بله؛ برای کانفیگ‌های Xray فقط پایش می‌شود.

**روی ویندوز یا macOS اجرا می‌شود؟**
دانلود خودکار Xray فقط برای Linux x64/arm64 است. روی سیستم‌های دیگر باید باینری Xray را با `XRAY_BIN` بدهید؛ این حالت تست نشده است.

**«GB» در فرم حجم یعنی چه؟**
در عمل GiB (۱۰۲۴³ بایت).

**آیا پنل داده‌ای به بیرون ارسال می‌کند؟**
فقط به سرویس‌های جدول [وابستگی‌ها و سرویس‌های خارجی](#وابستگیها-و-سرویسهای-خارجی)؛ برای GeoIP آدرس سرور ارسال می‌شود که با `ARSHIA_NO_GEOIP=1` قطع می‌شود.

**نتایج بنچمارک یعنی سرعت کاربر؟**
خیر؛ اندازه‌گیری سمت سرور است.

---

## مجوز و مشارکت

- مجوز: **MIT** — [LICENSE](LICENSE) (Copyright © 2026 Arshia Shams).
- Arshia-Panel پیاده‌سازی مستقلی است و کد یا برند Amyrax Panel را ندارد. اطلاعات اجزای شخص ثالث: [NOTICE.md](NOTICE.md).
- مشارکت از طریق Issue و Pull Request در [GitHub](https://github.com/arshia8058/Arshia-Panel) پذیرفته می‌شود؛ راهنمای رسمی مشارکت در مخزن وجود ندارد.
