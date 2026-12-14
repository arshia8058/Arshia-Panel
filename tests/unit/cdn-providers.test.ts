import { describe, expect, it } from 'vitest';
import { cloudflare } from '../../src/modules/cdn/providers/cloudflare.js';
import { arvancloud } from '../../src/modules/cdn/providers/arvancloud.js';
import { ProviderError, type ProviderContext } from '../../src/modules/cdn/providers/types.js';

/**
 * These tests drive the adapters with a fake fetch. They prove request shape, response parsing
 * and error mapping only — they are NOT evidence that a real account works. The real-API probes
 * live in tests/integration/cdn-live.test.ts and are skipped unless a token is provided.
 */
type Call = { url: string; method: string; headers: Record<string, string>; body: any };

function fakeFetch(responses: Array<{ status?: number; json?: unknown; text?: string }>) {
  const calls: Call[] = [];
  let i = 0;
  const impl = (async (url: string, init: any = {}) => {
    calls.push({
      url: String(url),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(init.body) : undefined
    });
    const r = responses[Math.min(i++, responses.length - 1)];
    const status = r.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (r.text !== undefined ? r.text : JSON.stringify(r.json ?? null))
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ctx = (impl: typeof fetch, token = 'tok-123'): ProviderContext => ({ token, fetchImpl: impl, timeoutMs: 5000 });

/** Awaits a promise that must reject, and returns the error typed as ProviderError. */
async function caught(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
    throw new Error('expected the call to fail, but it resolved');
  } catch (e) {
    if ((e as Error).message === 'expected the call to fail, but it resolved') throw e;
    return e as ProviderError;
  }
}

describe('cloudflare adapter', () => {
  it('verifies the token against /user/tokens/verify with a bearer header', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'tok-id', status: 'active' } } }]);
    const out = await cloudflare.verifyToken(ctx(f.impl));
    expect(out.ok).toBe(true);
    expect(f.calls[0].url).toBe('https://api.cloudflare.com/client/v4/user/tokens/verify');
    expect(f.calls[0].headers.authorization).toBe('Bearer tok-123');
  });

  it('rejects a token that is not active', async () => {
    const f = fakeFetch([{ json: { success: true, result: { status: 'disabled' } } }]);
    await expect(cloudflare.verifyToken(ctx(f.impl))).rejects.toBeInstanceOf(ProviderError);
  });

  it('maps a 403 to an auth error and keeps the provider message', async () => {
    const f = fakeFetch([{ status: 403, json: { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] } }]);
    const err = await caught(cloudflare.verifyToken(ctx(f.impl)));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('auth');
    expect(err.message).toBe('Invalid access token');
    // The token must never ride along in an error message.
    expect(JSON.stringify(err)).not.toContain('tok-123');
  });

  it('parses zones including nameservers and follows pagination', async () => {
    const f = fakeFetch([
      {
        json: {
          success: true,
          result: [{ id: 'z1', name: 'example.com', status: 'active', nameservers: ['NS2.CF.COM', 'ns1.cf.com'], paused: false }],
          result_info: { page: 1, total_pages: 2 }
        }
      },
      {
        json: {
          success: true,
          result: [{ id: 'z2', name: 'second.com', status: 'pending', nameservers: ['a.ns.com'], paused: true }],
          result_info: { page: 2, total_pages: 2 }
        }
      }
    ]);
    const zones = await cloudflare.listZones(ctx(f.impl));
    expect(zones).toHaveLength(2);
    expect(zones[0].nameservers).toEqual(['ns1.cf.com', 'ns2.cf.com']);
    expect(zones[1].paused).toBe(true);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1].url).toContain('page=2');
  });

  it('reads the SSL mode from the zone setting and survives a token without SSL:Read', async () => {
    const ok = fakeFetch([
      { json: { success: true, result: { id: 'z1', name: 'example.com', status: 'active', nameservers: [] } } },
      { json: { success: true, result: { value: 'strict' } } }
    ]);
    expect((await cloudflare.getZone(ctx(ok.impl), 'z1')).sslMode).toBe('strict');

    const denied = fakeFetch([
      { json: { success: true, result: { id: 'z1', name: 'example.com', status: 'active', nameservers: [] } } },
      { status: 403, json: { success: false, errors: [{ message: 'no ssl read' }] } }
    ]);
    const z = await cloudflare.getZone(ctx(denied.impl), 'z1');
    expect(z.name).toBe('example.com');
    expect(z.sslMode).toBeNull();
  });

  it('creates a proxied A record with the proxy flag', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'r1', type: 'A', name: 'www.example.com', content: '1.2.3.4', ttl: 1, proxied: true } } }]);
    const rec = await cloudflare.createRecord(ctx(f.impl), 'z1', {
      type: 'A',
      name: 'www.example.com',
      content: '1.2.3.4',
      ttl: 1,
      proxied: true,
      priority: null
    });
    expect(rec.proxied).toBe(true);
    expect(f.calls[0].method).toBe('POST');
    expect(f.calls[0].body).toMatchObject({ type: 'A', name: 'www.example.com', content: '1.2.3.4', proxied: true });
  });

  it('never sends `proxied` for a TXT record', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'r2', type: 'TXT', name: 'x.example.com', content: 'v=1', ttl: 1, proxied: false } } }]);
    await cloudflare.createRecord(ctx(f.impl), 'z1', {
      type: 'TXT',
      name: 'x.example.com',
      content: 'v=1',
      ttl: 1,
      proxied: true,
      priority: null
    });
    expect(f.calls[0].body).not.toHaveProperty('proxied');
  });

  it('splits SRV content into the structured data Cloudflare requires', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'r3', type: 'SRV', name: '_sip._tcp.example.com', content: '10 5 5060 sip.example.com', ttl: 1, proxied: false } } }]);
    await cloudflare.createRecord(ctx(f.impl), 'z1', {
      type: 'SRV',
      name: '_sip._tcp.example.com',
      content: '10 5 5060 sip.example.com',
      ttl: 1,
      proxied: false,
      priority: 10
    });
    expect(f.calls[0].body.data).toEqual({ priority: 10, weight: 5, port: 5060, target: 'sip.example.com' });
  });

  it('toggles only the proxy flag on update', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'r1', type: 'A', name: 'a.example.com', content: '1.1.1.1', ttl: 1, proxied: false } } }]);
    await cloudflare.setProxy(ctx(f.impl), 'z1', 'r1', false);
    expect(f.calls[0].method).toBe('PATCH');
    expect(f.calls[0].body).toEqual({ proxied: false });
  });

  it('deletes a record by id', async () => {
    const f = fakeFetch([{ json: { success: true, result: { id: 'r1' } } }]);
    await cloudflare.deleteRecord(ctx(f.impl), 'z1', 'r1');
    expect(f.calls[0].method).toBe('DELETE');
    expect(f.calls[0].url).toContain('/dns_records/r1');
  });

  it('reports a network failure as a network error, not a crash', async () => {
    const impl = (async () => {
      throw Object.assign(new Error('boom'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const err = await caught(cloudflare.listZones(ctx(impl)));
    expect(err.code).toBe('network');
    expect(err.detail).toBe('ECONNREFUSED');
  });

  it('reports a timeout as a timeout error', async () => {
    const impl = (async () => {
      throw Object.assign(new Error('t'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    const err = await caught(cloudflare.listZones(ctx(impl)));
    expect(err.code).toBe('timeout');
    expect(err.status).toBe(0);
  });
});

describe('arvancloud adapter', () => {
  it('uses the apikey header against the live napi host', async () => {
    const f = fakeFetch([{ json: { data: [] } }]);
    await arvancloud.verifyToken(ctx(f.impl));
    expect(f.calls[0].url.startsWith('https://napi.arvancloud.ir/cdn/4.0/domains')).toBe(true);
    expect(f.calls[0].headers.authorization).toBe('apikey tok-123');
  });

  it('maps 401 to an auth error with the provider message', async () => {
    const f = fakeFetch([{ status: 401, json: { message: 'Unauthenticated.' } }]);
    const err = await caught(arvancloud.verifyToken(ctx(f.impl)));
    expect(err.code).toBe('auth');
    expect(err.message).toBe('Unauthenticated.');
  });

  it('parses domains, nameservers and SSL from the zone payload', async () => {
    const f = fakeFetch([
      {
        json: {
          data: [{ id: 42, domain: 'Example.COM', status: 'active', nsKeys: ['ns1.arvancloud.ir', 'ns2.arvancloud.ir'], ssl: { mode: 'full' } }],
          meta: { last_page: 1 }
        }
      }
    ]);
    const zones = await arvancloud.listZones(ctx(f.impl));
    expect(zones[0].name).toBe('example.com');
    expect(zones[0].nameservers).toEqual(['ns1.arvancloud.ir', 'ns2.arvancloud.ir']);
    expect(zones[0].sslMode).toBe('full');
  });

  it('flattens each record type back to one editable value string', async () => {
    const f = fakeFetch([
      {
        json: {
          data: [
            { id: 1, type: 'a', name: '@', value: { ip: '1.2.3.4' }, ttl: 1200, cloud: true },
            { id: 2, type: 'cname', name: 'www', value: { host: 'example.com' }, ttl: 1200, cloud: false },
            { id: 3, type: 'txt', name: 'x', value: { text: 'v=spf1' }, ttl: 1200 },
            { id: 4, type: 'srv', name: '_sip._tcp', value: { priority: 10, weight: 5, port: 5060, target: 'sip.example.com' }, ttl: 1200 }
          ]
        }
      }
    ]);
    const recs = await arvancloud.listRecords(ctx(f.impl), 'example.com');
    expect(recs.map((r) => r.content)).toEqual(['1.2.3.4', 'example.com', 'v=spf1', '10 5 5060 sip.example.com']);
    expect(recs[0].name).toBe('example.com');
    expect(recs[1].name).toBe('www.example.com');
    expect(recs[0].proxied).toBe(true);
  });

  it('strips the zone suffix when writing a record name', async () => {
    const f = fakeFetch([{ json: { data: { id: 9, type: 'a', name: 'www', value: { ip: '1.1.1.1' }, ttl: 1200, cloud: true } } }]);
    await arvancloud.createRecord(ctx(f.impl), 'example.com', {
      type: 'A',
      name: 'www.example.com',
      content: '1.1.1.1',
      ttl: 1200,
      proxied: true,
      priority: null
    });
    expect(f.calls[0].body).toMatchObject({ type: 'a', name: 'www', cloud: true, value: { ip: '1.1.1.1' } });
  });
});
