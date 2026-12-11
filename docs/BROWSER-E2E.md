# Browser and Mobile E2E Checks

Date: 2026-12-11
Build: Arshia-Panel v1.12.9, local temporary data directory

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

## Limits
- Keyboard open/close was not tested. The cloud browser does not expose a mobile soft keyboard.
- Touch gestures were not tested. The checks used mouse and browser viewport emulation.
- Charts and very long tables were checked only for horizontal overflow.
