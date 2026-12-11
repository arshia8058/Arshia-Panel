# Browser and Mobile E2E Checks

Date: 2026-12-11
Build: Arshia-Panel v1.12.12, local temporary data directory

## Browser checks
- Login with the temporary owner account: PASS
- Dashboard loaded after login: PASS
- Users page loaded: PASS
- Create user form opened: PASS
- User `e2e-mobile-user` created with 5 GiB and 10 days: PASS
- User detail card showed `باقی‌مانده ۵ GiB و ۱۰ روز`: PASS
- User edit form opened with the saved values: PASS
- Delete confirmation and user deletion: PASS
- Empty state returned after deletion: PASS
- Subscription page opened for the created user's token: PASS
- Subscription page showed `Used 0 KiB / 5.00 GiB`, `Remaining 5.00 GiB` and `Expires 10 days`: PASS
- Logout returned to the login form after reload: PASS
- Protected users page was not available after logout: PASS

## Touch checks
The cloud browser was switched to touch emulation. Touch start and touch end events were sent through the browser input API.

- Login button by touch: PASS
- Open create-user modal by touch: PASS
- Fill text and number fields inside the modal: PASS
- Create user `e2e-touch-user` by touch submit: PASS
- User card showed `۳ GiB` and `۷ روز`: PASS
- Delete confirmation: PASS
- Empty state returned after deletion: PASS

## Mobile viewport checks
Checked with a real browser at 320, 360, 375, 390, 412 and 430 px.

- Users page: no horizontal overflow
- Subscriptions page: no horizontal overflow
- Settings page: no horizontal overflow
- Backup page: no horizontal overflow
- Health page: no horizontal overflow
- Protocols page: no horizontal overflow
- Subscription page: no horizontal overflow at 320, 375 and 430 px
- User card and remaining volume/time text stayed visible
- No layout overlap was seen in the checked pages
- Create-user modal stayed inside the viewport and its body scrolled.
- Submit button stayed visible in the modal footer at 375 px.

## Network failure checks
Each case was injected at the browser network layer for `/api/admin/users`.

- HTTP 500 with an error body: page stayed open and showed `boom-500` with `تلاش دوباره` (retry)
- HTTP 429: page stayed open and showed `rate limited` with retry
- Complete network failure: page stayed open and showed `ارتباط با سرور برقرار نشد` with retry
- Invalid JSON with HTTP 200: before the fix the page became blank. After the fix it shows `پاسخ نامعتبر از سرور` with retry.
- Restore after the injected failure: user list loaded again and the error state cleared.
- HTTP 401 on one admin endpoint did not log out by itself, because `/api/auth/status` still returned an authenticated session. A real expired session makes the status call fail too and returns to login.

## Fix
`frontend/src/lib/api.ts` now treats a 200 response with a broken JSON body as an error. The page no longer crashes with a blank screen. The regression test is `tests/unit/api-invalid-json.test.ts`.

## Limits
- A real soft keyboard is not available in the cloud browser. Keyboard open/close, visual viewport resize and keyboard-avoidance were not tested on a physical device.
- Android emulator and physical phone were not available.
- Touch was emulated through browser input events, not a physical touch screen.
- Long-press, pinch-zoom and swipe gestures were not tested.
- Network failure tests covered the users API. Every other API route was not injected one by one.
