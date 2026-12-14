import { describe, expect, it } from 'vitest';
import { arvancloud } from '../../src/modules/cdn/providers/arvancloud.js';
import { cloudflare } from '../../src/modules/cdn/providers/cloudflare.js';
import { ProviderError } from '../../src/modules/cdn/providers/types.js';

/**
 * LIVE provider tests — the only place in the suite that touches the network.
 *
 * Off by default so the normal run stays hermetic. Enable with:
 *   CDN_LIVE=1 npx vitest run tests/integration/cdn-live.test.ts
 *
 * With a real token it performs an authenticated call (verify + list zones):
 *   CLOUDFLARE_API_TOKEN=... ARVAN_API_KEY=... CDN_LIVE=1 npx vitest run tests/integration/cdn-live.test.ts
 *
 * Without a token it still proves the endpoint is the real one: an unauthenticated call must be
 * rejected by the provider itself, which is evidence the host and path are right.
 */
const LIVE = process.env.CDN_LIVE === '1';
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN ?? '';
const ARVAN_TOKEN = process.env.ARVAN_API_KEY ?? '';

const ctx = (token: string) => ({ token, fetchImpl: fetch, timeoutMs: 15_000 });

/** Awaits a call that must reject and returns the error typed as ProviderError. */
async function failed(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    return e as ProviderError;
  }
  throw new Error('expected the provider call to fail');
}

describe.skipIf(!LIVE)('live provider reachability', () => {
  it('Cloudflare rejects a bogus token at the real endpoint', async () => {
    const e = await failed(cloudflare.verifyToken(ctx('arshia-panel-not-a-real-token')));
    expect(e).toBeInstanceOf(ProviderError);
    // Cloudflare answers 400 ("Invalid request headers") for a malformed bearer value,
    // 401/403 for a well-formed but unauthorized one. Any of them proves the endpoint is real.
    expect([400, 401, 403]).toContain(e.status);
    expect(['auth', 'provider']).toContain(e.code);
  });

  it('ArvanCloud rejects a bogus key at the real endpoint', async () => {
    const e = await failed(arvancloud.verifyToken(ctx('arshia-panel-not-a-real-key')));
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.code).toBe('auth');
    expect(e.status).toBe(401);
  });
});

describe.skipIf(!LIVE || !CF_TOKEN)('live Cloudflare account', () => {
  it('verifies and lists zones', async () => {
    await expect(cloudflare.verifyToken(ctx(CF_TOKEN))).resolves.toMatchObject({ ok: true });
    const zones = await cloudflare.listZones(ctx(CF_TOKEN));
    expect(Array.isArray(zones)).toBe(true);
  });
});

describe.skipIf(!LIVE || !ARVAN_TOKEN)('live ArvanCloud account', () => {
  it('verifies and lists domains', async () => {
    await expect(arvancloud.verifyToken(ctx(ARVAN_TOKEN))).resolves.toMatchObject({ ok: true });
    const zones = await arvancloud.listZones(ctx(ARVAN_TOKEN));
    expect(Array.isArray(zones)).toBe(true);
  });
});
