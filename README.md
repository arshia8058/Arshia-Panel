<div align="center">

<img src="frontend/public/favicon.svg" width="72" alt="Arshia-Panel" />

# Arshia-Panel

**یک پنل. چند پروتکل. اتصال واقعی.**

پنل مدیریت خودمیزبان برای Xray-core، Sudoku و پروکسی MTProto تلگرام — همه روی یک پورت TCP، بدون نیاز به root

[![CI](https://github.com/arshia8058/Arshia-Panel/actions/workflows/ci.yml/badge.svg)](https://github.com/arshia8058/Arshia-Panel/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/arshia8058/Arshia-Panel)](https://github.com/arshia8058/Arshia-Panel/releases)
![node](https://img.shields.io/badge/node-%3E%3D20-green)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

</div>

Arshia-Panel روی محدودترین میزبان‌ها هم اجرا می‌شود: یک VPS معمولی یا هاست‌های به سبک Pterodactyl که فقط یک پورت TCP و یک کاربر غیر root می‌دهند. پنل، API، صفحهٔ اشتراک کاربران و همهٔ کانفیگ‌ها روی **همان یک پورت** سرو می‌شوند و یک Gateway در ابتدای هر اتصال تشخیص می‌دهد ترافیک ورودی HTTP است، درخواست یک inbound است، یا هدر پروتکل تلگرام.

نسخهٔ انتشار یک فایل ZIP است (`index.js` باندل‌شده + `public/` + `sql-wasm.wasm`) و برای اجرا به `npm install`، Docker یا root نیاز ندارد.

## امکانات

- **مدیریت کاربران:** حجم (۰ = نامحدود)، تاریخ انقضا و شروع از اولین اتصال، بازنشانی دوره‌ای حجم، تعلیق/تمدید/ریست، عملیات گروهی و فیلتر کانفیگ هر کاربر بر اساس پروتکل و ترنسپورت.
- **اشتراک و کانفیگ:** لینک اشتراک اختصاصی با صفحهٔ HTML و QR، خروجی Base64، Clash Meta ‏(YAML)، sing-box و Xray ‏(JSON) و کانفیگ سفارشی با override آدرس، پورت، Host و SNI.
- **محدودیت‌ها:** سقف اتصال هم‌زمان بر اساس نشست واقعی، سقف سرعت دانلود/آپلود هر کاربر (در Sudoku واقعاً اعمال می‌شود؛ Xray-core محدودیت سرعت per-user ندارد و پنل همین را صریح می‌گوید)، صفحهٔ اتصال‌های آنلاین با IP واقعی، ISP/ASN/کشور و تاریخچهٔ اتصال.
- **مدیران و اپراتورها:** نقش‌های `owner` / `admin` / `operator` / `viewer` با دسترسی دانه‌ای، اعتبار حجمی اپراتور (رزرو + مصرف‌شده، حتی بعد از حذف کاربر)، TOTP، مدیریت نشست‌ها و لاگ ممیزی.
- **مدیریت CDN:** اتصال به Cloudflare و ArvanCloud با API واقعی — دامنه، رکوردهای DNS، origin، وضعیت SSL و بررسی nameserver. توکن‌ها رمزنگاری‌شده ذخیره می‌شوند و هرگز از API برگردانده نمی‌شوند.
- **بات تلگرام:** بات مالک و بات اپراتور برای وضعیت، کاربران، تمدید، تعلیق و اعتبار؛ تغییرات بات با هسته‌های Xray و Sudoku همگام می‌شود.
- **نگهداری:** پشتیبان JSON کاربران و اسنپ‌شات کامل دیتابیس، به‌روزرسانی درون‌پنلی با rollback، بنچمارک و تست اتصال واقعی کانفیگ‌ها، مانیتورینگ منابع و نمودار ترافیک.
- **رابط کاربری:** فارسی/انگلیسی، RTL/LTR، واکنش‌گرا و تم روشن/تیره.

## پروتکل‌ها

| پروتکل | ترنسپورت | نکته |
|---|---|---|
| VLESS | WebSocket، WS-0RTT، HTTPUpgrade، XHTTP، gRPC، TCP خام | REALITY (Vision) یا TLS مستقیم روی TCP خام؛ پشت نام HTTPS هم کار می‌کند |
| VMess | WebSocket، WS-0RTT، HTTPUpgrade، gRPC | روی IP:پورت یا پشت نام HTTPS |
| Trojan | WebSocket، WS-0RTT، HTTPUpgrade، gRPC | رمز اختصاصی هر کاربر |
| Shadowsocks | WebSocket | فقط با قاب‌بندی v2ray-plugin؛ حالت خام و SS-2022 پشتیبانی نمی‌شود |
| Sudoku | هستهٔ Sudoku | لینک `sudoku://` و خروجی نیتیو `type: sudoku` در پروفایل Clash/Mihomo (نیازمند Mihomo v1.19.31 یا جدیدتر) |
| Telegram MTProto | TCP خام | secret نوع `dd` اختصاصی هر کاربر؛ Fake-TLS ‏(`ee`) پیاده نشده است |

پروتکل‌های مبتنی بر UDP ‏(Hysteria2، TUIC، WireGuard، OpenVPN)، مدیریت چند سرور (multi-node) و ایمیج رسمی Docker پشتیبانی نمی‌شوند؛ این پنل برای یک سرور و یک پورت TCP ساخته شده است.

## نصب سریع (ZIP — روش پیشنهادی)

پیش‌نیاز: Linux ‏(x64 یا arm64)، Node.js نسخهٔ ۲۰ یا بالاتر (۲۲٫۱۳+ پیشنهاد می‌شود) و یک پورت TCP ورودی. root لازم نیست؛ فقط پوشهٔ داده باید قابل نوشتن باشد.

1. آخرین فایل `Arshia-Panel-vX.Y.Z.zip` را از صفحهٔ [Releases](https://github.com/arshia8058/Arshia-Panel/releases) دانلود و در پوشهٔ برنامه Extract کنید.
2. اجرا کنید:

```bash
PORT=8080 node index.js
```

در اجرای اول، Xray-core از GitHub دانلود و با checksum بررسی می‌شود و بلوک **READY** آدرس پنل و توکن راه‌اندازی را چاپ می‌کند. آدرس پنل را باز کنید، توکن را وارد کنید و حساب **owner** را بسازید.

روی هاست‌های Pterodactyl/Altare کافی است ZIP را در File Manager آپلود و Extract کنید، فایل اجرا را `index.js` و نسخهٔ Node را ۲۰+ بگذارید؛ پورت از `SERVER_PORT` خوانده می‌شود.

به‌روزرسانی از نسخهٔ 1.3.0 به بعد از داخل پنل انجام می‌شود (تنظیمات ← سیستم و به‌روزرسانی) و پوشهٔ `data/` دست نمی‌خورد.

## ساخت از سورس

```bash
git clone https://github.com/arshia8058/Arshia-Panel.git
cd Arshia-Panel
npm ci
npm run build        # سرور (tsc → dist/server) + پنل (vite → dist/web)
PORT=8080 npm start
```

دستورهای دیگر: `npm test` ‏(unit و integration)، `npm run typecheck`، `npm run dev:web` ‏(توسعهٔ رابط کاربری) و `npm run package` ‏(ساخت ZIP انتشار در `release/`).

## تنظیمات

متغیرها را در محیط میزبان یا فایل `.env` کنار `index.js` بگذارید؛ نمونهٔ کامل در [.env.example](.env.example) است. مهم‌ترین‌ها:

| متغیر | توضیح |
|---|---|
| `PORT` / `SERVER_PORT` | پورت گوش‌دادن (پیش‌فرض `3000`) |
| `FORCE_HOST` / `PUBLIC_BASE_URL` | آدرس عمومی لینک‌ها وقتی تشخیص خودکار اشتباه است |
| `DATA_DIR` | پوشهٔ دیتابیس، کلیدها و باینری Xray (پیش‌فرض `./data`) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | ساخت owner در اولین اجرا بدون توکن راه‌اندازی |
| `ARSHIA_SECRET_KEY` | کلید رمزنگاری؛ اگر تنظیم نشود در `data/secret.key` ساخته می‌شود — **از آن پشتیبان بگیرید** |
| `XRAY_BIN` / `XRAY_VERSION` | استفاده از باینری Xray موجود یا پین کردن نسخهٔ آن |

## بعد از اولین ورود

1. **پروتکل‌ها ← آزمون همه** را بزنید تا وضعیت هر پروتکل با تست واقعی روی همان سرور مشخص شود.
2. **کاربران ← کاربر جدید** بسازید و لینک اشتراک را در اپ کلاینت (v2rayNG، Hiddify، FlClash، sing-box و…) اضافه کنید.
3. اگر آدرس عمومی لینک‌ها اشتباه است، در **تنظیمات ← شبکه** نام HTTPS/مستقیم را وارد کنید یا `FORCE_HOST` بدهید.

## مستندات بیشتر

- [CHANGELOG](CHANGELOG.md) — تغییرات هر نسخه
- [docs/DEPLOY.md](docs/DEPLOY.md) — استقرار
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — معماری
- [docs/CDN.md](docs/CDN.md) — مدیریت CDN
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) و [docs/VERIFICATION.md](docs/VERIFICATION.md) — قابلیت‌ها و وضعیت آزمایش

## مجوز

[MIT](LICENSE)
