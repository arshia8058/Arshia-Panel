import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, login, makeApp } from '../helpers/app.js';
import { qrSvg } from '../../src/modules/subscriptions/routes.js';

// A config link can be longer than a QR code can hold. That is a property of the link the admin asked to
// encode, not a server fault: the admin endpoint must answer 413 with something actionable, and the public
// subscription page must skip the QR instead of failing the whole page with a 500.
const HUGE = `vless://${'a'.repeat(3500)}`;

describe('QR capacity', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let call: ReturnType<typeof api>;

  beforeAll(async () => {
    t = await makeApp();
    call = api(t.app, await login(t.app));
  });
  afterAll(async () => t?.close());

  it('encodes a normal config link', async () => {
    const r = await call('POST', '/api/admin/qr', { text: 'vless://uuid@203.0.113.10:443?type=ws#demo' });
    expect(r.status).toBe(200);
    expect(String(r.json.svg)).toMatch(/^<svg/);
  });

  it('answers 413, not 500, for a link a QR code cannot hold', async () => {
    const r = await call('POST', '/api/admin/qr', { text: HUGE });
    expect(r.status).toBe(413);
    expect(String(r.json.error)).toMatch(/QR/);
  });

  it('lets the public page skip an oversized QR instead of throwing', async () => {
    await expect(qrSvg(HUGE)).resolves.toBe('');
  });
});