import { describe, expect, it } from 'vitest';
import { checkPanelUrl, ExternalPanelClient, ExternalPanelError, isBlockedAddress } from '../../src/services/external/client.js';

// A fake panel: the same shapes the real Arshia-Panel admin API returns, served through a fetch double,
// so no socket is opened and nothing is contacted.

type Reply = { status: number; body?: unknown; headers?: Record<string, string>; rawText?: string };

function panelFetch(routes: Record<string, (init: RequestInit) => Reply | Promise<Reply>>, calls: Array<{ url: string; init: RequestInit }> = []) {
  return (async (input: any, init: any = {}) => {
    const url = String(input);
    const path = new URL(url).pathname + new URL(url).search;
    calls.push({ url, init });
    const handler = routes[path];
    if (!handler) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    const r = await handler(init);
    const headers = new Headers(r.headers ?? { 'content-type': 'application/json' });
    const body = r.rawText ?? JSON.stringify(r.body ?? {});
    return new Response(body, { status: r.status, headers });
  }) as unknown as typeof fetch;
}

const ok = (body: unknown, headers: Record<string, string> = {}): Reply => ({ status: 200, body, headers: { 'content-type': 'application/json', ...headers } });

describe('SSRF guard', () => {
  it('blocks loopback, private, link-local and CGNAT addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('2a00:1450:4001:80f::200e')).toBe(false);
  });

  it('refuses http, credentials in the URL, paths and localhost', async () => {
    expect((await checkPanelUrl('http://panel.example')).ok).toBe(false);
    expect((await checkPanelUrl('https://user:pass@panel.example')).ok).toBe(false);
    expect((await checkPanelUrl('https://panel.example/sub/x')).ok).toBe(false);
    expect((await checkPanelUrl('https://localhost')).ok).toBe(false);
    expect((await checkPanelUrl('not a url')).ok).toBe(false);
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const r = await checkPanelUrl('https://internal.example.test');
    expect(r.ok).toBe(false);
  });
});

describe('ExternalPanelClient', () => {
  const base = 'https://panel2.example';

  it('logs in with the CSRF marker and reuses the session cookie for reads', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'admin',
      password: 'secret',
      fetchImpl: panelFetch(
        {
          '/api/auth/login': () => ok({ ok: true }, { 'set-cookie': 'arshia_session=abc123; Path=/; HttpOnly' }),
          '/api/admin/users': () => ok({ items: [{ id: 4, username: 'ali', effectiveStatus: 'active' }] })
        },
        calls
      )
    });
    const users = await client.users();
    expect(users).toEqual([{ id: 4, username: 'ali', status: 'active', raw: { id: 4, username: 'ali', effectiveStatus: 'active' } }]);
    const login = calls.find((c) => c.url.endsWith('/api/auth/login'))!;
    expect((login.init.headers as any)['x-arshia-csrf']).toBe('1');
    expect((login.init.headers as any).origin).toBeUndefined(); // no Origin: the panel's CSRF check passes
    const read = calls.find((c) => c.url.endsWith('/api/admin/users'))!;
    expect((read.init.headers as any).cookie).toBe('arshia_session=abc123');
    // the password is never sent twice and never travels on reads
    expect(JSON.stringify(read.init)).not.toContain('secret');
  });

  it('reports 2FA instead of trying to bypass it', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'admin',
      password: 'x',
      fetchImpl: panelFetch({ '/api/auth/login': () => ({ status: 401, body: { code: 'totp_required' } }) })
    });
    await expect(client.login()).rejects.toMatchObject({ code: 'totp' });
  });

  it('reports bad credentials without echoing them', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'admin',
      password: 'super-secret-value',
      fetchImpl: panelFetch({ '/api/auth/login': () => ({ status: 401, body: { error: 'bad' } }) })
    });
    await expect(client.login()).rejects.toBeInstanceOf(ExternalPanelError);
    await client.login().catch((e: Error) => expect(e.message).not.toContain('super-secret-value'));
  });

  it('refuses redirects (they could re-point the request at another host)', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'a',
      password: 'b',
      fetchImpl: panelFetch({ '/api/auth/login': () => ({ status: 302, headers: { location: 'https://evil.example/' } }) })
    });
    await expect(client.login()).rejects.toMatchObject({ code: 'blocked' });
  });

  it('turns an HTML answer into a readable error, never echoing the body', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'a',
      password: 'b',
      fetchImpl: panelFetch({ '/api/auth/login': () => ({ status: 200, rawText: '<html>blocked by edge</html>' }) })
    });
    await expect(client.login()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('logs in again once when the session expired mid-flight', async () => {
    let logins = 0;
    let reads = 0;
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'a',
      password: 'b',
      fetchImpl: panelFetch({
        '/api/auth/login': () => {
          logins++;
          return ok({ ok: true }, { 'set-cookie': `arshia_session=s${logins}; Path=/` });
        },
        '/api/admin/users': () => {
          reads++;
          return reads === 1 ? { status: 401, body: { error: 'expired' } } : ok({ items: [{ id: 1, username: 'u' }] });
        }
      })
    });
    const users = await client.users();
    expect(users).toHaveLength(1);
    expect(logins).toBe(2);
  });

  it('drops unusable rows instead of inventing users', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'a',
      password: 'b',
      fetchImpl: panelFetch({
        '/api/auth/login': () => ok({ ok: true }, { 'set-cookie': 's=1; Path=/' }),
        '/api/admin/users': () => ok({ items: [{ id: 3, username: 'ok' }, { id: null, username: 'broken' }, { id: 9, username: '' }] })
      })
    });
    expect((await client.users()).map((u) => u.username)).toEqual(['ok']);
  });

  it('reads per-user configs and drops malformed links', async () => {
    const client = new ExternalPanelClient({
      baseUrl: base,
      username: 'a',
      password: 'b',
      fetchImpl: panelFetch({
        '/api/auth/login': () => ok({ ok: true }, { 'set-cookie': 's=1; Path=/' }),
        '/api/admin/users/7/configs': () =>
          ok({ items: [{ protocol: 'vless', link: 'vless://u@1.2.3.4:443#a' }, { protocol: 'vless', link: 'has space' }, { protocol: 'ss', link: '' }] })
      })
    });
    const cfgs = await client.configs(7);
    expect(cfgs).toEqual([{ protocol: 'vless', link: 'vless://u@1.2.3.4:443#a', remark: '' }]);
  });
});
