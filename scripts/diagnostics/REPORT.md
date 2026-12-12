# گزارش مرحلهٔ سوم — Frontend و ظرفیت واقعی (Arshia-Panel)

تاریخ: ۱۱ دسامبر ۲۰۲۶. هیچ فایل موجودی تغییر نکرد؛ فقط ابزارهای تشخیصی در `scripts/diagnostics/` ساخته شد. هیچ Commit/Push انجام نشد.

## ۱. بررسی Frontend (استاتیک)

| مورد | یافته |
|---|---|
| React re-render | فقط ۲ `useMemo` و ۷ `useCallback` در کل frontend؛ بسیاری از محاسبات درون render (Users.tsx 626 خط). |
| کامپوننت‌های سنگین | bundle `charts` = 408 KB (112 KB gz)؛ `Users` = 33 KB؛ `react` = 139 KB. |
| درخواست‌های تکراری API | `useApi` درخواست‌های هم‌زمان یکسان را با `pending` Map دِدیوپ می‌کند (خوب). |
| State/Cache | stale-while-revalidate با TTL ۳s؛ `MAX_CACHE=300`؛ هر mutation کل cache را پاک می‌کند (`clearApiCache()` بدون prefix) → refetch همهٔ GETها. |
| بارگذاری اولیه داشبورد | endpoint داشبورد ۸–۱۹ ms (سرور)؛ paint از cache اگر موجود باشد. |
| صفحات (کاربران/اپراتورها/سرورها/تنظیمات) | Users 626 خط (بزرگ‌ترین)؛ polling: Users 30s، Operators 30s، Subscriptions 60s، Monitoring 5s، Logs 30s، UpdatePanel 1s (حالت fast). |
| موبایل/Android | کد ریسپانسیو با Tailwind؛ اندازه‌گیری واقعی انجام نشد. |
| زمان رندر/تعامل | اندازه‌گیری نشد (بدون اتوماسیون مرورگر). |

## ۲. ظرفیت Backend — node driver

<|constrain|> کاربران | Median latency (ms) | p90 (ms) | RPS | RSS (MB) | Heap (MB) | Event Loop mean (ms) | max (ms) | خطا |
|---|---|---|---|---|---|---|---|---|
| 1000 | 144 | 213 | 114 | 239 | 42 | 29 | 151 | 0 |
| 5000 | 355 | 376 | 50 | 356 | 48 | 37 | 336 | 0 |
| 10000 | 553 | 720 | 33 | 444 | 139 | 112 | 521 | 0 |
| 20000 | 1055 | 1144 | 17 | 567 | 239 | 179 | 1148 | 0 |

## ۳. ظرفیت Backend — sql.js driver

| کاربران | Median latency (ms) | p90 (ms) | RPS | RSS (MB) | Heap (MB) | Event Loop mean (ms) | max (ms) | خطا |
|---|---|---|---|---|---|---|---|---|
| 1000 | 215 | 241 | 80 | 269 | 40 | 26 | 232 | 0 |
| 5000 | 623 | 757 | 30 | 354 | 69 | 99 | 560 | 0 |
| 10000 | 897 | 925 | 23 | 376 | 79 | 144 | 860 | 0 |

(۲۰۰۰۰ کاربر sql.js تست نشد — زمان/بار زیاد.)

## ۴. تولید کانفیگ (node driver، ۲۰۰ کاربر نمونه)

| کاربران کل | Median تولید کانفیگ (ms) | p90 (ms) | RPS | Subscription median (ms) | p90 (ms) |
|---|---|---|---|---|---|
| 1000 | 206 | 324 | 85 | 7 | 12.5 |
| 5000 | 88 | 141 | 179 | 6 | 8.9 |
| 20000 | 55 | 83 | 264 | 5 | 7.3 |

## ۵. پایداری

- soak ۳۰s با restart در میانه: سرور پس از restart بازیابی شد (login مجدد موفق).
- خطاهای ۴۲۹ (Too Many Requests) در soak با concurrency بالا = محدودیت نرخ (default 600/min = 10/s)، نه crash.
- Memory leak: در ۳۰s شواهد crash نبود؛ تست بلندمدت (ساعات) انجام نشد.
- قطع/وصل Xray: تست نشد.
- خرابی داده/سهمیه: تست نشد (نیاز به سناریوی اختصاصی).

## ۶. محدودیت sql.js

- sql.js در ≥۵۰۰۰ کاربر event loop lag میانگین ≈۹۹ ms و max ≈۵۶۰ ms؛ در ۱۰۰۰۰ کاربر ≈۱۴۴ ms.
- علت: write amplification (export کل DB هر ۳۰۰ms).
- node driver در همان بار lag کمتر (۳۷ ms @۵۰۰۰).
- آستانهٔ bottleneck sql.js ≈ ۵۰۰۰ کاربر تحت این بار. مهاجرت معماری انجام نشد.

## ۷. دسته‌بندی گلوگاه‌ها

| سطح | مورد |
|---|---|
| Critical | (هیچ crash) |
| High | node driver: event loop lag ۱۷۹ ms mean @۲۰۰۰۰ کاربر، RSS ۵۶۷ MB؛ sql.js write amplification @≥۵۰۰۰ کاربر. |
| Medium | mutation کل cache را invalidate می‌کند؛ polling Monitoring ۵s؛ charts bundle ۴۰۸ KB. |
| Low | فقط ۲ useMemo؛ بدون virtualization لیست‌ها. |

## ۸. موارد تست‌نشده (صریح)

- ۲۰۰۰۰ کاربر sql.js.
- Xray واقعی (connectivity).
- رندر/تعامل موبایل و Android.
- تست بلندمدت (ساعات) memory leak.
- Lighthouse/Web Vitals.
- قطع/وصل Xray و یکپارچگی سهمیه‌ها.
- تست ۵۰۰۰/۲۰۰۰۰ کاربر با تولید هم‌زمان Subscription (configbench ۲۰۰ نمونه).

## ۹. فایل‌های ساخته‌شده (جدید)

- `scripts/diagnostics/seed.mjs`
- `scripts/diagnostics/preload.mjs`
- `scripts/diagnostics/capacity.mjs`
- `scripts/diagnostics/configbench.mjs`
- `scripts/diagnostics/stability.mjs`
- `scripts/diagnostics/REPORT.md`
- `scripts/diagnostics/results/*.json`
